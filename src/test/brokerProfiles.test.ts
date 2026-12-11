import { describe, expect, it } from 'vitest';
import {
  buildAccountRuleBindingInsert,
  buildRuleSnapshot,
  getOperationalRulePrograms,
  prepareRuleBinding,
  startBalanceForAccountSize,
} from '@/lib/ruleBinding';
import { buildEaFeed, evaluateForEa, serializeEaFeed } from '../../services/metaapi-gateway/src/eaFeed';
import { verifyBindingSnapshot } from '../../services/metaapi-gateway/src/ruleEngine/snapshotIntegrity';
import { guardBindingDraft } from '@/lib/guardAccount';
import {
  defaultGuardRuleKeys,
  guardRuleOptions,
  inferStage,
  isBrokerProfile,
} from '../../services/metaapi-gateway/src/ruleEngine/guardRules';
import { parseInitialBalance, parseRuleLimit } from '../../services/metaapi-gateway/src/ruleEngine/ruleEngineTypes';
import { dayBoundaryForFirm } from '../../services/metaapi-gateway/src/eaDayBoundary';

function brokerProgram(firmSlug: string) {
  const program = getOperationalRulePrograms('MT5').find((item) => item.firmSlug === firmSlug);
  expect(program, `perfil ${firmSlug} no catálogo operacional`).toBeTruthy();
  return program!;
}

