import { useEffect, useMemo, type MouseEvent, type ReactNode } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { Bot, Check, Gift, MessageCircle, ShieldCheck } from 'lucide-react';
import { FortifyMark } from '@/components/brand/FortifyMark';
import { useForcedTheme } from '@/components/landing/PublicShell';
import { Orb } from '@/components/landing/cinematic/Orb';
import { Reveal } from '@/components/landing/cinematic/CinematicPage';
import { CINEMATIC_FONT_VARS, FONT_MONO, FONT_SANS, useCinematicFonts } from '@/components/landing/cinematic/fonts';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { cn } from '@/lib/utils';
import { WHATSAPP_VIP_GROUP_URL } from '@/content/grupoVip';
import { ANUAL_BONUS, ANUAL_IMAGEM, ANUAL_INCLUI, ANUAL_PRECO, anualCheckoutUrl } from '@/content/ofertaAnual';
import { trackAnualCheckout, trackAnualLead } from './ofertaAnualTracking';

/**
 * Página da oferta anual: Fortify Guard por 12 meses, R$ 197 no Pix ou 12x de
 * R$ 19,90 no cartão, com bônus do agente financeiro de IA. Mesmo visual e
 * mesmo rastreamento da /black-friday, sem prazo nem contagem regressiva.
 */

const EASE = [0.22, 1, 0.36, 1] as const;

/**
 * Navegador interno do Instagram/Facebook/WhatsApp. Ali `target="_blank"`
 * costuma abrir outra aba do próprio navegador interno, que nem sempre volta
 * direito do checkout ou entrega o link ao app. Navegar na mesma aba resolve.
 */
function isInAppBrowser() {
  if (typeof navigator === 'undefined') return false;
  return /Instagram|FBAN|FBAV|FB_IAB|FBIOS|Messenger|WhatsApp/i.test(navigator.userAgent);
}

// ---------------------------------------------------------------------------
// Botões
// ---------------------------------------------------------------------------

const CTA_BASE = cn(
  'group relative isolate inline-flex min-h-14 w-full select-none items-center justify-center gap-2 overflow-hidden rounded-2xl px-4 py-3 text-center text-[15px] font-semibold leading-snug tracking-[-0.005em] sm:px-6 sm:text-base',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:ring-offset-2 focus-visible:ring-offset-black',
);

const CTA_VARIANTE = {
  primario:
    'bg-white text-zinc-950 shadow-[0_1px_2px_rgba(0,0,0,0.4),0_12px_40px_-12px_rgba(165,88,251,0.65)] transition-shadow duration-300 hover:shadow-[0_1px_2px_rgba(0,0,0,0.4),0_16px_48px_-10px_rgba(165,88,251,0.85)]',
  secundario:
    'bg-white/[0.06] text-white shadow-[0_0_0_1px_rgba(255,255,255,0.2)] transition-colors duration-300 hover:bg-white/[0.1]',
} as const;

function CtaLink({
  href,
  variante,
  icon,
  onTrack,
  children,
}: {
  href: string;
  variante: keyof typeof CTA_VARIANTE;
  icon: ReactNode;
  onTrack: () => void;
  children: ReactNode;
}) {
  const reduceMotion = useReducedMotion();

  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onTrack();
    if (isInAppBrowser()) {
      event.preventDefault();
      // Pequena folga para o pixel e o dataLayer saírem antes da navegação.
      window.setTimeout(() => {
        window.location.href = href;
      }, 180);
    }
  };

  return (
    <motion.a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onClick}
      whileTap={reduceMotion ? undefined : { scale: 0.97 }}
      transition={{ type: 'spring', stiffness: 380, damping: 25 }}
      className={cn(CTA_BASE, CTA_VARIANTE[variante])}
    >
      {variante === 'primario' && !reduceMotion && (
        <motion.span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 -left-1/3 -z-10 w-1/3 skew-x-[-20deg] bg-gradient-to-r from-transparent via-violet-300/50 to-transparent"
          animate={{ x: ['0%', '450%'] }}
          transition={{ duration: 1.6, repeat: Infinity, repeatDelay: 2.8, ease: 'easeInOut' }}
        />
      )}
      {icon}
      <span>{children}</span>
    </motion.a>
  );
}

