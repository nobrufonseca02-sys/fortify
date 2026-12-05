import { pushDataLayerEvent, trackGrupoVipLead } from '@/lib/analytics';
import type { PlanoOferta } from '@/content/ofertaAnual';

/**
 * Eventos da página /anual, pelo mesmo pixel e o mesmo dataLayer de
 * src/lib/analytics.ts (o pixel só existe depois do consentimento de marketing).
 */

/** Valor do primeiro pagamento em reais, como o Meta e o GA4 esperam. */
const PLANOS: Record<PlanoOferta, { chaveSessao: string; valor: number; itemId: string; itemNome: string }> = {
  anual: { chaveSessao: 'fortify_checkout_anual', valor: 197, itemId: 'fortify_guard_anual', itemNome: 'Fortify Guard Anual' },
  mensal: { chaveSessao: 'fortify_checkout_mensal', valor: 47, itemId: 'fortify_guard_mensal', itemNome: 'Fortify Guard Mensal' },
};

/**
 * InitiateCheckout: clique para pagar um dos planos. Conta UMA vez por sessão
 * e por plano (quem toca no botão do topo e no do fim é a mesma pessoa). O
 * `event_id` vai no dataLayer e no fbq para o Meta deduplicar.
 */
export function trackOfertaCheckout(plano: PlanoOferta, ctaLocation: string) {
  if (typeof window === 'undefined') return;
  const { chaveSessao, valor, itemId, itemNome } = PLANOS[plano];

  let jaContou = false;
  try {
    jaContou = window.sessionStorage.getItem(chaveSessao) !== null;
    if (!jaContou) window.sessionStorage.setItem(chaveSessao, String(Date.now()));
  } catch {
    // Navegador interno sem sessionStorage: segue contando, melhor que perder o sinal.
  }
  if (jaContou) return;

  const eventId = `${plano}_checkout_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  pushDataLayerEvent('begin_checkout', {
    source: 'oferta_anual',
    plano,
    cta_location: ctaLocation,
    event_id: eventId,
    ecommerce: {
      currency: 'BRL',
      value: valor,
      items: [{ item_id: itemId, item_name: itemNome }],
    },
  });

  if (typeof window.fbq === 'function') {
    window.fbq(
      'track',
      'InitiateCheckout',
      { value: valor, currency: 'BRL', content_ids: [itemId], content_type: 'product', num_items: 1 },
      { eventID: eventId },
    );
  }
}

/** Lead: clique para entrar no grupo VIP, o mesmo evento da /grupo-vip. */
export function trackAnualLead(ctaLocation: string) {
  trackGrupoVipLead(`anual_${ctaLocation}`);
}
