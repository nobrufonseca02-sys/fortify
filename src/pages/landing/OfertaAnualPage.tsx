import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { Check, Gauge, Gift, Layers, MessageCircle, Play, ShieldCheck, Target } from 'lucide-react';
import { FortifyMark } from '@/components/brand/FortifyMark';
import { useForcedTheme } from '@/components/landing/PublicShell';
import { Orb } from '@/components/landing/cinematic/Orb';
import { Reveal } from '@/components/landing/cinematic/CinematicPage';
import { CINEMATIC_FONT_VARS, FONT_MONO, FONT_SANS, useCinematicFonts } from '@/components/landing/cinematic/fonts';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { cn } from '@/lib/utils';
import { WHATSAPP_VIP_GROUP_URL } from '@/content/grupoVip';
import {
  ANUAL_BONUS,
  ANUAL_IMAGEM,
  ANUAL_PRECO,
  MENSAL_PRECO,
  OFERTA_VIDEO,
  PLANO_INCLUI,
  ofertaCheckoutUrl,
  type PlanoOferta,
} from '@/content/ofertaAnual';
import { trackAnualLead, trackOfertaCheckout } from './ofertaAnualTracking';

/**
 * Página da oferta do Fortify Guard com os dois planos do vídeo e da mensagem
 * do grupo: mensal (R$ 47 por mês, cancela quando quiser) e 12 meses (R$ 197
 * no Pix ou no cartão, com o bônus do agente financeiro de IA). Mesmo visual e
 * mesmo rastreamento da /black-friday, sem prazo nem contagem regressiva.
 */

const EASE = [0.22, 1, 0.36, 1] as const;

type Links = Record<PlanoOferta, string>;

/** O texto do botão já diz o plano e o preço, igual em todos os lugares da página. */
const ROTULO_CHECKOUT: Record<PlanoOferta, string> = {
  anual: `Garantir 12 meses por ${ANUAL_PRECO.valor}`,
  mensal: `Assinar por ${MENSAL_PRECO.valor}/mês`,
};

/**
 * Navegador interno do Instagram/Facebook/WhatsApp. Ali `target="_blank"`
 * costuma abrir outra aba do próprio navegador interno, que nem sempre volta
 * direito do checkout ou entrega o link ao app. Navegar na mesma aba resolve.
 */
function isInAppBrowser() {
  if (typeof navigator === 'undefined') return false;
  return /Instagram|FBAN|FBAV|FB_IAB|FBIOS|Messenger|WhatsApp/i.test(navigator.userAgent);
}

