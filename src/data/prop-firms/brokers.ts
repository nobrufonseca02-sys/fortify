import type { AccountSizeRule, OfficialRuleSource, PropFirmRuleProgram } from '../propFirmRules';

// Contas de corretora (varejo): não existe mesa, meta nem saque travado. O que o
// Fortify acompanha são limites de perda PESSOAIS, escolhidos pelo trader entre
// três níveis fixos, mais as regras que a corretora publica no contrato.
// Os níveis são do Fortify, não da corretora: o texto de cada limite diz isso.
// Os rótulos dos níveis não têm números de propósito: sem saldo no rótulo, o
// motor usa o saldo real da conta quando o EA conecta (parseInitialBalance -> null).

const reviewedAt = '2026-12-07';

export const BROKER_PROTECTION_LEVELS = ['Conservador', 'Moderado', 'Arrojado'] as const;

function protectionRows(): AccountSizeRule[] {
  const levels: Array<[string, number, number]> = [
    ['Conservador', 2, 6],
    ['Moderado', 3, 10],
    ['Arrojado', 5, 15],
  ];
  return levels.map(([label, daily, total]) => ({
    label,
    profitTarget: 'Não aplicável: conta de corretora não tem meta',
    dailyLoss: `${daily}% do saldo inicial por dia (limite pessoal do Fortify, não é regra da corretora)`,
    maxLoss: `${total}% abaixo do saldo inicial (limite pessoal do Fortify, não é regra da corretora)`,
    notes: `Nível ${label}: o Fortify avisa antes de você perder ${daily}% no dia ou ${total}% no total.`,
  }));
}

const protectionNote =
  'Os limites de perda são pessoais: você escolhe o nível (Conservador, Moderado ou Arrojado) e o Fortify avisa antes de chegar nele. A corretora não fecha a conta por esses limites.';

// ---- INFINOX (varejo) ----

const infinoxLegalUrl = 'https://infinox.com/global/pt/legal-documents';
const infinoxAccountTypesUrl = 'https://infinox.com/global/pt/account-types';
const infinoxLeverageUrl = 'https://infinox.com/global/pt/dynamic-leverage';
const infinoxLicensesUrl = 'https://infinox.com/global/pt/licenses-and-regulations';
const infinoxEaFaqUrl = 'https://infinox.com/global/pt/frequently-asked-questions/algorithmic-integration-eas';

const infinoxSources: OfficialRuleSource[] = [
  {
    label: 'INFINOX Global Limited · Client Agreement 27102026V2 e Risk Disclosure 15102026V1',
    url: infinoxLegalUrl,
    kind: 'official_terms',
    precedence: 1,
    lastAccessedAt: reviewedAt,
  },
  { label: 'INFINOX · Tipos de conta (STP e ECN)', url: infinoxAccountTypesUrl, kind: 'official_website', precedence: 2, lastAccessedAt: reviewedAt },
  { label: 'INFINOX · Alavancagem dinâmica', url: infinoxLeverageUrl, kind: 'official_website', precedence: 3, lastAccessedAt: reviewedAt },
  { label: 'INFINOX · Robôs e integração algorítmica (FAQ)', url: infinoxEaFaqUrl, kind: 'official_website', precedence: 4, lastAccessedAt: reviewedAt },
  { label: 'INFINOX · Licenças e regulação', url: infinoxLicensesUrl, kind: 'official_regulation', precedence: 5, lastAccessedAt: reviewedAt },
];

