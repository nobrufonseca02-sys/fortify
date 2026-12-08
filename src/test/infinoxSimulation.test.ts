// Simulação de ponta a ponta de uma conta real da Infinox no Fortify Guard:
// catálogo -> criação da conta -> ligação do EA -> feed que o MT5 mostra.
// Conta de US$ 2.000 no servidor InfinoxLimited-MT5Live, como a do cliente.
import { describe, expect, it } from 'vitest';
import {
  buildAccountRuleBindingInsert,
  getOperationalRulePrograms,
  prepareRuleBinding,
  startBalanceForAccountSize,
} from '@/lib/ruleBinding';
import { guardBindingDraft } from '@/lib/guardAccount';
import { detectAccountSizeFromBalance } from '@/lib/accountSizeDetection';
import {
  buildEaFeed,
  evaluateForEa,
  serializeEaFeed,
  type EaDayInput,
  type EaPreferences,
} from '../../services/metaapi-gateway/src/eaFeed';
import { verifyBindingSnapshot } from '../../services/metaapi-gateway/src/ruleEngine/snapshotIntegrity';
import { pickPendingAccount } from '../../services/metaapi-gateway/src/eaLinking';

const TERMINAL = { server: 'InfinoxLimited-MT5Live', broker: 'INFINOX Capital', balance: 2000 };
const TODAY = '2026-12-08';
const NOW = new Date(`${TODAY}T15:00:00Z`);
const DEFAULT_PREFS: EaPreferences = { ruleKeys: null, stage: null, warningPct: 70, criticalPct: 85 };

const infinox = () => getOperationalRulePrograms('MT5').find((program) => program.firmSlug === 'infinox')!;

async function infinoxBinding(level: 'Conservador' | 'Moderado' | 'Arrojado' = 'Moderado', contract = 0) {
  const program = infinox();
  const size = program.accountLevelRules.find((item) => item.label === level)!;
  const draft = guardBindingDraft(program, size, size.versions[contract].id);
  const prepared = await prepareRuleBinding(draft);
  return buildAccountRuleBindingInsert({ userId: 'cliente', tradingAccountId: 'conta-infinox', draft }, prepared) as any;
}

/** O EA 1.80 manda o histórico por dia no calendário do servidor da corretora. */
function simulate(
  row: any,
  { balance, equity, days, prefs = DEFAULT_PREFS }: { balance: number; equity: number; days: EaDayInput[]; prefs?: EaPreferences },
) {
  // Saldo inicial gravado pelo gateway na primeira conexão do EA (conta nasce com 0).
  const account = { startBalance: TERMINAL.balance, highestEquity: null, phase: null };
  const live = { balance, equity, days, now: NOW, dayBasis: 'server', dayToday: TODAY };
  const feed = buildEaFeed({ binding: row, evaluation: evaluateForEa(row, account, live), live, account, preferences: prefs });
  const rule = (key: string) => feed.rules.find((item) => item.key === key);
  return { feed, rule, text: serializeEaFeed(feed) };
}

const today = (pnl: number, eodBalance: number, traded = true): EaDayInput => ({ date: TODAY, pnl, eodBalance, traded });

