/**
 * Configuração da página /anual: os dois planos do Fortify Guard, os mesmos do
 * vídeo da oferta e da mensagem do grupo VIP. Oferta sem prazo (sem contagem
 * nem barra de urgência).
 *
 *   Mensal:   R$ 47 por mês, cancela quando quiser.
 *   12 meses: R$ 197 no Pix ou no cartão, pagamento único, com o bônus do agente de IA.
 *
 * A /black-friday (vitalício) e a /grupo-vip continuam como estão; o atalho /bf
 * segue levando para a /black-friday.
 */

export type PlanoOferta = 'anual' | 'mensal';

/**
 * Link de pagamento da Stripe do plano de 12 meses (plink_1Uijer2aY34sNvUu98H7Pkg5),
 * produto "Fortify Guard Anual" (prod_VkE72nGA40Ql7S), R$ 197,00 em pagamento
 * único. A confirmação da Stripe fala em acesso de 12 meses liberado em até 12 h.
 *
 * NÃO é o link 14A5kwcQ… da Black Friday: aquele vende "Vitalício" e promete
 * acesso vitalício na confirmação.
 */
export const ANUAL_CHECKOUT_URL = 'https://buy.stripe.com/7sY4gs9EjbtiehPbySaMU05';

/**
 * Link de pagamento da Stripe do plano mensal (plink_1UjIMo2aY34sNvUuRgQy5NGG),
 * produto "Fortify Beginner - Mensal" (prod_VRvS5IbS0Bb895), assinatura de
 * R$ 47,00 por mês. A confirmação fala em acesso liberado em até 12 h e em
 * cancelar quando quiser respondendo o recibo do pagamento.
 */
export const MENSAL_CHECKOUT_URL = 'https://buy.stripe.com/eVqeV6cQvdBq0qZdH0aMU06';

export const CHECKOUT_URL: Record<PlanoOferta, string> = {
  anual: ANUAL_CHECKOUT_URL,
  mensal: MENSAL_CHECKOUT_URL,
};

/**
 * Vídeo da oferta (o mesmo do grupo, em 720x1280). Nesta versão o vídeo termina
 * na tela dos planos: a frase final "o link está na mensagem" ficou de fora,
 * porque aqui os botões estão logo abaixo.
 */
export const OFERTA_VIDEO = {
  src: '/videos/FORTIFY_Potencial_web.mp4',
  poster: '/videos/FORTIFY_Potencial_poster.jpg',
  duracao: '29 s',
} as const;

/** Tela real do Fortify Guard aberto no MT5 (a mesma da /grupo-vip). */
export const ANUAL_IMAGEM = '/videos/fortify-guard-instalar.jpg';

export const MENSAL_PRECO = {
  valor: 'R$ 47',
  /** 12 x R$ 47: a comparação que o vídeo e a mensagem do grupo fazem. */
  dozeMeses: 'R$ 564',
} as const;

export const ANUAL_PRECO = {
  valor: 'R$ 197',
} as const;

/** O que os dois planos incluem. Só fatos do produto e do pagamento, sem promessa de resultado. */
export const PLANO_INCLUI = ['Plano Beginner com 1 conta MT5', 'Fortify Guard no seu MT5'] as const;

/** O bônus está no produto "Fortify Guard Anual" da Stripe; o mensal não traz bônus. */
export const ANUAL_BONUS = {
  titulo: 'Bônus: agente financeiro de IA',
  texto: '56 skills para planejamento e performance.',
} as const;

/**
 * UTMs que a Stripe aceita no link de pagamento (docs.stripe.com/payment-links/url-parameters).
 * gclid, fbclid e qualquer outro parâmetro ficam de fora.
 */
const UTM_ACEITOS_PELA_STRIPE = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;

/** A Stripe descarta valores fora deste formato; aqui eles nem chegam a ser enviados. */
const VALOR_UTM_ACEITO = /^[A-Za-z0-9_-]{1,150}$/;

/** Link de pagamento do plano com os utm_* da URL da página repassados. */
export function ofertaCheckoutUrl(plano: PlanoOferta, search = '') {
  const origem = new URLSearchParams(search);
  const destino = new URL(CHECKOUT_URL[plano]);
  for (const chave of UTM_ACEITOS_PELA_STRIPE) {
    const valor = origem.get(chave);
    if (valor && VALOR_UTM_ACEITO.test(valor)) destino.searchParams.set(chave, valor);
  }
  return destino.toString();
}
