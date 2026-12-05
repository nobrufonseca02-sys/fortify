import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import OfertaAnualPage from '../pages/landing/OfertaAnualPage';
import { ANUAL_CHECKOUT_URL, MENSAL_CHECKOUT_URL, OFERTA_VIDEO } from '@/content/ofertaAnual';
import { BF_CHECKOUT_URL } from '@/content/blackFriday';
import { WHATSAPP_VIP_GROUP_URL } from '@/content/grupoVip';

/**
 * Página /anual. Os testes guardam o que custa dinheiro ou gera reclamação se
 * quebrar: cada botão no link de pagamento do seu plano (nenhum no vitalício da
 * Black Friday), os UTMs que a Stripe aceita, os preços e a comparação do vídeo,
 * o bônus só no plano de 12 meses, o aviso de simulação junto do vídeo e a rota
 * abrindo sem depender do Supabase.
 */

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: null, session: null, loading: false, startupError: null, retryStartup: () => {} }),
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
}));

const PAGAR_ANUAL = 'Garantir 12 meses por R$ 197';
const PAGAR_MENSAL = 'Assinar por R$ 47/mês';
const GRUPO = 'Dúvidas? Chame a equipe no grupo VIP';
const AVISO = 'Simulação ilustrativa. Probabilidade não é garantia de resultado. Operar envolve risco.';

type Evento = {
  event: string;
  event_id?: string;
  plano?: string;
  cta_location?: string;
  ecommerce?: { value?: number };
};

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
  it('leva cada botão ao link de pagamento do seu plano, com os UTMs aceitos', () => {
    expect(new Set([ANUAL_CHECKOUT_URL, MENSAL_CHECKOUT_URL, BF_CHECKOUT_URL]).size).toBe(3);
    render(<OfertaAnualPage />);

    const planos = [
      [PAGAR_ANUAL, ANUAL_CHECKOUT_URL],
      [PAGAR_MENSAL, MENSAL_CHECKOUT_URL],
    ] as const;
    for (const [nome, destino] of planos) {
      const links = screen.getAllByRole('link', { name: nome });
      // Topo, seção de planos e fechamento.
      expect(links).toHaveLength(3);
      for (const link of links) {
        const url = new URL(link.getAttribute('href') || '');
        expect(`${url.origin}${url.pathname}`).toBe(destino);
        // UTM válido segue; valor com espaço e fbclid ficam de fora.
        expect(url.searchParams.get('utm_source')).toBe('whatsapp');
        expect(url.searchParams.get('utm_campaign')).toBe('anual-197');
        expect(url.searchParams.has('utm_content')).toBe(false);
        expect(url.searchParams.has('fbclid')).toBe(false);
      }
    }

    const grupo = screen.getAllByRole('link', { name: GRUPO });
    expect(grupo).toHaveLength(2);
    for (const link of grupo) {
      expect(link.getAttribute('href')).toBe(WHATSAPP_VIP_GROUP_URL);
    }
  });

  it('mostra os dois preços e a comparação do vídeo, com o bônus só no plano de 12 meses', () => {
    const { container } = render(<OfertaAnualPage />);
    const texto = container.textContent || '';

    expect(texto).toContain('No mensal, 12 meses saem R$ 564');
    expect(texto.toLowerCase()).not.toContain('vitalício');
    expect(texto).not.toContain('—');

    const mensal = within(screen.getByRole('group', { name: 'Mensal' }));
    expect(mensal.getByText('R$ 47')).toBeInTheDocument();
    expect(mensal.getByText('Cancela quando quiser.')).toBeInTheDocument();
    expect(mensal.getByRole('link', { name: PAGAR_MENSAL })).toBeInTheDocument();
    expect(mensal.queryByText(/56 skills/)).toBeNull();

    const anual = within(screen.getByRole('group', { name: '12 meses' }));
    expect(anual.getByText('R$ 197')).toBeInTheDocument();
    expect(anual.getByText('No Pix ou no cartão, pagamento único.')).toBeInTheDocument();
    expect(anual.getByText(/56 skills/)).toBeInTheDocument();
    expect(anual.getByRole('link', { name: PAGAR_ANUAL })).toBeInTheDocument();
  });

  it('conta o InitiateCheckout uma vez por sessão em cada plano, com o valor de cada um', () => {
    const fbq = vi.fn();
    window.fbq = fbq;
    render(<OfertaAnualPage />);

    const anual = screen.getAllByRole('link', { name: PAGAR_ANUAL });
    const mensal = screen.getAllByRole('link', { name: PAGAR_MENSAL });
    clicarSemNavegar(anual[0]);
    clicarSemNavegar(anual[2]);
    clicarSemNavegar(mensal[1]);
    clicarSemNavegar(mensal[2]);

    const checkout = eventos('begin_checkout');
    expect(checkout).toHaveLength(2);
    expect(checkout[0]).toMatchObject({ plano: 'anual', cta_location: 'topo', ecommerce: { value: 197 } });
    expect(checkout[1]).toMatchObject({ plano: 'mensal', cta_location: 'planos', ecommerce: { value: 47 } });

    const iniciados = fbq.mock.calls.filter((chamada) => chamada[1] === 'InitiateCheckout');
    expect(iniciados).toEqual([
      ['track', 'InitiateCheckout', expect.objectContaining({ value: 197, currency: 'BRL' }), { eventID: checkout[0].event_id }],
      ['track', 'InitiateCheckout', expect.objectContaining({ value: 47, currency: 'BRL' }), { eventID: checkout[1].event_id }],
    ]);
  });

  it('só carrega o vídeo da oferta no toque, com o aviso de simulação junto', () => {
    render(<OfertaAnualPage />);

    expect(document.querySelector('video')).toBeNull();
    expect(screen.getByText(AVISO)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Assistir ao vídeo do Fortify Guard' }));
    const video = document.querySelector('video');
    expect(video?.getAttribute('src')).toBe(OFERTA_VIDEO.src);
    expect(video?.getAttribute('poster')).toBe(OFERTA_VIDEO.poster);
  });

  it('abre pela rota /anual sem passar pela espera do Supabase', async () => {
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent('Chega de operar no achismo');
  });
});