export const infinoxBrokerPrograms: PropFirmRuleProgram[] = [
  {
    id: 'infinox-conta-corretora-mt5',
    firm: 'Infinox',
    firmSlug: 'infinox',
    programName: 'Conta de corretora (STP ou ECN)',
    programType: 'Corretora',
    market: 'CFD/Forex',
    platforms: ['MT5'],
    accountSizes: [...BROKER_PROTECTION_LEVELS],
    accountSizeRows: protectionRows(),
    profitTarget: 'Não aplicável: conta de corretora não tem meta',
    dailyLoss: 'Limite pessoal do Fortify: 2%, 3% ou 5% do saldo inicial por dia, conforme o nível escolhido',
    maxLoss: 'Limite pessoal do Fortify: 6%, 10% ou 15% abaixo do saldo inicial, conforme o nível escolhido',
    drawdownType: 'Static',
    trailingDescription:
      'Limite pessoal medido a partir do saldo da conta quando o EA conecta. Não é regra da Infinox: a corretora encerra posições só pelo stop-out de margem.',
    minTradingDays: 'Sem mínimo de dias de operação',
    consistencyRule: 'Sem regra de consistência',
    newsRule:
      'Operar em notícia é permitido. A Infinox trata como atividade suspeita abrir operações de alta alavancagem antes de notícias fortes para explorar a proteção de saldo negativo (Client Agreement 5.2.2). Em notícia o stop pode escorregar.',
    weekendRule:
      'Manter posição no fim de semana é permitido. A Infinox trata como atividade suspeita abrir operações de alta alavancagem antes do fechamento do fim de semana para explorar o gap (Client Agreement 5.2.2).',
    payout: 'Não aplicável: o saldo é seu e o saque é feito na área do cliente da corretora',
    leverage: 'Alavancagem dinâmica: diminui conforme o volume aberto aumenta (página oficial de alavancagem dinâmica).',
    riskLevel: 'Médio',
    mainRisk: 'Sem proteção garantida de saldo negativo: em mercado rápido o stop-out de 20% pode não conter a perda.',
    bestFor: 'Trader com conta real na Infinox que quer limites de perda e leitura de mercado no MT5.',
    officialSourceUrl: infinoxLegalUrl,
    officialDocumentUrl: infinoxLegalUrl,
    officialDocumentEmbeddable: false,
    sourceLabel: 'INFINOX Global Limited Client Agreement 27102026V2',
    lastReviewedAt: reviewedAt,
    confidence: 'high',
    completeness: 'complete',
    dataCompleteness: 'complete',
    evidenceStatus: 'verified',
    officialSources: infinoxSources,
    conflicts: [],
    monitorability: {
      automatic_mt5: [
        'Limite pessoal de perda diária',
        'Limite pessoal de perda total',
        'Lote calculado pelo risco',
        'Leitura SMC e probabilidade de ganho',
      ],
      manual_check: [
        'Chamada de margem (50%) e stop-out (20%): calculados pela corretora',
        'Uso de robô exige autorização por escrito da Infinox (Global)',
      ],
      not_supported_yet: ['Nível de margem ao vivo no painel'],
    },
    prohibitedPractices: [
      'Scalping para explorar spread anormal em liquidez baixa, inclusive com sistemas automáticos (Client Agreement 5.2.1).',
      'Abrir alta alavancagem antes do fim de semana, de notícia forte ou de dado econômico para explorar a proteção de saldo negativo (5.2.2).',
      'Operação coordenada, arbitragem de latência ou uso de preço atrasado.',
      'Operação algorítmica, automatizada ou por script sem autorização por escrito da Infinox (Global).',
    ],
    notes: [
      protectionNote,
      'Taxa de inatividade de USD 20 por mês depois de 6 meses sem operar, depositar ou sacar (Client Agreement 6.5). A conta não é encerrada.',
      'Conta STP: spread a partir de 0,9 pip, sem comissão. Conta ECN: spread a partir de 0,2 pip, com comissão.',
    ],
    tradingObjectives: ['Sem meta: o Fortify acompanha os limites pessoais de perda que você escolher.'],
    riskRules: [
      'Chamada de margem: com a margem abaixo de 50% do patrimônio, a Infinox recomenda depositar ou reduzir posições.',
      'Stop-out: com o patrimônio em 20% da margem exigida, a Infinox pode fechar a posição com maior perda, uma por vez, até voltar acima de 20%.',
      'Sem garantia de saldo negativo: o stop-out não protege em mercado rápido ou sem liquidez.',
    ],
    attentionRules: [
      'Os limites de perda são seus, não da corretora.',
      'Alta alavancagem antes de notícia ou fim de semana é vista como atividade suspeita.',
    ],
    operationalNotes: [
      'Contas da INFINOX Global Limited seguem o Client Agreement 27102026V2.',
      'Contas da Infinox Limited (FSC) seguem o Client Agreement v10-10032025: as regras de margem são as mesmas.',
    ],
    criticalRules: ['Limite pessoal diário', 'Limite pessoal total', 'Stop-out 20%', 'Notícias e fim de semana'],
  },
];


