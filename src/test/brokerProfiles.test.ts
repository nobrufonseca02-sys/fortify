import { describe, expect, it } from 'vitest';
import { buildRuleSnapshot, getOperationalRulePrograms, startBalanceForAccountSize } from '@/lib/ruleBinding';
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

  it('o dia do limite diário segue o servidor da corretora', () => {
    expect(dayBoundaryForFirm('infinox').mode).toBe('server');
    expect(dayBoundaryForFirm('corretora-mt5').mode).toBe('server');
  });
});
