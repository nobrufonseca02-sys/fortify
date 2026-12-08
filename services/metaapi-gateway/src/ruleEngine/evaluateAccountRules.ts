import { evaluateDailyLoss } from './dailyLossCalculations';
import { evaluateMaxDrawdown, payoutStateOf } from './drawdownCalculations';
import { evaluateProfitTarget } from './profitTargetCalculations';
import { evaluateConsistency } from './consistencyCalculations';
import { consistencyClausesForStage, primaryConsistency } from './consistencyRules';
import { inferStage } from './guardRules';
import { evaluateMinTradingDays } from './minTradingDaysCalculations';
import {
  finiteNumber,
  isExplicitRuleValue,
  normalizeRuleText,
  notMonitorableRule,
  parseInitialBalance,
  type BoundAccountRuleEvaluation,
  type BoundRuleEvaluation,
  type BoundRuleKey,
  type EvaluateBoundAccountRulesInput,
  type RuleEvaluationStatus,
  type RuleMonitorability,
} from './ruleEngineTypes';

const emptySource = {
  bindingId: null,
  snapshotHash: null,
  ruleVersionId: null,
  officialSourceUrls: [] as string[],
};

const ruleLabels: Record<BoundRuleKey, string> = {
  daily_loss: 'Perda diária',
  max_drawdown: 'Drawdown máximo',
  profit_target: 'Meta de lucro',
  consistency: 'Consistência',
  min_trading_days: 'Dias mínimos',
};

export const ruleStatusSeverity: Record<RuleEvaluationStatus, number> = {
  safe: 0,
  partial: 1,
  not_monitorable: 2,
  warning: 3,
  critical: 4,
  breached: 5,
  pending_binding: 6,
};

const ruleAliases: Record<BoundRuleKey, string[]> = {
  daily_loss: ['daily', 'diaria', 'dd diario', 'perda diaria'],
  max_drawdown: [
    'maximum loss',
    'max loss',
    'max drawdown',
    'perda maxima',
    'perda total',
    'maximum total loss',
    'eod movel',
    'drawdown',
  ],
  profit_target: ['meta', 'profit target', 'meta de lucro'],
  consistency: ['best day', 'melhor dia', 'maior dia', 'consistencia diaria', 'consistencia'],
  min_trading_days: [
    'dias minimos',
    'dias negociados',
    'dias operados',
    'dias lucrativos',
    'dias positivos',
    'dias validos',
    'trades por dia',
  ],
};

function containsAny(value: string, aliases: string[]) {
  const normalized = normalizeRuleText(value);
  return aliases.some((alias) => normalized.includes(normalizeRuleText(alias)));
}

function labelMatchesRule(key: BoundRuleKey, label: string) {
  if (key === 'max_drawdown' && containsAny(label, ['daily', 'diaria', 'dd diario'])) {
    return containsAny(
      label,
      ruleAliases.max_drawdown.filter((alias) => !alias.includes('daily') && alias !== 'drawdown'),
    );
  }
  // "Consistência de lote" (NP Future) é limite de tamanho de posição, uma
  // regra totalmente diferente — não pode casar com a chave de consistência
  // de melhor-dia só por conter a palavra "consistência".
  if (key === 'consistency' && containsAny(label, ['lote', 'lot'])) return false;
  return containsAny(label, ruleAliases[key]);
}

/**
 * Qual regra calculada pelo motor corresponde a um rótulo do dataset. `null`
 * significa que o motor não tem cálculo para esse rótulo — mesmo que o dataset
 * o classifique como automático via MT5.
 */
export function engineRuleKeyForLabel(label: string): BoundRuleKey | null {
  const keys: BoundRuleKey[] = [
    'daily_loss',
    'max_drawdown',
    'profit_target',
    'consistency',
    'min_trading_days',
  ];
  return keys.find((key) => labelMatchesRule(key, label)) ?? null;
}

function monitorabilityForRule(
  key: BoundRuleKey,
  automatic: string[],
  manual: string[],
  unsupported: string[],
): RuleMonitorability {
  const matches = (item: string) => labelMatchesRule(key, item);
  if (automatic.some(matches)) return 'automatic_mt5';
  if (manual.some(matches)) return 'manual_check';
  if (unsupported.some(matches)) return 'not_supported_yet';
  return 'not_supported_yet';
}

function blockedRule(
  key: BoundRuleKey,
  sourceRule: string,
  currency: string,
  monitorability: RuleMonitorability,
  reason?: string,
) {
  const message =
    reason ??
    (monitorability === 'manual_check'
      ? 'Validação manual exigida pelo snapshot desta conta.'
      : 'Esta regra ainda não é suportada automaticamente.');
  return notMonitorableRule(key, ruleLabels[key], sourceRule, currency, message, monitorability);
}