/** Conta o clique e, no navegador interno, navega na mesma aba depois de uma folga para o pixel sair. */
function aoClicar(href: string, onTrack: () => void) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    onTrack();
    if (isInAppBrowser()) {
      event.preventDefault();
      window.setTimeout(() => {
        window.location.href = href;
      }, 180);
    }
  };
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
  icon?: ReactNode;
  onTrack: () => void;
  children: ReactNode;
}) {
  const reduceMotion = useReducedMotion();

  return (
    <motion.a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={aoClicar(href, onTrack)}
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

/** 12 meses é o botão principal; o mensal fica como secundário logo abaixo. */
function CheckoutCta({ plano, href, local }: { plano: PlanoOferta; href: string; local: string }) {
  return (
    <CtaLink
      href={href}
      variante={plano === 'anual' ? 'primario' : 'secundario'}
      onTrack={() => trackOfertaCheckout(plano, local)}
      icon={plano === 'anual' ? <ShieldCheck className="h-5 w-5 shrink-0" aria-hidden="true" /> : undefined}
    >
      {ROTULO_CHECKOUT[plano]}
    </CtaLink>
  );
}

function GrupoLink({ local, className }: { local: string; className?: string }) {
  return (
    <a
      href={WHATSAPP_VIP_GROUP_URL}
      target="_blank"
      rel="noopener noreferrer"
      onClick={aoClicar(WHATSAPP_VIP_GROUP_URL, () => trackAnualLead(local))}
      className={cn(
        'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-3 text-[14px] font-medium text-zinc-200 underline-offset-4 transition-colors hover:text-white hover:underline',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70',
        className,
      )}
    >
      <MessageCircle className="h-4 w-4 shrink-0 text-emerald-300" aria-hidden="true" />
      <span>Dúvidas? Chame a equipe no grupo VIP</span>
    </a>
  );
}

// ---------------------------------------------------------------------------
// Vídeo da oferta
// ---------------------------------------------------------------------------

function VideoDaOferta() {
  const [tocando, setTocando] = useState(false);

  return (
    <figure className="mx-auto w-[min(62vw,250px)] sm:w-[270px] lg:w-[320px]">
      <div className="relative aspect-[9/16] overflow-hidden rounded-[22px] bg-zinc-950 shadow-[0_24px_80px_rgba(0,0,0,0.85),0_0_0_1px_rgba(255,255,255,0.1),inset_0_1px_1px_rgba(255,255,255,0.2)]">
        {tocando ? (
          <video
            className="absolute inset-0 h-full w-full bg-black object-contain"
            src={OFERTA_VIDEO.src}
            poster={OFERTA_VIDEO.poster}
            controls
            autoPlay
            playsInline
          />
        ) : (
          <button
            type="button"
            onClick={() => setTocando(true)}
            className="group absolute inset-0 block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/70"
            aria-label="Assistir ao vídeo do Fortify Guard"
          >
            {/* A capa carrega já, nas dimensões reais, para não haver salto de layout. */}
            <img
              src={OFERTA_VIDEO.poster}
              alt=""
              width={720}
              height={1280}
              decoding="async"
              fetchPriority="high"
              className="absolute inset-0 h-full w-full object-cover"
            />
            <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-1/4 bg-gradient-to-t from-black/85 to-transparent" />
            <span className="absolute inset-x-0 bottom-4 flex justify-center">
              <span className="inline-flex items-center gap-2 rounded-full bg-white/95 px-4 py-2 text-[13px] font-semibold text-zinc-950 shadow-[0_8px_32px_rgba(0,0,0,0.6)] transition-transform duration-300 group-hover:scale-105">
                <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                Assistir ao vídeo · {OFERTA_VIDEO.duracao}
              </span>
            </span>
          </button>
        )}
      </div>
      {/* O vídeo mostra probabilidade, ordem e lucro simulados: o aviso fica colado nele. */}
      <figcaption className="mt-2.5 text-pretty text-center text-[11px] leading-relaxed text-zinc-500">
        Simulação ilustrativa. Probabilidade não é garantia de resultado. Operar envolve risco.
      </figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------------------
// Hero
// ---------------------------------------------------------------------------

function Hero({ links }: { links: Links }) {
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

      {/* No celular: texto e botões, depois o vídeo (quem chega pelo grupo já viu o vídeo).
          No desktop: texto e botões à esquerda, vídeo à direita. */}
      <div className="relative z-10 mx-auto grid max-w-5xl gap-6 [grid-template-areas:'texto'_'acoes'_'video'] lg:grid-cols-[minmax(0,1fr)_320px] lg:grid-rows-[1fr_1fr] lg:gap-x-16 lg:gap-y-7 lg:[grid-template-areas:'texto_video'_'acoes_video']">
        <div className="flex flex-col items-center text-center [grid-area:texto] lg:items-start lg:self-end lg:text-left">
          <motion.p
            {...enter(0)}
            className={`${FONT_MONO} inline-flex items-center gap-1.5 rounded-full bg-zinc-900/80 px-3 py-1 text-[10px] font-medium uppercase tracking-[0.22em] text-zinc-300 shadow-[0_0_0_1px_rgba(255,255,255,0.1)] backdrop-blur-md sm:text-[11px]`}
          >
            <span aria-hidden="true" className="inline-flex">
              <FortifyMark className="h-3 w-3 text-white" />
            </span>
            Fortify Guard · mensal ou 12 meses
          </motion.p>

          <motion.h1
            id="anual-titulo"
            {...enter(0.06)}
            className="mt-3 text-balance text-[32px] font-semibold leading-[1.06] tracking-tight text-white sm:text-5xl lg:text-[54px]"
          >
            Chega de operar no <span className="text-violet-300">achismo</span>
          </motion.h1>

          <motion.p
            {...enter(0.12)}
            className="mt-3 max-w-xl text-pretty text-[15px] leading-relaxed text-zinc-400 sm:text-base"
          >
            O Fortify Guard estuda o histórico do ativo no seu MT5, marca a estrutura do mercado e calcula a
            probabilidade do setup antes de você entrar. E protege as regras da sua mesa ao vivo.
          </motion.p>
        </div>

        <motion.div {...enter(0.18)} className="flex w-full flex-col items-center [grid-area:acoes] lg:items-start lg:self-start">
          <div className="w-full max-w-md space-y-2.5">
            <CheckoutCta plano="anual" href={links.anual} local="topo" />
            <CheckoutCta plano="mensal" href={links.mensal} local="topo" />
          </div>
          <p className="mt-3 max-w-md text-center text-[12.5px] leading-relaxed text-zinc-400 lg:text-left">
            12 meses: {ANUAL_PRECO.valor} no Pix ou no cartão. No mensal, 12 meses saem {MENSAL_PRECO.dozeMeses}.
          </p>
          <GrupoLink local="topo" className="mt-1.5 lg:-ml-3" />
        </motion.div>

        {/* Sem animação de entrada: a capa é um dos maiores elementos da dobra e tem que pintar logo. */}
        <div className="[grid-area:video] lg:self-center">
          <VideoDaOferta />
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// O que o Fortify Guard faz (as cenas do vídeo, na ordem)
// ---------------------------------------------------------------------------

const PASSOS = [
  {
    icone: Layers,
    titulo: 'Estuda o histórico do ativo',
    texto: 'Varre as velas do seu MT5 e marca a estrutura do mercado: Order Blocks, FVG, CHoCH e BOS.',
  },
  {
    icone: Gauge,
    titulo: 'Calcula a probabilidade do setup',
    texto: 'Índice de probabilidade por confluência SMC, com quantos casos iguais o histórico teve. Antes de você entrar.',
  },
  {
    icone: Target,
    titulo: 'Lote, stop e alvo prontos',
    texto: 'Você diz quanto quer arriscar. O Fortify Guard calcula o lote e posiciona o stop técnico e o alvo. Um clique, sempre com confirmação.',
  },
  {
    icone: ShieldCheck,
    titulo: 'Regras da mesa protegidas ao vivo',
    texto: 'Perda diária, drawdown máximo, consistência e dias mínimos acompanhados do primeiro ao último trade.',
  },
] as const;

function ComoFunciona() {
  return (
    <section aria-labelledby="anual-como" className="px-5 py-12">
      <div className="mx-auto max-w-5xl">
        <h2 id="anual-como" className="text-center text-2xl font-semibold tracking-tight text-white sm:text-3xl">
          O que o Fortify Guard faz no seu MT5
        </h2>
        <div className="mt-8 grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:items-center lg:gap-10">
          <ol className="grid gap-3">
            {PASSOS.map(({ icone: Icone, titulo, texto }, index) => (
              <Reveal as="li" key={titulo} delay={index * 0.05}>
                <div className="flex h-full gap-4 rounded-2xl bg-zinc-900/60 p-4 shadow-[0_0_0_1px_rgba(255,255,255,0.08)]">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-violet-500/15 text-violet-200">
                    <Icone className="h-[18px] w-[18px]" aria-hidden="true" />
                  </span>
                  <div>
                    <h3 className="text-[15px] font-semibold text-white">{titulo}</h3>
                    <p className="mt-1 text-sm leading-relaxed text-zinc-400">{texto}</p>
                  </div>
                </div>
              </Reveal>
            ))}
          </ol>

          <Reveal delay={0.1}>
            <figure>
              <div className="relative aspect-video overflow-hidden rounded-2xl bg-zinc-950 shadow-[0_24px_80px_rgba(0,0,0,0.85),0_0_0_1px_rgba(255,255,255,0.1),inset_0_1px_1px_rgba(255,255,255,0.2)]">
                <img
                  src={ANUAL_IMAGEM}
                  alt="Fortify Guard aberto no MetaTrader 5: conta dentro das regras, folga de perda diária, drawdown máximo, consistência e dias mínimos."
                  width={1280}
                  height={720}
                  loading="lazy"
                  decoding="async"
                  className="absolute inset-0 h-full w-full object-cover"
                />
              </div>
              <figcaption className={`${FONT_MONO} mt-2.5 text-center text-[10px] uppercase tracking-[0.22em] text-zinc-500`}>
                Tela real · Fortify Guard no MT5
              </figcaption>
            </figure>
          </Reveal>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Planos
// ---------------------------------------------------------------------------

function ItemPlano({ children }: { children: ReactNode }) {
  return (
    <li className="flex items-start gap-2.5">
      <Check className="mt-0.5 h-4 w-4 shrink-0 text-violet-300" aria-hidden="true" />
      <span>{children}</span>
    </li>
  );
}

function Planos({ links }: { links: Links }) {
  return (
    <section aria-labelledby="anual-planos" className="px-5 py-12">
      <div className="mx-auto max-w-3xl">
        <h2 id="anual-planos" className="text-center text-2xl font-semibold tracking-tight text-white sm:text-3xl">
          Escolha seu plano
        </h2>

        {/* Na mesma ordem do vídeo e da mensagem do grupo: mensal, depois 12 meses. */}
        <div className="mt-8 grid gap-4 sm:grid-cols-2">
          <Reveal className="h-full">
            <div
              role="group"
              aria-labelledby="anual-plano-mensal"
              className="flex h-full flex-col rounded-3xl bg-zinc-900/60 p-6 shadow-[0_0_0_1px_rgba(255,255,255,0.1)]"
            >
              <h3 id="anual-plano-mensal" className={`${FONT_MONO} text-[11px] font-medium uppercase tracking-[0.22em] text-zinc-400`}>
                Mensal
              </h3>
              <p className="mt-3 text-white">
                <span className="text-[40px] font-semibold leading-none tracking-tight">{MENSAL_PRECO.valor}</span>
                <span className="text-[15px] text-zinc-400">/mês</span>
              </p>
              <p className="mt-2 text-sm text-zinc-300">Cancela quando quiser.</p>
              <ul className="mt-5 space-y-2.5 text-sm text-zinc-200">
                {PLANO_INCLUI.map((item) => (
                  <ItemPlano key={item}>{item}</ItemPlano>
                ))}
              </ul>
              <div className="mt-auto pt-6">
                <CheckoutCta plano="mensal" href={links.mensal} local="planos" />
              </div>
            </div>
          </Reveal>

          <Reveal className="h-full" delay={0.06}>
            <div
              role="group"
              aria-labelledby="anual-plano-12-meses"
              className="flex h-full flex-col rounded-3xl bg-gradient-to-br from-violet-950/70 to-indigo-950/60 p-6 shadow-[0_0_0_1px_rgba(165,88,251,0.55),0_24px_60px_-20px_rgba(165,88,251,0.45)]"
            >
              <div className="flex items-center justify-between gap-3">
                <h3 id="anual-plano-12-meses" className={`${FONT_MONO} text-[11px] font-medium uppercase tracking-[0.22em] text-violet-200`}>
                  12 meses
                </h3>
                <span className={`${FONT_MONO} rounded-full bg-violet-400/15 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.16em] text-violet-100`}>
                  Melhor valor
                </span>
              </div>
              <p className="mt-3 text-[40px] font-semibold leading-none tracking-tight text-white">{ANUAL_PRECO.valor}</p>
              <p className="mt-2 text-sm text-zinc-200">No Pix ou no cartão, pagamento único.</p>
              <p className="mt-1 text-[13px] text-zinc-400">
                No mensal, 12 meses saem <span className="font-semibold text-rose-300">{MENSAL_PRECO.dozeMeses}</span>.
              </p>
              <ul className="mt-5 space-y-2.5 text-sm text-zinc-200">
                {PLANO_INCLUI.map((item) => (
                  <ItemPlano key={item}>{item}</ItemPlano>
                ))}
                <ItemPlano>Acesso por 12 meses</ItemPlano>
              </ul>
              <div className="mt-4 flex gap-3 rounded-2xl bg-black/25 p-3.5 shadow-[0_0_0_1px_rgba(165,88,251,0.35)]">
                <Gift className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden="true" />
                <div>
                  <p className="text-[13px] font-semibold text-white">{ANUAL_BONUS.titulo}</p>
                  <p className="mt-0.5 text-[12.5px] leading-relaxed text-zinc-300">{ANUAL_BONUS.texto}</p>
                </div>
              </div>
              <div className="mt-auto pt-6">
                <CheckoutCta plano="anual" href={links.anual} local="planos" />
              </div>
            </div>
          </Reveal>
        </div>

        <p className="mt-4 text-center text-[12.5px] leading-relaxed text-zinc-400">
          Acesso liberado em até 12 h no mesmo e-mail do pagamento. Pagamento processado pela Stripe.
        </p>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// FAQ
// ---------------------------------------------------------------------------

const FAQ = [
  {
    q: 'Qual a diferença entre os planos?',
    a: `O Fortify Guard é o mesmo nos dois. No mensal você paga ${MENSAL_PRECO.valor} por mês e cancela quando quiser. No de 12 meses você paga ${ANUAL_PRECO.valor} uma vez, no Pix ou no cartão, e leva o bônus do agente financeiro de IA. No mensal, 12 meses saem ${MENSAL_PRECO.dozeMeses}.`,
  },
  {
    q: 'Como cancelo o mensal?',
    a: 'Quando quiser: é só responder o recibo do pagamento.',
  },
  {
    q: 'Quando recebo o acesso?',
    a: 'Em até 12 horas, no mesmo e-mail usado no pagamento. Se ainda não tem conta no Fortify, crie com esse e-mail.',
  },
  {
    q: 'Quanto tempo dura o plano de 12 meses?',
    a: '12 meses, contados a partir da liberação do acesso.',
  },
  {
    q: 'A probabilidade garante o resultado?',
    a: 'Não. O índice de probabilidade é calculado com os casos iguais no histórico do ativo. Probabilidade não é garantia de resultado, e operar envolve risco.',
  },
  {
    q: 'Funciona em qual plataforma?',
    a: 'MetaTrader 5 para desktop. O Fortify Guard é instalado no seu MT5 e mostra o painel no próprio gráfico.',
  },
  {
    q: 'Posso usar em mais de uma conta?',
    a: 'Os dois planos são o Plano Beginner, que cobre 1 conta MT5.',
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

function Fechamento({ links }: { links: Links }) {
  return (
    <section aria-labelledby="anual-fim" className="px-5 pb-14 pt-4">
      <div className="mx-auto max-w-md text-center">
        <h2 id="anual-fim" className="text-xl font-semibold tracking-tight text-white sm:text-2xl">
          Fortify Guard no seu MT5
        </h2>
        <p className="mt-2 text-sm text-zinc-400">
          {MENSAL_PRECO.valor} por mês ou 12 meses por {ANUAL_PRECO.valor} no Pix ou no cartão.
        </p>
        <div className="mt-5 space-y-2.5">
          <CheckoutCta plano="anual" href={links.anual} local="fim" />
          <CheckoutCta plano="mensal" href={links.mensal} local="fim" />
        </div>
        <GrupoLink local="fim" className="mt-2" />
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
  // Os utm_* da URL da página seguem para o checkout da Stripe, nos dois planos.
  const links = useMemo<Links>(
    () => ({
      anual: ofertaCheckoutUrl('anual', window.location.search),
      mensal: ofertaCheckoutUrl('mensal', window.location.search),
    }),
    [],
  );

  useEffect(() => {
    const anterior = document.title;
    document.title = 'Fortify Guard · R$ 47/mês ou 12 meses por R$ 197';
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
        <Hero links={links} />
        <ComoFunciona />
        <Planos links={links} />
        <Faq />
        <Fechamento links={links} />
      </main>

      <footer className="border-t border-white/10 px-5 py-8 text-center text-[11px] leading-relaxed text-zinc-500">
        <p className="mx-auto max-w-xl">
          O vídeo é uma simulação ilustrativa. Probabilidade não é garantia de resultado. Operar envolve risco. O
          Fortify não é recomendação de investimento.
        </p>
        <p className="mx-auto mt-2 max-w-xl">
          Mensal: assinatura de {MENSAL_PRECO.valor} por mês, cancela quando quiser. 12 meses: pagamento único de{' '}
          {ANUAL_PRECO.valor}, acesso por 12 meses a partir da liberação. Pagamento processado pela Stripe.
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
