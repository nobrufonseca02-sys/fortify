import type { PropFirmName } from '@/data/propFirmRules';
import logoFtmo from '@/assets/brands/ftmo.svg';
import logoAlphaCapitalGroup from '@/assets/brands/alpha-capital-group.svg';
import logoBrightFunded from '@/assets/brands/brightfunded.png';
import logoFundedNext from '@/assets/brands/fundednext.png';
import logoHantecTrader from '@/assets/brands/hantec-trader.svg';
import logoFxify from '@/assets/brands/fxify.svg';
import logoTopstep from '@/assets/brands/topstep.webp';
import logoTheTradingPit from '@/assets/brands/the-trading-pit.svg';
import logoApexTraderFunding from '@/assets/brands/apex-trader-funding.svg';
import logoE8Markets from '@/assets/brands/e8-markets.svg';
import logoThe5ers from '@/assets/brands/the5ers.png';
import logoAsapFundingProp from '@/assets/brands/asap-funding-prop.svg';
import logoFundingPips from '@/assets/brands/fundingpips.jpg';
import logoNpFuture from '@/assets/brands/np-future.png';
import logoInfinox from '@/assets/brands/infinox.svg';
import logoRoboForex from '@/assets/brands/roboforex.svg';

// Real, first-party firm logos we were able to source (official press kit / brand-assets page
// or the firm's own site header). Firms without an entry here fall back to the generic icon —
// see the task report for why each one is missing (Cloudflare/bot-protected site, no logo asset
// published, etc). Keyed by the exact PropFirmName display string.
export const firmLogos: Partial<Record<PropFirmName, string>> = {
  FTMO: logoFtmo,
  'Alpha Capital Group': logoAlphaCapitalGroup,
  BrightFunded: logoBrightFunded,
  FundedNext: logoFundedNext,
  'Hantec Trader': logoHantecTrader,
  FXIFY: logoFxify,
  Topstep: logoTopstep,
  'The Trading Pit': logoTheTradingPit,
  'Apex Trader Funding': logoApexTraderFunding,
  'E8 Markets': logoE8Markets,
  The5ers: logoThe5ers,
  'ASAP Funding Prop': logoAsapFundingProp,
  // App-icon mark (Apple App Store listing, official FundingPips developer account) — their
  // own site's asset paths are blocked by a Vercel Security Checkpoint bot-challenge even
  // though the HTML document itself loads, see task report.
  FundingPips: logoFundingPips,
  // Favicon — NP Future's site header is text-only (no logo image anywhere on the page), this
  // 300x300 brand mark is the best first-party asset available, see task report.
  'NP Future': logoNpFuture,
  // Corretoras (logotipo oficial dos sites): Infinox em branco (versão para fundo escuro) e
  // RoboForex recolorida de azul para branco, pelo mesmo motivo (azul escuro some no fundo preto).
  Infinox: logoInfinox,
  RoboForex: logoRoboForex,
};

// Mesas que continuam na Biblioteca do app, mas não aparecem em nenhum
// carrossel do site público.
export const HIDDEN_FROM_PUBLIC_CAROUSELS = new Set<string>(['ASAP Funding Prop']);

export function isShownInPublicCarousels(name: string) {
  return !HIDDEN_FROM_PUBLIC_CAROUSELS.has(name);
}