function worstStatus(evaluations: BoundRuleEvaluation[]) {
  return evaluations.reduce<RuleEvaluationStatus>(
    (worst, evaluation) =>
      ruleStatusSeverity[evaluation.status] > ruleStatusSeverity[worst] ? evaluation.status : worst,
    'safe',
  );
}

function overallMessage(status: RuleEvaluationStatus) {
  if (status === 'breached') return 'Há pelo menos um limite operacional violado.';
  if (status === 'critical') return 'Há uma regra crítica próxima do limite.';
  if (status === 'warning') return 'Há uma regra em zona de atenção.';
  if (status === 'not_monitorable') {
    return 'Parte das regras críticas ainda não pode ser monitorada com segurança.';
  }
  if (status === 'partial') {
    return 'Verificação parcial: os valores calculados estão abaixo dos limites, mas há premissas não confirmadas.';
  }
  return 'As regras automáticas disponíveis estão dentro dos limites monitorados.';
}

/** Consistência estruturada (catálogo conferido): mesmo cálculo que o EA mostra. */
function evaluateStructuredConsistency(input: {
  snapshot: import('./bindingTypes').RuleBindingSnapshot;
  stage: 'evaluation' | 'funded';
  initialBalance: number | null;
  currentBalance: number | null;
  currency: string;
  snapshots: NonNullable<EvaluateBoundAccountRulesInput['snapshots']>;
  trades: NonNullable<EvaluateBoundAccountRulesInput['trades']>;
  bestClosedTrade: number | null | undefined;
  profitTargetAmount: number | null;
}): BoundRuleEvaluation {
  const sourceRule = input.snapshot.criticalRules.consistencyRule;
  const clauses = consistencyClausesForStage(input.snapshot, input.stage) ?? [];
  if (clauses.length === 0) {
    return { ...notMonitorableRule('consistency', 'Consistência', sourceRule, input.currency, 'Sem consistência nesta fase.'), status: 'safe' };
  }
  if (input.initialBalance === null || input.currentBalance === null) {
    return notMonitorableRule('consistency', 'Consistência', sourceRule, input.currency, 'Saldo ainda não chegou.');
  }
  const byDay = new Map<string, number>();
  for (const snapshot of input.snapshots) {
    const date = String(snapshot.date ?? snapshot.createdAt ?? '').slice(0, 10);
    const pnl = finiteNumber(snapshot.dailyPnl);
    if (date && pnl !== null && !byDay.has(date)) byDay.set(date, pnl);
  }
  const days = [...byDay.entries()].map(([date, pnl]) => ({ date, pnl })).sort((a, b) => a.date.localeCompare(b.date));
  const tradeResults = input.trades
    .map((trade) => (finiteNumber(trade.profit) ?? 0) + (finiteNumber(trade.commission) ?? 0) + (finiteNumber(trade.swap) ?? 0))
    .filter((value) => Number.isFinite(value));
  const bestClosedTrade =
    input.bestClosedTrade !== undefined ? input.bestClosedTrade : tradeResults.length ? Math.max(...tradeResults) : null;
  const result = primaryConsistency(clauses, {
    initialBalance: input.initialBalance,
    balance: input.currentBalance,
    days,
    today: days.at(-1)?.date ?? '',
    profitTargetAmount: input.profitTargetAmount,
    bestClosedTrade,
  });
  if (!result) {
    return notMonitorableRule('consistency', 'Consistência', sourceRule, input.currency, 'Dados insuficientes para calcular.');
  }
  const limit = result.limitValue;
  const current = result.currentValue;
  return {
    key: 'consistency',
    label: 'Consistência',
    status: result.status,
    monitorability: 'automatic_mt5',
    sourceRule: clauses.map((clause) => clause.officialText).join(' · ') || sourceRule,
    currentValue: current,
    limitValue: limit,
    remainingValue: result.cap,
    percentage: limit && limit > 0 && current !== null ? (current / limit) * 100 : null,
    currency: input.currency,
    message: result.message,
  };
}