function CheckoutCta({ href, local }: { href: string; local: string }) {
  return (
    <CtaLink
      href={href}
      variante="primario"
      onTrack={() => trackAnualCheckout(local)}
      icon={<ShieldCheck className="h-5 w-5 shrink-0" aria-hidden="true" />}
    >
      Garantir meu acesso
    </CtaLink>
  );
}

function GrupoCta({ local }: { local: string }) {
  return (
    <CtaLink
      href={WHATSAPP_VIP_GROUP_URL}
      variante="secundario"
      onTrack={() => trackAnualLead(local)}
      icon={<MessageCircle className="h-5 w-5 shrink-0" aria-hidden="true" />}
    >
      Tirar dúvidas no grupo VIP
    </CtaLink>
  );
}

// ---------------------------------------------------------------------------
// Preço
// ---------------------------------------------------------------------------

/** Parcela em destaque, Pix logo abaixo e o total parcelado sempre visível junto. */
function Preco({ alinhamento = 'centro' }: { alinhamento?: 'centro' | 'responsivo' }) {
  return (
    <div
      className={cn(
        'flex flex-col items-center text-center',
        alinhamento === 'responsivo' && 'lg:items-start lg:text-left',
      )}
    >
      <p className="text-[13px] text-zinc-400">
        {ANUAL_PRECO.parcelas}x de{' '}
        <span className="text-[34px] font-semibold leading-none tracking-tight text-white sm:text-[40px]">
          {ANUAL_PRECO.parcela}
        </span>{' '}
        no cartão
      </p>
      <p className="mt-2 text-[15px] text-zinc-200">
        ou <strong className="font-semibold text-white">{ANUAL_PRECO.pix}</strong> no Pix, pagamento único
      </p>
      <p className="mt-1 text-[11.5px] text-zinc-500">
        No cartão parcelado o total é {ANUAL_PRECO.totalParcelado}. Acesso por 12 meses.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Hero
// ---------------------------------------------------------------------------

function Hero({ checkoutUrl }: { checkoutUrl: string }) {
  const reduceMotion = useReducedMotion();
  const enter = (delay: number) =>
    reduceMotion
      ? {}
      : {
          initial: { opacity: 0, y: 14 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.6, ease: EASE, delay },
        };

  return (
    <section aria-labelledby="anual-titulo" className="relative overflow-hidden px-5 pb-12 pt-6 sm:pt-12 lg:pt-16">
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 -top-[22vh] h-[52vh] opacity-80 sm:-top-[30vh] sm:h-[70vh]">
        <Orb />
      </div>

      {/* No celular: texto, preço e botões, depois a tela do produto.
          No desktop: texto e botões à esquerda, tela à direita. */}
      <div className="relative z-10 mx-auto grid max-w-5xl gap-6 [grid-template-areas:'texto'_'acoes'_'tela'] lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] lg:gap-x-14 lg:gap-y-7 lg:[grid-template-areas:'texto_tela'_'acoes_tela']">
        <div className="flex flex-col items-center text-center [grid-area:texto] lg:items-start lg:self-end lg:text-left">
          <motion.p
            {...enter(0)}
            className={`${FONT_MONO} inline-flex items-center gap-1.5 rounded-full bg-zinc-900/80 px-3 py-1 text-[10px] font-medium uppercase tracking-[0.22em] text-zinc-300 shadow-[0_0_0_1px_rgba(255,255,255,0.1)] backdrop-blur-md sm:text-[11px]`}
          >
            <span aria-hidden="true" className="inline-flex">
              <FortifyMark className="h-3 w-3 text-white" />
            </span>
            Plano anual · Fortify Guard
          </motion.p>

          <motion.h1
            id="anual-titulo"
            {...enter(0.06)}
            className="mt-3 text-balance text-[30px] font-semibold leading-[1.08] tracking-tight text-white sm:text-5xl lg:text-[50px]"
          >
            Fortify Guard por <span className="text-violet-300">menos de R$ 20</span> por mês
          </motion.h1>

          <motion.p
            {...enter(0.12)}
            className="mt-3 max-w-xl text-pretty text-[15px] leading-relaxed text-zinc-400 sm:text-base"
          >
            12 meses de acesso ao Fortify Guard no seu MT5, acompanhando ao vivo as regras da sua mesa.
          </motion.p>
        </div>

        <motion.div {...enter(0.18)} className="flex w-full flex-col items-center [grid-area:acoes] lg:items-start lg:self-start">
          <Preco alinhamento="responsivo" />
          <div className="mt-5 w-full max-w-md space-y-2.5">
            <CheckoutCta href={checkoutUrl} local="topo" />
            <GrupoCta local="topo" />
          </div>
          <p className="mt-2.5 max-w-md text-center text-[12px] leading-relaxed text-zinc-400 lg:text-left">
            Acesso liberado em até 12 h no mesmo e-mail do pagamento
          </p>
        </motion.div>

        {/* Sem animação de entrada: é o maior elemento da dobra no desktop e tem que pintar logo. */}
        <figure className="w-full [grid-area:tela] lg:self-center">
          <div className="relative aspect-video overflow-hidden rounded-2xl bg-zinc-950 shadow-[0_24px_80px_rgba(0,0,0,0.85),0_0_0_1px_rgba(255,255,255,0.1),inset_0_1px_1px_rgba(255,255,255,0.2)]">
            <img
              src={ANUAL_IMAGEM}
              alt="Fortify Guard aberto no MetaTrader 5: conta dentro das regras, folga de perda diária, drawdown máximo, consistência e dias mínimos."
              width={1280}
              height={720}
              decoding="async"
              className="absolute inset-0 h-full w-full object-cover"
            />
          </div>
          <figcaption className={`${FONT_MONO} mt-2.5 text-center text-[10px] uppercase tracking-[0.22em] text-zinc-500`}>
            Tela real · Fortify Guard no MT5
          </figcaption>
        </figure>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// O que você leva
// ---------------------------------------------------------------------------

function Inclui() {
  return (
    <section aria-labelledby="anual-inclui" className="px-5 py-12">
      <div className="mx-auto max-w-3xl">
        <h2 id="anual-inclui" className="text-center text-2xl font-semibold tracking-tight text-white sm:text-3xl">
          O que você leva
        </h2>
        <ul className="mt-8 grid gap-3 sm:grid-cols-3">
          {ANUAL_INCLUI.map((item, index) => (
            <Reveal as="li" key={item} delay={index * 0.05}>
              <div className="flex h-full items-center gap-3 rounded-2xl bg-zinc-900/60 p-4 shadow-[0_0_0_1px_rgba(255,255,255,0.08)]">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-violet-500/15 text-violet-200">
                  <Check className="h-4 w-4" aria-hidden="true" />
                </span>
                <span className="text-[15px] font-medium text-zinc-100">{item}</span>
              </div>
            </Reveal>
          ))}
        </ul>

        <Reveal delay={0.2}>
          <div className="mt-3 flex gap-4 rounded-2xl bg-gradient-to-br from-violet-950/70 to-indigo-950/60 p-5 shadow-[0_0_0_1px_rgba(165,88,251,0.45)]">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-violet-500/20 text-violet-200">
              <Bot className="h-5 w-5" aria-hidden="true" />
            </span>
            <div>
              <p className={`${FONT_MONO} inline-flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.2em] text-violet-200`}>
                <Gift className="h-3 w-3" aria-hidden="true" />
                Bônus exclusivo
              </p>
              <h3 className="mt-1 text-[16px] font-semibold text-white">{ANUAL_BONUS.titulo}</h3>
              <p className="mt-1 text-sm leading-relaxed text-zinc-300">{ANUAL_BONUS.texto}</p>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// FAQ
// ---------------------------------------------------------------------------

const FAQ = [
  {
    q: 'Quanto tempo dura o acesso?',
    a: '12 meses, contados a partir da liberação do acesso.',
  },
  {
    q: 'Como funciona o pagamento?',
    a: `No Pix, ${ANUAL_PRECO.pix} em pagamento único. No cartão, em até ${ANUAL_PRECO.parcelas}x de ${ANUAL_PRECO.parcela} (total de ${ANUAL_PRECO.totalParcelado}). O pagamento é processado pela Stripe.`,
  },
  {
    q: 'Quando recebo o acesso?',
    a: 'Em até 12 horas, no mesmo e-mail usado no pagamento. Se ainda não tem conta no Fortify, crie com esse e-mail.',
  },
  {
    q: 'Funciona em qual plataforma?',
    a: 'MetaTrader 5 para desktop. O Fortify Guard é instalado no seu MT5 e mostra o painel no próprio gráfico.',
  },
  {
    q: 'Posso usar em mais de uma conta?',
    a: 'O Plano Beginner cobre 1 conta MT5.',
  },
];

function Faq() {
  return (
    <section aria-labelledby="anual-faq" className="px-5 py-12">
      <div className="mx-auto max-w-2xl">
        <h2 id="anual-faq" className="text-center text-2xl font-semibold tracking-tight text-white sm:text-3xl">
          Dúvidas rápidas
        </h2>
        <Accordion type="single" collapsible className="mt-6">
          {FAQ.map(({ q, a }, index) => (
            <AccordionItem key={q} value={`item-${index}`} className="border-white/10">
              <AccordionTrigger className="min-h-12 text-left text-[15px] text-zinc-100 hover:no-underline">{q}</AccordionTrigger>
              <AccordionContent className="text-sm leading-relaxed text-zinc-400">{a}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Fechamento
// ---------------------------------------------------------------------------

function Fechamento({ checkoutUrl }: { checkoutUrl: string }) {
  return (
    <section aria-labelledby="anual-fim" className="px-5 pb-14 pt-4">
      <div className="mx-auto max-w-md text-center">
        <h2 id="anual-fim" className="text-xl font-semibold tracking-tight text-white sm:text-2xl">
          12 meses de Fortify Guard
        </h2>
        <div className="mt-4">
          <Preco />
        </div>
        <div className="mt-5 space-y-2.5">
          <CheckoutCta href={checkoutUrl} local="fim" />
          <GrupoCta local="fim" />
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Página
// ---------------------------------------------------------------------------

export default function OfertaAnualPage() {
  useForcedTheme('dark');
  useCinematicFonts();
  // Os utm_* da URL da página seguem para o checkout da Stripe.
  const checkoutUrl = useMemo(() => anualCheckoutUrl(window.location.search), []);

  useEffect(() => {
    const anterior = document.title;
    document.title = 'Fortify Guard anual · 12x de R$ 19,90 ou R$ 197 no Pix';
    // Página de campanha: não deve competir com /vendas na busca orgânica.
    const robots = document.createElement('meta');
    robots.name = 'robots';
    robots.content = 'noindex, follow';
    document.head.appendChild(robots);
    return () => {
      document.title = anterior;
      robots.remove();
    };
  }, []);

  return (
    <div
      style={CINEMATIC_FONT_VARS}
      className={`${FONT_SANS} relative min-h-screen w-full overflow-x-hidden bg-black text-white antialiased`}
    >
      <main>
        <Hero checkoutUrl={checkoutUrl} />
        <Inclui />
        <Faq />
        <Fechamento checkoutUrl={checkoutUrl} />
      </main>

      <footer className="border-t border-white/10 px-5 py-8 text-center text-[11px] leading-relaxed text-zinc-500">
        <p className="mx-auto max-w-xl">Operar envolve risco. O Fortify não é recomendação de investimento.</p>
        <p className="mx-auto mt-2 max-w-xl">
          Plano anual: acesso por 12 meses a partir da liberação. Pagamento processado pela Stripe.
        </p>
        <p className="mt-3">
          {/* <a> e não <Link>: esta página roda num router próprio, sem a rota /vendas. */}
          <a href="/vendas" className="underline-offset-2 hover:text-zinc-300 hover:underline">
            Conheça o Fortify
          </a>
        </p>
      </footer>
    </div>
  );
}
