import { pushDataLayerEvent, trackGrupoVipLead } from '@/lib/analytics';

/**
 * Eventos da página /anual, pelo mesmo pixel e o mesmo dataLayer de
 * src/lib/analytics.ts (o pixel só existe depois do consentimento de marketing).
 */

const CHECKOUT_ANUAL_KEY = 'fortify_checkout_anual';

/** Valor à vista em reais, como o Meta e o GA4 esperam. */
const VALOR_REAIS = 197;
const ITEM_ID = 'fortify_guard_anual';

/**
 * InitiateCheckout: clique em "Garantir meu acesso". Conta UMA vez por sessão
 * (quem toca no botão do topo e no do fim é a mesma pessoa). O `event_id` vai
 * no dataLayer e no fbq para o Meta deduplicar.
 */
export function trackAnualCheckout(ctaLocation: string) {
  if (typeof window === 'undefined') return;

  let jaContou = false;
  try {
    jaContou = window.sessionStorage.getItem(CHECKOUT_ANUAL_KEY) !== null;
    if (!jaContou) window.sessionStorage.setItem(CHECKOUT_ANUAL_KEY, String(Date.now()));
  } catch {
    // Navegador interno sem sessionStorage: segue contando, melhor que perder o sinal.
  }
  if (jaContou) return;

  const eventId = `anual_checkout_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  pushDataLayerEvent('begin_checkout', {
    source: 'oferta_anual',
    cta_location: ctaLocation,
    event_id: eventId,
    ecommerce: {
      currency: 'BRL',
      value: VALOR_REAIS,
      items: [{ item_id: ITEM_ID, item_name: 'Fortify Guard Anual' }],
    },
  });

  if (typeof window.fbq === 'function') {
    window.fbq(
      'track',
      'InitiateCheckout',
      { value: VALOR_REAIS, currency: 'BRL', content_ids: [ITEM_ID], content_type: 'product', num_items: 1 },
      { eventID: eventId },
    );
  }
}

/** Lead: clique para entrar no grupo VIP, o mesmo evento da /grupo-vip. */
export function trackAnualLead(ctaLocation: string) {
  trackGrupoVipLead(`anual_${ctaLocation}`);
}
