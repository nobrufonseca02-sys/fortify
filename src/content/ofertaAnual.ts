/**
 * Configuração da página /anual: Fortify Guard por 12 meses, R$ 197 no Pix ou
 * 12x de R$ 19,90 no cartão. Oferta sem prazo (sem contagem nem barra de urgência).
 *
 * A /black-friday (vitalício) e a /grupo-vip continuam como estão; o atalho /bf
 * segue levando para a /black-friday.
 */

/**
 * Link de pagamento da Stripe do plano anual (plink_1Uijer2aY34sNvUu98H7Pkg5),
 * produto "Fortify Guard Anual" (prod_VkE72nGA40Ql7S), R$ 197,00. A confirmação
 * da Stripe fala em acesso de 12 meses liberado em até 12 h.
 *
 * NÃO é o link 14A5kwcQ… da Black Friday: aquele vende "Vitalício" e promete
 * acesso vitalício na confirmação.
 */
export const ANUAL_CHECKOUT_URL = 'https://buy.stripe.com/7sY4gs9EjbtiehPbySaMU05';

/** Tela real do Fortify Guard aberto no MT5 (a mesma da /grupo-vip). */
export const ANUAL_IMAGEM = '/videos/fortify-guard-instalar.jpg';

export const ANUAL_PRECO = {
  pix: 'R$ 197',
  parcelas: 12,
  parcela: 'R$ 19,90',
  /** 12 x R$ 19,90. Aparece junto das parcelas: na venda parcelada o total tem que estar visível. */
  totalParcelado: 'R$ 238,80',
} as const;

/** O que a oferta inclui. Só fatos do produto e do pagamento, sem promessa de resultado. */
export const ANUAL_INCLUI = [
  'Plano Beginner com 1 conta MT5',
  'Fortify Guard no seu MT5',
  'Acesso por 12 meses',
] as const;

export const ANUAL_BONUS = {
  titulo: 'Agente financeiro de IA',
  texto: '56 skills para planejamento e performance. Bônus exclusivo desta oferta.',
} as const;

/**
 * UTMs que a Stripe aceita no link de pagamento (docs.stripe.com/payment-links/url-parameters).
 * gclid, fbclid e qualquer outro parâmetro ficam de fora.
 */
const UTM_ACEITOS_PELA_STRIPE = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;

/** A Stripe descarta valores fora deste formato; aqui eles nem chegam a ser enviados. */
const VALOR_UTM_ACEITO = /^[A-Za-z0-9_-]{1,150}$/;

/** Link de pagamento com os utm_* da URL da página repassados. */
export function anualCheckoutUrl(search = '') {
  const origem = new URLSearchParams(search);
  const destino = new URL(ANUAL_CHECKOUT_URL);
  for (const chave of UTM_ACEITOS_PELA_STRIPE) {
    const valor = origem.get(chave);
    if (valor && VALOR_UTM_ACEITO.test(valor)) destino.searchParams.set(chave, valor);
  }
  return destino.toString();
}