describe('simulação: conta Infinox no Fortify Guard', () => {
  describe('1. catálogo e vínculo', () => {
    it('os 6 vínculos possíveis (3 níveis x 2 contratos) passam na verificação do gateway', async () => {
      for (const level of ['Conservador', 'Moderado', 'Arrojado'] as const) {
        for (const contract of [0, 1]) {
          const row = await infinoxBinding(level, contract);
          expect(verifyBindingSnapshot(row), `${level} / contrato ${contract}`).toEqual({ ok: true });
        }
      }
    });

    it('o contrato padrão é o da INFINOX Global e o da Infinox Limited (FSC) pode ser escolhido', async () => {
      expect((await infinoxBinding('Moderado', 0)).rule_snapshot.version.label).toBe('INFINOX Global Limited · Client Agreement 27102026V2');
      expect((await infinoxBinding('Moderado', 1)).rule_snapshot.version.label).toBe('Infinox Limited (FSC) · Client Agreement v10-10032025');
    });
  });

  describe('2. criação da conta e ligação do EA', () => {
    it('a conta nasce sem saldo inventado e a detecção por saldo não chuta um nível', () => {
      for (const size of infinox().accountLevelRules) expect(startBalanceForAccountSize(size.initialBalance)).toBe(0);
      expect(detectAccountSizeFromBalance(infinox(), 2000)).toBeNull();
    });

    it('o EA no servidor InfinoxLimited-MT5Live liga na conta Infinox, mesmo com outra conta aguardando', () => {
      const pending = [
        { id: 'ftmo-100k', prop_firm: 'FTMO', start_balance: 100000 },
        { id: 'conta-infinox', prop_firm: 'Infinox', start_balance: 0 },
      ];
      expect(pickPendingAccount(pending, TERMINAL)).toEqual({ kind: 'pick', id: 'conta-infinox' });
      expect(pickPendingAccount([pending[1]], TERMINAL)).toEqual({ kind: 'pick', id: 'conta-infinox' });
    });
  });

  describe('3. painel do MT5 (nível Moderado, US$ 2.000)', () => {
    it('dia sem operar: tudo seguro, sem fase no cabeçalho e calendário do servidor', async () => {
      const { feed, rule, text } = simulate(await infinoxBinding(), { balance: 2000, equity: 2000, days: [today(0, 2000, false)] });
      expect(feed.overallStatus).toBe('safe');
      expect(rule('daily_loss')).toMatchObject({ label: 'Limite de perda diária', kind: 'floor', status: 'safe', limit: 60, floor: 1940 });
      expect(rule('max_drawdown')).toMatchObject({ label: 'Limite de perda total', kind: 'floor', status: 'safe', limit: 200, floor: 1800 });
      const [, header, dayLine] = text.split('\n');
      expect(header.split('|')).toEqual(['OK', 'Infinox', 'Conta de corretora (STP ou ECN)', 'Moderado', 'USD', 'safe', expect.any(String), '70.00', '85.00', '']);
      expect(dayLine.startsWith('D|server|0|1|')).toBe(true);
    });

    it('aba Configurações: 6 opções, só os dois limites ligados por padrão', async () => {
      const { feed, text } = simulate(await infinoxBinding(), { balance: 2000, equity: 2000, days: [] });
      expect(feed.options.map((option) => [option.key, option.on])).toEqual([
        ['daily_loss', true],
        ['max_drawdown', true],
        ['news', false],
        ['overnight', false],
        ['leverage', false],
        ['breach_rules', false],
      ]);
      expect(text).toContain('O|daily_loss|Limite de perda diária|account|1|1|3% ($60)');
      expect(text).toContain('O|max_drawdown|Limite de perda total|account|1|1|10% ($200)');
      expect(text).toContain('O|breach_rules|Margem e stop-out da corretora|rules|0|0|');
      expect(text).not.toMatch(/profit_target|consistency|min_trading_days|payout|inactivity/);
    });

    it('o trader liga os lembretes do contrato e desliga um limite', async () => {
      const prefs = { ...DEFAULT_PREFS, ruleKeys: ['max_drawdown', 'news', 'breach_rules'] as any };
      const { feed, rule } = simulate(await infinoxBinding(), { balance: 2000, equity: 2000, days: [], prefs });
      expect(feed.rules.map((item) => item.key)).toEqual(['max_drawdown', 'news', 'breach_rules']);
      expect(rule('news')!.message).toMatch(/5\.2\.2/);
      expect(rule('breach_rules')!.message).toMatch(/50%.*20%/);
    });

    it.each([
      ['perde US$ 30 (50%): seguro', -30, 'safe', 'safe'],
      ['perde US$ 45 (75%): atenção', -45, 'warning', 'warning'],
      ['perde US$ 55 (92%): crítico', -55, 'critical', 'critical'],
      ['perde US$ 60: limite atingido', -60, 'breached', 'breached'],
      ['perde US$ 70: limite ultrapassado', -70, 'breached', 'breached'],
    ])('perda fechada no dia, %s', async (_name, pnl, dailyStatus, overall) => {
      const balance = 2000 + pnl;
      const { feed, rule } = simulate(await infinoxBinding(), { balance, equity: balance, days: [today(pnl, balance)] });
      expect(rule('daily_loss')!.status).toBe(dailyStatus);
      expect(rule('max_drawdown')!.status).toBe('safe');
      expect(feed.overallStatus).toBe(overall);
    });

    it('prejuízo em aberto conta no limite diário (US$ 60 flutuante quebra o dia)', async () => {
      const { rule } = simulate(await infinoxBinding(), { balance: 2000, equity: 1940, days: [today(0, 2000)] });
      expect(rule('daily_loss')!.status).toBe('breached');
      expect(rule('max_drawdown')!.status).toBe('safe');
    });

    it('lucro em aberto não aumenta o limite: o piso continua no saldo do início do dia', async () => {
      const { rule } = simulate(await infinoxBinding(), { balance: 2000, equity: 2150, days: [today(0, 2000)] });
      expect(rule('daily_loss')).toMatchObject({ status: 'safe', floor: 1940 });
    });

    it('perdas de dias anteriores não contam no limite de hoje, mas somam no total', async () => {
      const days: EaDayInput[] = [
        { date: '2026-12-05', pnl: -50, eodBalance: 1950, traded: true },
        { date: '2026-12-06', pnl: -55, eodBalance: 1895, traded: true },
        { date: '2026-12-07', pnl: -55, eodBalance: 1840, traded: true },
        today(-20, 1820),
      ];
      const { feed, rule } = simulate(await infinoxBinding(), { balance: 1820, equity: 1820, days });
      expect(rule('daily_loss')).toMatchObject({ status: 'safe', floor: 1780 });
      expect(rule('max_drawdown')).toMatchObject({ status: 'critical', floor: 1800 });
      expect(feed.overallStatus).toBe('critical');

      const quebra = simulate(await infinoxBinding(), {
        balance: 1790,
        equity: 1790,
        days: [...days.slice(0, 3), today(-50, 1790)],
      });
      expect(quebra.rule('max_drawdown')!.status).toBe('breached');
      expect(quebra.feed.overallStatus).toBe('breached');
    });
  });

  describe('4. cada nível e cada contrato', () => {
    it.each([
      ['Conservador', 40, 120],
      ['Moderado', 60, 200],
      ['Arrojado', 100, 300],
    ] as const)('%s em US$ 2.000: US$ %d no dia e US$ %d no total', async (level, daily, total) => {
      const { feed, rule } = simulate(await infinoxBinding(level), { balance: 2000, equity: 2000, days: [] });
      expect(rule('daily_loss')!.limit).toBe(daily);
      expect(rule('max_drawdown')!.limit).toBe(total);
      expect(feed.accountSizeLabel).toBe(level);
    });

    it('contrato Infinox Limited (FSC) gera o mesmo painel do contrato Global', async () => {
      const global = simulate(await infinoxBinding('Moderado', 0), { balance: 1955, equity: 1955, days: [today(-45, 1955)] });
      const fsc = simulate(await infinoxBinding('Moderado', 1), { balance: 1955, equity: 1955, days: [today(-45, 1955)] });
      expect(fsc.text).toBe(global.text);
    });
  });
});
