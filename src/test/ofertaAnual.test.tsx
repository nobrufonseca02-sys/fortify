import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import OfertaAnualPage from '../pages/landing/OfertaAnualPage';
import { ANUAL_CHECKOUT_URL } from '@/content/ofertaAnual';
import { BF_CHECKOUT_URL } from '@/content/blackFriday';
import { WHATSAPP_VIP_GROUP_URL } from '@/content/grupoVip';

/**
 * Página /anual. Os testes guardam o que custa dinheiro ou gera reclamação se
 * quebrar: o link de pagamento do plano ANUAL (não o vitalício da Black Friday),
 * os UTMs que a Stripe aceita, o total do parcelado visível e a rota abrindo
 * sem depender do Supabase.
 */

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: null, session: null, loading: false, startupError: null, retryStartup: () => {} }),
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
}));

const PAGAR = 'Garantir meu acesso';
const GRUPO = 'Tirar dúvidas no grupo VIP';

type Evento = { event: string; event_id?: string; cta_location?: string; ecommerce?: { value?: number } };

function eventos(nome: string): Evento[] {
  return ((window as unknown as { dataLayer?: Evento[] }).dataLayer || []).filter((e) => e && e.event === nome);
}

function clicarSemNavegar(link: HTMLElement) {
  const impedir = (event: Event) => event.preventDefault();
  link.addEventListener('click', impedir);
  fireEvent.click(link);
  link.removeEventListener('click', impedir);
}

beforeEach(() => {
  window.dataLayer = [];
  window.sessionStorage.clear();
  window.localStorage.clear();
  delete window.fbq;
  window.history.replaceState({}, '', '/anual?utm_source=whatsapp&utm_campaign=anual-197&utm_content=Mensagem%201&fbclid=abc');
});

afterEach(() => {
  delete window.fbq;
  window.history.replaceState({}, '', '/');
});

describe('página /anual', () => {
  it('usa o link do plano anual, não o vitalício da Black Friday', () => {
    expect(ANUAL_CHECKOUT_URL).not.toBe(BF_CHECKOUT_URL);
    render(<OfertaAnualPage />);

    const pagar = screen.getAllByRole('link', { name: PAGAR });
    expect(pagar).toHaveLength(2);
    for (const link of pagar) {
      const url = new URL(link.getAttribute('href') || '');
      expect(`${url.origin}${url.pathname}`).toBe(ANUAL_CHECKOUT_URL);
      // UTM válido segue; valor com espaço e fbclid ficam de fora.
      expect(url.searchParams.get('utm_source')).toBe('whatsapp');
      expect(url.searchParams.get('utm_campaign')).toBe('anual-197');
      expect(url.searchParams.has('utm_content')).toBe(false);
      expect(url.searchParams.has('fbclid')).toBe(false);
    }

    for (const link of screen.getAllByRole('link', { name: GRUPO })) {
      expect(link.getAttribute('href')).toBe(WHATSAPP_VIP_GROUP_URL);
    }
  });

  it('mostra as parcelas, o Pix e o total do parcelado, sem prometer acesso vitalício', () => {
    const { container } = render(<OfertaAnualPage />);
    const texto = container.textContent || '';

    expect(texto).toContain('R$ 19,90');
    expect(texto).toContain('R$ 197');
    expect(texto).toContain('R$ 238,80');
    expect(texto).toContain('12 meses');
    expect(texto.toLowerCase()).not.toContain('vitalício');
  });

  it('conta o InitiateCheckout uma vez por sessão, com o valor à vista', () => {
    const fbq = vi.fn();
    window.fbq = fbq;
    render(<OfertaAnualPage />);

    const [topo, fim] = screen.getAllByRole('link', { name: PAGAR });
    clicarSemNavegar(topo);
    clicarSemNavegar(fim);

    const checkout = eventos('begin_checkout');
    expect(checkout).toHaveLength(1);
    expect(checkout[0]).toMatchObject({ cta_location: 'topo', ecommerce: { value: 197 } });
    expect(fbq).toHaveBeenCalledWith(
      'track',
      'InitiateCheckout',
      expect.objectContaining({ value: 197, currency: 'BRL' }),
      { eventID: checkout[0].event_id },
    );
  });

  it('abre pela rota /anual sem passar pela espera do Supabase', async () => {
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent('menos de R$ 20');
  });
});