// ---- ROBOFOREX (varejo) ----
// Dados lidos nas páginas oficiais em 11/12/2026. Stop-out e margin call de cada conta
// ficam na tabela de tipos de conta do site (o Client Agreement 12.1 remete a ela): o
// Fortify NÃO copia esses números, manda o trader consultar a tabela da corretora.

const rfAccountsUrl = 'https://roboforex.com/es/forex-trading/trading/trading-accounts/';
const rfDocumentsUrl = 'https://roboforex.com/es/about/company/documents/';
const rfAgreementUrl = 'https://my.roboforex.com/files/document/client_agreement_bz_en.pdf';
const rfRiskUrl = 'https://roboforex.com/es/about/client/risk-warning/';
const rfNegativeUrl = 'https://roboforex.com/es/clients/services/negative-balance-protection/';
const rfRegulationUrl = 'https://roboforex.com/es/about/company/regulation/';

const roboforexSources: OfficialRuleSource[] = [
  { label: 'RoboForex Ltd (Belize) · Client Agreement', url: rfAgreementUrl, kind: 'official_terms', precedence: 1, lastAccessedAt: reviewedAt },
  { label: 'RoboForex · Tabela de tipos de conta (stop-out, margem, spread)', url: rfAccountsUrl, kind: 'official_website', precedence: 2, lastAccessedAt: reviewedAt },
  { label: 'RoboForex · Documentos legais', url: rfDocumentsUrl, kind: 'official_terms', precedence: 3, lastAccessedAt: reviewedAt },
  { label: 'RoboForex · Aviso de riscos (países não atendidos)', url: rfRiskUrl, kind: 'official_regulation', precedence: 4, lastAccessedAt: reviewedAt },
  { label: 'RoboForex · Proteção de saldo negativo', url: rfNegativeUrl, kind: 'official_website', precedence: 5, lastAccessedAt: reviewedAt },
  { label: 'RoboForex · Regulação (FSC Belize)', url: rfRegulationUrl, kind: 'official_regulation', precedence: 6, lastAccessedAt: reviewedAt },
];

const rfBrazilWarning =
  'ATENÇÃO: o aviso de risco da RoboForex diz que a RoboForex Ltd não atende clientes do Brasil (nem EUA, Canadá, Japão e outros). Confirme com a corretora se ela aceita a sua conta antes de abrir.';
const rfTableNote =
  'Stop-out e chamada de margem variam por tipo de conta: consulte a tabela de tipos de conta da RoboForex (o contrato, cláusula 12.1, remete a ela). O Fortify não mostra esses níveis.';