export function evaluateBoundAccountRules(
  input: EvaluateBoundAccountRulesInput,
): BoundAccountRuleEvaluation {
  const binding = input.binding;
  if (!binding || binding.binding_status !== 'active') {
    return {
      overallStatus: 'pending_binding',
      overallMessage: 'Regra pendente de vínculo.',
      missingBinding: true,
      automaticRules: [],
      manualRules: [],
      unsupportedRules: [],
      notCalculatedRules: [],
      alerts: ['Vincule uma versão oficial de regras antes de ativar cálculos automáticos.'],
      source: emptySource,
    };
  }

  const snapshot = binding.rule_snapshot;
  // Snapshot incompleto (linha antiga, schema divergente) não pode derrubar a
  // tela nem ser lido como conta monitorada.
  if (
    !snapshot ||
    !snapshot.accountSize ||
    !snapshot.program ||
    !snapshot.criticalRules ||
    !snapshot.monitorability
  ) {
    return {
      overallStatus: 'not_monitorable',
      overallMessage: 'O snapshot da regra vinculada está incompleto. Refaça o vínculo para ativar o monitoramento.',
      missingBinding: false,
      automaticRules: [],
      manualRules: [],
      unsupportedRules: [],
      notCalculatedRules: [],
      alerts: ['Snapshot de regra incompleto: nenhuma regra foi calculada.'],
      source: emptySource,
    };
  }
  const account = input.account ?? {};
  const snapshots = input.snapshots ?? [];
  const trades = input.trades ?? [];
  // null/undefined = posições não carregadas; não confundir com "nenhuma posição".
  const positions = input.positions ?? null;
  const now = input.now instanceof Date ? input.now : new Date(input.now ?? Date.now());
  const currency = snapshot.accountSize.currency || 'USD';
  const initialBalance =
    parseInitialBalance(snapshot.accountSize.initialBalance) ?? finiteNumber(account.startBalance);
  const currentBalance = finiteNumber(snapshots[0]?.balance) ?? finiteNumber(account.currentBalance);
  const currentEquity = finiteNumber(snapshots[0]?.equity) ?? finiteNumber(account.currentEquity);
  const isMt5 =
    normalizeRuleText(snapshot.platform).includes('mt5') &&
    normalizeRuleText(snapshot.program.market) !== 'futures';
  const isBlackArrow =
    normalizeRuleText(snapshot.platform).includes('blackarrow') ||
    normalizeRuleText(snapshot.platform).includes('black arrow');
  const globallyUnsupported = !isMt5 || isBlackArrow || !binding.automatic_monitoring_enabled;

  const automatic = snapshot.monitorability.automaticMt5;
  const manual = snapshot.monitorability.manualCheck;
  const unsupported = snapshot.monitorability.notSupportedYet;
  const dailyMonitorability = monitorabilityForRule('daily_loss', automatic, manual, unsupported);
  const drawdownMonitorability = monitorabilityForRule('max_drawdown', automatic, manual, unsupported);
  const targetMonitorability = monitorabilityForRule('profit_target', automatic, manual, unsupported);
  const consistencyMonitorability = monitorabilityForRule('consistency', automatic, manual, unsupported);
  const minTradingDaysMonitorability = monitorabilityForRule('min_trading_days', automatic, manual, unsupported);
  const unsupportedReason = globallyUnsupported
    ? 'Futures, BlackArrow ou plataforma sem conector MT5 não recebem cálculo automático.'
    : undefined;

  const daily =
    globallyUnsupported || dailyMonitorability !== 'automatic_mt5'
      ? blockedRule(
          'daily_loss',
          snapshot.criticalRules.dailyLoss,
          currency,
          globallyUnsupported ? 'not_supported_yet' : dailyMonitorability,
          unsupportedReason,
        )
      : evaluateDailyLoss({
          ruleText: snapshot.criticalRules.dailyLoss,
          initialBalance,
          currency,
          dailyLossUsed: account.dailyLossUsed,
          dailyLossResetDate: account.dailyLossResetDate,
          snapshots,
          trades,
          positions,
          context: input.dailyRuleContext,
          now,
        });

  const drawdown =
    globallyUnsupported || drawdownMonitorability !== 'automatic_mt5'
      ? blockedRule(
          'max_drawdown',
          snapshot.criticalRules.maxLoss,
          currency,
          globallyUnsupported ? 'not_supported_yet' : drawdownMonitorability,
          unsupportedReason,
        )
      : evaluateMaxDrawdown({
          ruleText: snapshot.criticalRules.maxLoss,
          drawdownType: snapshot.criticalRules.drawdownType,
          drawdownCalculation: snapshot.criticalRules.drawdownCalculation,
          initialBalance,
          currentBalance,
          currentEquity,
          highestEquity: finiteNumber(account.highestEquity),
          snapshots,
          currency,
          payoutState: payoutStateOf(account),
        });

  const target =
    globallyUnsupported || targetMonitorability !== 'automatic_mt5'
      ? blockedRule(
          'profit_target',
          snapshot.criticalRules.phases.map((phase) => phase.profitTarget).join(' / '),
          currency,
          globallyUnsupported ? 'not_supported_yet' : targetMonitorability,
          unsupportedReason,
        )
      : evaluateProfitTarget({
          phases: snapshot.criticalRules.phases,
          currentPhase: account.phase,
          initialBalance,
          currentBalance,
          currency,
        });

  const structuredConsistency = Array.isArray(snapshot.criticalRules.consistency);
  const consistency =
    globallyUnsupported || (!structuredConsistency && consistencyMonitorability !== 'automatic_mt5')
      ? blockedRule(
          'consistency',
          snapshot.criticalRules.consistencyRule,
          currency,
          globallyUnsupported ? 'not_supported_yet' : consistencyMonitorability,
          unsupportedReason,
        )
      : structuredConsistency
        ? evaluateStructuredConsistency({
            snapshot,
            stage: account.stage ?? inferStage(snapshot),
            initialBalance,
            currentBalance,
            currency,
            snapshots,
            trades,
            // undefined = não informado (usa os trades); null = desconhecido.
            bestClosedTrade: account.bestClosedTrade === undefined ? undefined : finiteNumber(account.bestClosedTrade),
            profitTargetAmount: target.status === 'not_monitorable' || target.status === 'pending_binding' ? null : target.limitValue,
          })
        : evaluateConsistency({
            ruleText: snapshot.criticalRules.consistencyRule,
            initialBalance,
            currentBalance,
            currency,
            snapshots,
          });

  const minTradingDays =
    globallyUnsupported || minTradingDaysMonitorability !== 'automatic_mt5'
      ? blockedRule(
          'min_trading_days',
          snapshot.criticalRules.minTradingDays,
          currency,
          globallyUnsupported ? 'not_supported_yet' : minTradingDaysMonitorability,
          unsupportedReason,
        )
      : evaluateMinTradingDays({
          ruleText: snapshot.criticalRules.minTradingDays,
          trades,
          currency,
          initialBalance,
          currentBalance,
          snapshots,
          lastPayoutDate: account.lastPayoutDate ?? null,
          now,
        });

  // Consistência e dias mínimos ficam fora do status geral e do ruído padrão
  // de alerta: o texto livre dessas regras não é parseável pra boa parte das
  // mesas (ver consistencyCalculations.ts e minTradingDaysCalculations.ts),
  // então "not_monitorable" nelas é o caso comum, não um sinal real — não deve
  // derrubar o selo de saúde da conta nem gerar alerta repetido quando a conta
  // real (perda diária/drawdown/meta) está OK. Quando o cálculo É confiável e
  // aponta warning/critical/breached, isso sim é sinal real e entra tanto no
  // status quanto no alerta.
  // Sem meta explícita (conta de corretora, funded sem meta), "não monitorável"
  // na meta não é sinal: ela fica fora do status geral e dos alertas.
  const targetApplies = snapshot.criticalRules.phases.some((phase) => isExplicitRuleValue(phase.profitTarget));
  const riskRules = targetApplies ? [daily, drawdown, target] : [daily, drawdown];
  const overallStatus = worstStatus(riskRules);
  const automaticRules = [daily, drawdown, target, consistency, minTradingDays];
  const informativeRules = [consistency, minTradingDays].filter(
    (evaluation) => evaluation.status !== 'not_monitorable' && evaluation.status !== 'partial',
  );
  const alertableRules = [...riskRules, ...informativeRules];
  const alerts = alertableRules
    .filter((evaluation) =>
      ['warning', 'critical', 'breached', 'not_monitorable', 'partial'].includes(evaluation.status),
    )
    .map((evaluation) => `${evaluation.label}: ${evaluation.message}`);

  return {
    overallStatus,
    overallMessage: overallMessage(overallStatus),
    missingBinding: false,
    automaticRules,
    manualRules: manual.map((label) => ({
      label,
      status: 'manual_check',
      message: 'Validação manual',
    })),
    unsupportedRules: unsupported.map((label) => ({
      label,
      status: 'not_supported_yet',
      message: 'Ainda não suportado',
    })),
    notCalculatedRules: globallyUnsupported
      ? []
      : automatic
          .filter((label) => engineRuleKeyForLabel(label) === null)
          .map((label) => ({
            label,
            status: 'not_calculated_yet',
            message: 'Monitoramento automático ainda não implementado',
          })),
    alerts,
    source: {
      bindingId: binding.id,
      snapshotHash: binding.rule_snapshot_hash,
      ruleVersionId: binding.rule_version_id,
      officialSourceUrls: [...snapshot.evidence.officialSourceUrls],
    },
  };
}