describe('perfis de corretora (varejo)', () => {
  it('Infinox e "Outra corretora MT5" aparecem como perfis MT5 com três níveis de proteção', () => {
    for (const slug of ['infinox', 'corretora-mt5']) {
      const program = brokerProgram(slug);
      expect(program.programType).toBe('Corretora');
      expect(program.accountLevelRules.map((size) => size.label)).toEqual(['Conservador', 'Moderado', 'Arrojado']);
    }
    // Infinox: o trader escolhe entre o contrato Global e o da Infinox Limited (FSC).
    expect(brokerProgram('infinox').accountLevelRules[0].versions.map((version) => version.label)).toEqual([
      'INFINOX Global Limited · Client Agreement 27102026V2',
      'Infinox Limited (FSC) · Client Agreement v10-10032025',
    ]);
  });

  it('o limite em % usa o saldo real da conta, não um tamanho inventado', () => {
    const program = brokerProgram('infinox');
    const moderado = program.accountLevelRules.find((size) => size.label === 'Moderado')!;
    const snapshot = buildRuleSnapshot(guardBindingDraft(program, moderado));

    expect(parseInitialBalance(snapshot.accountSize.initialBalance)).toBeNull();
    expect(startBalanceForAccountSize(moderado.initialBalance)).toBe(0);
    expect(startBalanceForAccountSize('$100K')).toBe(100000);
    // Com o saldo real de US$ 2.000: 3% ao dia e 10% no total.
    expect(parseRuleLimit(snapshot.criticalRules.dailyLoss, 2000)?.amount).toBe(60);
    expect(parseRuleLimit(snapshot.criticalRules.maxLoss, 2000)?.amount).toBe(200);
  });

  it('a aba Configurações lista só o que a conta de corretora tem', () => {
    const program = brokerProgram('infinox');
    const snapshot = buildRuleSnapshot(guardBindingDraft(program, program.accountLevelRules[0]));
    const stage = inferStage(snapshot);
    const options = guardRuleOptions(snapshot, stage);

    expect(isBrokerProfile(snapshot)).toBe(true);
    expect(stage).toBe('funded');
    expect(options.map((option) => option.key)).toEqual(['daily_loss', 'max_drawdown', 'news', 'overnight', 'leverage', 'breach_rules']);
    // Sem meta, consistência, dias mínimos, saque ou inatividade de mesa.
    expect(defaultGuardRuleKeys(options)).toEqual(['daily_loss', 'max_drawdown']);
    const daily = options.find((option) => option.key === 'daily_loss')!;
    expect(daily.label).toBe('Limite de perda diária');
    expect(daily.consequence).not.toMatch(/zera/i);
    expect(options.find((option) => option.key === 'breach_rules')!.officialText).toMatch(/stop-out/i);
  });

  it('o contrato escolhido entra no vínculo', () => {
    const program = brokerProgram('infinox');
    const size = program.accountLevelRules[0];
    const fsc = size.versions[1];
    expect(guardBindingDraft(program, size).ruleVersionId).toBe(size.versions[0].id);
    expect(guardBindingDraft(program, size, fsc.id).ruleVersionId).toBe(fsc.id);
    expect(buildRuleSnapshot(guardBindingDraft(program, size, fsc.id)).version.label).toBe(fsc.label);
  });

  it('o feed do EA (aba Configurações) sai com limites em dinheiro, sem fase e só com as opções da corretora', async () => {
    const program = brokerProgram('infinox');
    const moderado = program.accountLevelRules.find((size) => size.label === 'Moderado')!;
    const draft = guardBindingDraft(program, moderado);
    const prepared = await prepareRuleBinding(draft);
    const row = buildAccountRuleBindingInsert({ userId: 'u1', tradingAccountId: 'a1', draft }, prepared) as any;
    expect(verifyBindingSnapshot(row)).toEqual({ ok: true });

    // Conta real de US$ 2.000: o EA gravou o saldo como base na primeira conexão.
    const account = { startBalance: 2000, highestEquity: null, phase: null };
    const live = {
      balance: 2000,
      equity: 1990,
      now: new Date('2026-12-08T15:00:00Z'),
      days: [{ date: '2026-12-08', pnl: -10, eodBalance: 2000, traded: true }],
    };
    const evaluation = evaluateForEa(row, account, live);
    const feed = buildEaFeed({
      binding: row,
      evaluation,
      live,
      account,
      preferences: { ruleKeys: null, stage: null, warningPct: 70, criticalPct: 85 },
    });

    expect(feed.options.map((option) => option.key)).toEqual(['daily_loss', 'max_drawdown', 'news', 'overnight', 'leverage', 'breach_rules']);
    const daily = feed.rules.find((rule) => rule.key === 'daily_loss')!;
    const total = feed.rules.find((rule) => rule.key === 'max_drawdown')!;
    expect(daily.kind).toBe('floor');
    expect(daily.limit).toBe(60);
    expect(total.kind).toBe('floor');
    expect(total.limit).toBe(200);

    const header = serializeEaFeed(feed).split('\n')[1].split('|');
    expect(header[0]).toBe('OK');
    expect(header[1]).toBe('Infinox');
    expect(header[9]).toBe(''); // sem "Avaliação" nem "Funded" no painel
  });

  it('o dia do limite diário segue o servidor da corretora', () => {
    expect(dayBoundaryForFirm('infinox').mode).toBe('server');
    expect(dayBoundaryForFirm('corretora-mt5').mode).toBe('server');
  });
  it('RoboForex: 4 modelos MT5, stop-out manda consultar a tabela da corretora e avisa do Brasil', () => {
    const programs = getOperationalRulePrograms('MT5').filter((item) => item.firmSlug === 'roboforex');
    expect(programs.map((item) => item.programName)).toEqual(['Conta Pro', 'Conta ProCent', 'Conta Prime', 'Conta ECN']);
    for (const program of programs) {
      expect(program.programType).toBe('Corretora');
      expect(program.accountLevelRules.map((size) => size.label)).toEqual(['Conservador', 'Moderado', 'Arrojado']);
      const text = JSON.stringify(program);
      expect(text).toMatch(/consulte a tabela de tipos de conta/i);
      expect(text).toMatch(/não atende clientes do Brasil/i);
      expect(text).not.toMatch(/stop-out (de|em) \d+%/i);
      const snapshot = buildRuleSnapshot(guardBindingDraft(program, program.accountLevelRules[1]));
      expect(isBrokerProfile(snapshot)).toBe(true);
      expect(dayBoundaryForFirm('roboforex')).toBeTruthy();
    }
  });
});