function roboforexProgram(model: {
  slug: string;
  name: string;
  leverage: string;
  spread: string;
  extra: string[];
}): PropFirmRuleProgram {
  return {
    id: `roboforex-${model.slug}-mt5`,
    firm: 'RoboForex',
    firmSlug: 'roboforex',
    programName: `Conta ${model.name}`,
    programType: 'Corretora',
    market: 'CFD/Forex',
    platforms: ['MT5'],
    accountSizes: [...BROKER_PROTECTION_LEVELS],
    accountSizeRows: protectionRows(),
    profitTarget: 'Não aplicável: conta de corretora não tem meta',
    dailyLoss: 'Limite pessoal do Fortify: 2%, 3% ou 5% do saldo inicial por dia, conforme o nível escolhido',
    maxLoss: 'Limite pessoal do Fortify: 6%, 10% ou 15% abaixo do saldo inicial, conforme o nível escolhido',
    drawdownType: 'Static',
    trailingDescription:
      'Limite pessoal medido a partir do saldo da conta quando o EA conecta. Não é regra da RoboForex: a corretora encerra posições só pelo stop-out de margem.',
    minTradingDays: 'Sem mínimo de dias de operação',
    consistencyRule: 'Sem regra de consistência',
    newsRule:
      'Operar em notícia é permitido, mas a RoboForex pode abrir um "período de restrição de alavancagem" em notícia importante e limitar a alavancagem efetiva a 1:200 (Client Agreement 6.11). Em notícia o stop pode escorregar.',
    weekendRule:
      'Na última hora antes do fim de semana ou de feriado a RoboForex pode reduzir a alavancagem da conta (Client Agreement 6.12) e, antes de pausas programadas, limitar a 1:100 (6.11).',
    payout: 'Não aplicável: o saldo é seu e o saque é feito na área de membros da corretora',
    leverage: `${model.leverage} (card oficial da conta). A corretora pode restringir em notícia e antes do fim de semana.`,
    riskLevel: 'Alto',
    mainRisk:
      'Alavancagem muito alta e stop-out próprio de cada conta: em mercado rápido a perda pode passar do limite que você escolheu. A própria corretora cita que 75,85% das contas de varejo perdem dinheiro com CFD.',
    bestFor: 'Trader com conta real na RoboForex que quer limites de perda e leitura de mercado no MT5.',
    officialSourceUrl: rfAccountsUrl,
    officialDocumentUrl: rfAgreementUrl,
    officialDocumentEmbeddable: false,
    sourceLabel: 'RoboForex Ltd · Client Agreement e tabela de contas',
    lastReviewedAt: reviewedAt,
    confidence: 'medium',
    completeness: 'partial',
    dataCompleteness: 'partial',
    evidenceStatus: 'verified',
    officialSources: roboforexSources,
    conflicts: [],
    monitorability: {
      automatic_mt5: [
        'Limite pessoal de perda diária',
        'Limite pessoal de perda total',
        'Lote calculado pelo risco',
        'Leitura SMC e probabilidade de ganho',
      ],
      manual_check: [
        'Stop-out e chamada de margem: consulte a tabela de tipos de conta da RoboForex',
        'Restrição de alavancagem em notícia e antes do fim de semana',
      ],
      not_supported_yet: ['Nível de margem ao vivo no painel'],
    },
    prohibitedPractices: ['Confira as práticas proibidas no Client Agreement da RoboForex.'],
    notes: [protectionNote, rfBrazilWarning, rfTableNote, ...model.extra],
    tradingObjectives: ['Sem meta: o Fortify acompanha os limites pessoais de perda que você escolher.'],
    riskRules: [
      'Stop-out: com o nível de margem no valor da tabela da sua conta, a RoboForex pode fechar posições; no MT5 fecha a de maior perda (Client Agreement 12.1 e 12.3).',
      'Proteção de saldo negativo: é um programa promocional da RoboForex Ltd que zera o saldo negativo, e a empresa pode negar o acesso sem dar motivo.',
    ],
    attentionRules: [
      'Os limites de perda são seus, não da corretora.',
      'Consulte a tabela de tipos de conta da corretora para stop-out, depósito mínimo e comissão.',
      rfBrazilWarning,
    ],
    operationalNotes: [
      `Spread flutuante ${model.spread} (card oficial).`,
      'R StocksTrader existe só na plataforma própria da RoboForex e não é MT5: o Fortify Guard não cobre.',
    ],
    criticalRules: ['Limite pessoal diário', 'Limite pessoal total', 'Stop-out: consulte a tabela da corretora'],
  };
}

export const roboforexBrokerPrograms: PropFirmRuleProgram[] = [
  roboforexProgram({
    slug: 'pro',
    name: 'Pro',
    leverage: 'Alavancagem até 1:2000',
    spread: 'desde 1,3 pip',
    extra: ['Conta Pro: MT4 e MT5.'],
  }),
  roboforexProgram({
    slug: 'procent',
    name: 'ProCent',
    leverage: 'Alavancagem até 1:2000',
    spread: 'desde 1,3 pip',
    extra: ['Conta ProCent (em centavos): a RoboForex a indica para testar estratégias e robôs. O saldo aparece em centavos no terminal.'],
  }),
  roboforexProgram({
    slug: 'prime',
    name: 'Prime',
    leverage: 'Alavancagem até 1:300',
    spread: 'desde 0 pip',
    extra: ['Conta Prime: MT4 e MT5.'],
  }),
  roboforexProgram({
    slug: 'ecn',
    name: 'ECN',
    leverage: 'Alavancagem até 1:500',
    spread: 'desde 0 pip',
    extra: ['Conta ECN: MT4 e MT5.'],
  }),
];

// ---- Qualquer outra corretora MT5 ----

const mt5MarginUrl = 'https://www.metatrader5.com/en/terminal/help/trading_advanced/margin_forex';
const mt5TradingUrl = 'https://www.metatrader5.com/en/terminal/help/trading/general_concept';

export const genericBrokerPrograms: PropFirmRuleProgram[] = [
  {
    id: 'corretora-mt5-limites-pessoais',
    firm: 'Outra corretora MT5',
    firmSlug: 'corretora-mt5',
    programName: 'Conta de corretora (limites pessoais)',
    programType: 'Corretora',
    market: 'CFD/Forex',
    platforms: ['MT5'],
    accountSizes: [...BROKER_PROTECTION_LEVELS],
    accountSizeRows: protectionRows(),
    profitTarget: 'Não aplicável: conta de corretora não tem meta',
    dailyLoss: 'Limite pessoal do Fortify: 2%, 3% ou 5% do saldo inicial por dia, conforme o nível escolhido',
    maxLoss: 'Limite pessoal do Fortify: 6%, 10% ou 15% abaixo do saldo inicial, conforme o nível escolhido',
    drawdownType: 'Static',
    trailingDescription:
      'Limite pessoal medido a partir do saldo da conta quando o EA conecta. A corretora só encerra posições pelo stop-out de margem do contrato dela.',
    minTradingDays: 'Sem mínimo de dias de operação',
    consistencyRule: 'Sem regra de consistência',
    newsRule: 'Confira no contrato da sua corretora. Em notícia o stop pode escorregar.',
    weekendRule: 'Confira no contrato da sua corretora se há swap ou restrição para manter posição no fim de semana.',
    payout: 'Não aplicável: o saldo é seu e o saque é feito com a sua corretora',
    leverage: 'Definida pela sua corretora e pelo tipo de conta.',
    riskLevel: 'Médio',
    mainRisk: 'Cada corretora define chamada de margem e stop-out: confira os níveis no contrato dela.',
    bestFor: 'Trader com conta real em qualquer corretora MT5 que quer limites de perda e leitura de mercado.',
    officialSourceUrl: mt5MarginUrl,
    officialDocumentUrl: mt5MarginUrl,
    officialDocumentEmbeddable: false,
    sourceLabel: 'MetaTrader 5 · cálculo de margem',
    lastReviewedAt: reviewedAt,
    confidence: 'high',
    completeness: 'complete',
    dataCompleteness: 'complete',
    evidenceStatus: 'verified',
    officialSources: [
      { label: 'MetaTrader 5 · Cálculo de margem', url: mt5MarginUrl, kind: 'official_website', precedence: 1, lastAccessedAt: reviewedAt },
      { label: 'MetaTrader 5 · Conceitos de negociação', url: mt5TradingUrl, kind: 'official_website', precedence: 2, lastAccessedAt: reviewedAt },
    ],
    conflicts: [],
    monitorability: {
      automatic_mt5: [
        'Limite pessoal de perda diária',
        'Limite pessoal de perda total',
        'Lote calculado pelo risco',
        'Leitura SMC e probabilidade de ganho',
      ],
      manual_check: ['Chamada de margem e stop-out: definidos no contrato da corretora'],
      not_supported_yet: ['Nível de margem ao vivo no painel'],
    },
    prohibitedPractices: ['Confira as práticas proibidas no contrato da sua corretora.'],
    notes: [protectionNote],
    tradingObjectives: ['Sem meta: o Fortify acompanha os limites pessoais de perda que você escolher.'],
    riskRules: [
      'Chamada de margem e stop-out: a corretora fecha posições quando o nível de margem cai abaixo do stop-out do contrato dela.',
    ],
    attentionRules: ['Os limites de perda são seus, não da corretora.'],
    operationalNotes: ['Use este perfil quando a sua corretora não estiver na lista.'],
    criticalRules: ['Limite pessoal diário', 'Limite pessoal total'],
  },
];
