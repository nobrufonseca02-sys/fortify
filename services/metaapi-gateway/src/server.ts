import Fastify, { type FastifyRequest } from 'fastify';
import dotenv from 'dotenv';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { createClient } from '@supabase/supabase-js';
import cors from '@fastify/cors';
import Anthropic from '@anthropic-ai/sdk';
import {
  CanonicalStoreUnavailableError,
  buildCanonicalEvaluationInsert,
  createSupabaseCanonicalEvaluationStore,
  runCanonicalEvaluation,
  type CanonicalEvaluationOutcome,
} from './canonicalEvaluation';
import {
  BoundedFixedWindowRateLimiter,
  parsePositiveInteger,
  parseTrustedProxyAddresses,
  safeErrorMetadata,
  secureSecretEquals,
  publicErrorMessage,
} from './security';
import {
  classifyFetchError,
  classifyHttpStatus,
  fetchWithTimeout,
  syncFailureState,
  worstFailureKind,
  type UpstreamFailureKind,
} from './upstream';
import { IDLE_TIMEOUT_MS, isDeployableConnection, metaApiEnabled, planIdleUndeploys, type IdleConnection } from './idleDeploy';
import {
  buildEaFeed,
  evaluateForEa,
  isEaRuleKey,
  sanitizeEaDayInfo,
  sanitizeEaDays,
  serializeEaError,
  serializeEaFeed,
  sanitizeEaRuleKeys,
  type EaPreferences,
} from './eaFeed';
import { resolveEaDay } from './eaDayBoundary';
import { resolveCheckoutCoupon } from './checkoutCoupons';
import { decidePromoTrial, isPromoTrialRow, trialSubscriptionFields } from './promoTrial';
import { verifyBindingSnapshot } from './ruleEngine/snapshotIntegrity';
import { parseInitialBalance } from './ruleEngine/ruleEngineTypes';
import {
  accountLimitMessage,
  ambiguousAccountMessage,
  countAccountSlots,
  isWithinPlanCapacity,
  pickByLogin,
  removedAccountMessage,
  REMOVED_STATUS_FILTER,
  type LinkedAccount,
  pickPendingAccount,
  type PendingCandidate,
  type SlotAccount,
} from './eaLinking';
import { positionRows, sanitizeEaPositions, sanitizeEaTrades, snapshotRowsSince, tradeRowsSince } from './eaSync';
import { readFile } from 'node:fs/promises';

const gatewayEnvPath = path.resolve(__dirname, '../.env');
const gatewayEnvResult = dotenv.config({ path: gatewayEnvPath, override: false });

const NODE_ENV = process.env.NODE_ENV || 'development';
const trustedProxyAddresses = parseTrustedProxyAddresses(process.env.TRUSTED_PROXY_ADDRESSES);
const GATEWAY_BODY_LIMIT_BYTES = parsePositiveInteger(process.env.GATEWAY_BODY_LIMIT_BYTES, 262_144, 16_384, 1_048_576);
const STRIPE_WEBHOOK_BODY_LIMIT_BYTES = parsePositiveInteger(
  process.env.STRIPE_WEBHOOK_BODY_LIMIT_BYTES,
  262_144,
  16_384,
  GATEWAY_BODY_LIMIT_BYTES,
);
const RATE_LIMIT_MAX_BUCKETS = parsePositiveInteger(process.env.RATE_LIMIT_MAX_BUCKETS, 10_000, 1_000, 100_000);

const fastify = Fastify({
  bodyLimit: GATEWAY_BODY_LIMIT_BYTES,
  trustProxy: trustedProxyAddresses.length > 0 ? trustedProxyAddresses : false,
  logger: {
    level: process.env.LOG_LEVEL || 'info',
    redact: {
      censor: '[REDACTED]',
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-internal-cron-secret"]',
        'req.headers["x-whatsapp-service-secret"]',
        'req.body.password',
        'req.body.mt5Password',
        'password',
        'mt5Password',
        'provider_account_id',
        'providerAccountId',
        'mt5_login',
        'mt5Login',
      ],
    },
  },
});
const corsAllowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || 'http://localhost:8080,http://localhost:8081,http://localhost:5173')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

fastify.register(cors, {
  origin: corsAllowedOrigins,
  credentials: true,
});

fastify.addHook('onSend', (_request, reply, payload, done) => {
  reply.header('Cache-Control', 'no-store');
  reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  reply.header('Cross-Origin-Opener-Policy', 'same-origin');
  reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  if (NODE_ENV === 'production') {
    reply.header('Strict-Transport-Security', 'max-age=31536000');
  }
  done(null, payload);
});

fastify.addHook('preParsing', (request, _reply, payload, done) => {
  const pathname = request.url.split('?')[0];
  if (pathname !== '/billing/webhook') {
    done(null, payload);
    return;
  }

  const declaredLength = Number(request.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > STRIPE_WEBHOOK_BODY_LIMIT_BYTES) {
    const error = Object.assign(new Error('Stripe webhook payload is too large'), {
      statusCode: 413,
      code: 'FST_ERR_CTP_BODY_TOO_LARGE',
    });
    done(error);
    return;
  }

  const chunks: Buffer[] = [];
  let receivedBytes = 0;
  let completed = false;

  const finish = (error?: Error, parsedPayload?: Readable) => {
    if (completed) return;
    completed = true;
    done(error ?? null, parsedPayload);
  };

  payload.on('data', (chunk) => {
    if (completed) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    receivedBytes += buffer.length;
    if (receivedBytes > STRIPE_WEBHOOK_BODY_LIMIT_BYTES) {
      finish(
        Object.assign(new Error('Stripe webhook payload is too large'), {
          statusCode: 413,
          code: 'FST_ERR_CTP_BODY_TOO_LARGE',
        }),
      );
      return;
    }
    chunks.push(buffer);
  });
  payload.on('end', () => {
    if (completed) return;
    const rawBody = Buffer.concat(chunks);
    (request as any).rawBody = rawBody;
    finish(undefined, Readable.from(rawBody));
  });
  payload.on('error', (error) => finish(error));
});

fastify.setErrorHandler((error, request, reply) => {
  const requestedStatus = Number((error as { statusCode?: unknown }).statusCode);
  const statusCode = Number.isInteger(requestedStatus) && requestedStatus >= 400 && requestedStatus <= 599 ? requestedStatus : 500;
  const logPayload = {
    event: 'gateway_request_rejected',
    requestId: request.id,
    method: request.method,
    route: request.routeOptions?.url || request.url.split('?')[0],
    ...safeErrorMetadata(error),
  };

  if (statusCode >= 500) fastify.log.error(logPayload);
  else fastify.log.warn(logPayload);

  if (statusCode === 413) {
    return reply.status(413).send({
      error: 'O corpo da requisição excede o limite permitido.',
      code: 'request_body_too_large',
    });
  }

  return reply.status(statusCode).send({
    error: statusCode >= 500 ? 'Erro interno no gateway Fortify.' : 'A requisição enviada é inválida.',
    code: statusCode >= 500 ? 'gateway_internal_error' : 'invalid_request',
  });
});

const PORT = Number(process.env.PORT || 3001);
const SUPABASE_URL = process.env.SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const METAAPI_TOKEN = process.env.METAAPI_TOKEN!;
const METAAPI_REGION = process.env.METAAPI_REGION || 'new-york';
const METAAPI_PROVISIONING_MAX_ATTEMPTS = Number(process.env.METAAPI_PROVISIONING_MAX_ATTEMPTS || 4);
const METAAPI_PROVISIONING_MAX_WAIT_MS = Number(process.env.METAAPI_PROVISIONING_MAX_WAIT_MS || 30000);
const FORTIFY_ALLOW_BETA_FALLBACK_REQUESTED = process.env.FORTIFY_ALLOW_BETA_FALLBACK === 'true';
const FORTIFY_ENABLE_PRODUCTION_BETA_FALLBACK = process.env.FORTIFY_ENABLE_PRODUCTION_BETA_FALLBACK === 'true';
const FORTIFY_ALLOW_BETA_FALLBACK =
  FORTIFY_ALLOW_BETA_FALLBACK_REQUESTED && (NODE_ENV !== 'production' || FORTIFY_ENABLE_PRODUCTION_BETA_FALLBACK);
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_SUCCESS_URL = process.env.STRIPE_SUCCESS_URL || 'http://localhost:8081/dashboard?checkout=success&session_id={CHECKOUT_SESSION_ID}';
const STRIPE_CANCEL_URL = process.env.STRIPE_CANCEL_URL || 'http://localhost:8081/pricing?checkout=cancel';
const STRIPE_CUSTOMER_PORTAL_RETURN_URL = process.env.STRIPE_CUSTOMER_PORTAL_RETURN_URL || 'http://localhost:8081/settings';
const STRIPE_API_BASE_URL = 'https://api.stripe.com/v1';
const BILLING_GRACE_HOURS = Math.max(0, Number(process.env.BILLING_GRACE_HOURS || 0));
const INTERNAL_CRON_SECRET = process.env.INTERNAL_CRON_SECRET || '';
const WHATSAPP_SERVICE_SECRET = process.env.WHATSAPP_SERVICE_SECRET || '';
const PUBLIC_APP_URL = process.env.PUBLIC_APP_URL || 'http://localhost:8081';
const META_PIXEL_ID = process.env.META_PIXEL_ID || '';
const META_CAPI_ACCESS_TOKEN = process.env.META_CAPI_ACCESS_TOKEN || '';
const GA4_MEASUREMENT_ID = process.env.GA4_MEASUREMENT_ID || '';
const GA4_API_SECRET = process.env.GA4_API_SECRET || '';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const COACH_DAILY_MESSAGE_LIMIT = Math.max(1, Number(process.env.COACH_DAILY_MESSAGE_LIMIT || 40));
const OWNER_ADMIN_EMAIL = 'nobrufonseca01@hotmail.com';
const EXTRA_ACCOUNT_ADDON_SLUG = 'extra_account_monthly';

if (!SUPABASE_URL) {
  throw new Error('Missing required environment variable: SUPABASE_URL');
}
if (!SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error('Missing required environment variable: SUPABASE_SERVICE_ROLE_KEY');
}
if (!METAAPI_TOKEN) {
  throw new Error('Missing required environment variable: METAAPI_TOKEN');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const canonicalEvaluationStore = createSupabaseCanonicalEvaluationStore(supabase);
const anthropic = ANTHROPIC_API_KEY ? new Anthropic({ apiKey: ANTHROPIC_API_KEY }) : null;

const provisioningBaseUrl = 'https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai';
const clientBaseUrl = `https://mt-client-api-v1.${METAAPI_REGION}.agiliumtrade.ai`;

fastify.log.info({
  event: 'metaapi_gateway_env_loaded',
  envPath: gatewayEnvPath,
  envExists: existsSync(gatewayEnvPath),
  envLoaded: !gatewayEnvResult.error,
  envError: gatewayEnvResult.error?.message,
  metaapiTokenPresent: !!METAAPI_TOKEN,
  metaapiRegion: METAAPI_REGION,
  betaFallbackEnabled: FORTIFY_ALLOW_BETA_FALLBACK,
  betaFallbackRequested: FORTIFY_ALLOW_BETA_FALLBACK_REQUESTED,
  productionBetaFallbackOverride: FORTIFY_ENABLE_PRODUCTION_BETA_FALLBACK,
  stripeConfigured: !!STRIPE_SECRET_KEY,
  stripeWebhookConfigured: !!STRIPE_WEBHOOK_SECRET,
  supabaseUrlHost: hostOnly(SUPABASE_URL),
  trustedProxyCount: trustedProxyAddresses.length,
  bodyLimitBytes: GATEWAY_BODY_LIMIT_BYTES,
  webhookBodyLimitBytes: STRIPE_WEBHOOK_BODY_LIMIT_BYTES,
  port: PORT,
});

if (FORTIFY_ALLOW_BETA_FALLBACK_REQUESTED && !FORTIFY_ALLOW_BETA_FALLBACK) {
  fastify.log.warn({
    event: 'beta_fallback_requested_but_blocked',
    nodeEnv: NODE_ENV,
    productionOverrideEnabled: FORTIFY_ENABLE_PRODUCTION_BETA_FALLBACK,
  });
}

if (FORTIFY_ALLOW_BETA_FALLBACK && !['development', 'test', 'local'].includes(NODE_ENV)) {
  fastify.log.warn({
    event: 'beta_fallback_enabled_outside_local_dev',
    nodeEnv: NODE_ENV,
    productionOverrideEnabled: FORTIFY_ENABLE_PRODUCTION_BETA_FALLBACK,
  });
}

type JsonRecord = Record<string, any>;

type MetaApiProvisioningAccount = JsonRecord & {
  id?: string;
  _id?: string;
  login?: string | number;
  server?: string;
  region?: string;
  state?: string;
  connectionStatus?: string;
};

type ProvisioningFailure = {
  code:
    | 'invalid_metaapi_token'
    | 'metaapi_permission_denied'
    | 'wrong_mt5_server'
    | 'wrong_mt5_credentials'
    | 'metaapi_provisioning_pending'
    | 'metaapi_provisioning_failed';
  error: string;
  httpStatus: number;
};

type RuleEvaluationStatus = 'APPROVING' | 'WARNING' | 'VIOLATED' | 'NOT_MET';
type ComputationWindow = 'daily' | 'total' | 'phase' | 'payoutWindow';

type RuleEvaluationResult = {
  status: RuleEvaluationStatus;
  current_value: number | null;
  limit_value: number | null;
  remaining_value?: number | null;
  progress_pct: number | null;
  message: string;
  explanation?: string;
  recommended_action?: string;
  severity?: string;
  next_best_action?: string;
  data_status?: 'ok' | 'insufficient_data' | 'pending';
  computation_window: ComputationWindow;
  reference_date: string | null;
};

type RuleDefinition = {
  id: string;
  key: string;
  name: string;
  category: string | null;
};

type RuleInstance = {
  id: string;
  rule_set_version_id: string;
  mode: 'percent' | 'value';
  base_calculation: string | null;
  includes_floating: boolean;
  daily_reset: boolean;
  limit_value: number;
  severity: string;
  enabled: boolean;
  params: JsonRecord | null;
  rule_definitions: RuleDefinition | null;
};

type TradingAccount = {
  id: string;
  user_id: string;
  rule_set_id: string | null;
  start_balance: number;
  current_balance: number;
  current_equity: number;
  highest_equity: number;
  daily_loss_limit: number | null;
  total_loss_limit: number | null;
  profit_target: number | null;
  status: string;
};

type AuthenticatedUser = {
  id: string;
  email?: string;
};

type AccountLimitCheck = {
  allowed: boolean;
  status: 'active_subscription' | 'fallback_beta' | 'plan_required' | 'limit_exceeded';
  planName: string | null;
  accountLimit: number;
  activeAccountCount: number;
  remainingAccounts: number;
  error?: string;
  code?: string;
  httpStatus?: number;
};

type UserEntitlement = {
  hasActivePaidPlan: boolean;
  planSlug: string | null;
  accountLimit: number;
  paidUntil: string | null;
  subscriptionStatus: string | null;
  canUseMetaApi: boolean;
  reason: string;
};

type BillingPlan = {
  id: string;
  plan_name: string;
  name?: string | null;
  slug?: string | null;
  status?: string | null;
  active?: boolean | null;
  stripe_product_id?: string | null;
  stripe_price_id?: string | null;
  account_limit: number;
  support_tier?: string | null;
  billing_interval?: string | null;
  price_amount?: number | null;
  price_cents?: number | null;
  currency?: string | null;
  plan_features?: unknown;
  display_order?: number | null;
  highlighted?: boolean | null;
  recommended_badge?: string | null;
  plan_type?: string | null;
};

type AdminAuthResult = AuthenticatedUser & { isOwnerEmail: boolean };

type DetectionResult = {
  detected_broker: string | null;
  detected_server: string | null;
  detected_platform: string;
  detected_prop_firm: string | null;
  detection_confidence: 'high' | 'medium' | 'low';
  detection_notes: string;
};

type CanonicalSnapshot = {
  date: string;
  balance: number;
  equity: number;
  daily_pnl: number;
  floating_pnl: number;
  drawdown: number;
  max_balance: number;
};

type CanonicalTrade = {
  ticket: number;
  symbol: string;
  side: 'buy' | 'sell';
  volume: number;
  open_time: string;
  close_time: string | null;
  open_price: number;
  close_price: number | null;
  profit: number;
  commission: number;
  swap: number;
  created_at: string;
};

type CanonicalPosition = {
  ticket: number;
  symbol: string;
  volume: number;
  open_price: number;
  current_price: number;
  floating_pnl: number;
  stop_loss: number | null;
  take_profit: number | null;
  updated_at: string;
};

function todayDate() {
  return new Date().toISOString().split('T')[0];
}

function toDateKey(value: unknown): string {
  const dt = value ? new Date(String(value)) : new Date();
  if (Number.isNaN(dt.getTime())) return todayDate();
  return dt.toISOString().split('T')[0];
}

function toIso(value: unknown): string {
  const dt = value ? new Date(String(value)) : new Date();
  if (Number.isNaN(dt.getTime())) return new Date().toISOString();
  return dt.toISOString();
}

function toNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toSafeTicket(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

function sideFromType(type: unknown): 'buy' | 'sell' | 'unknown' {
  const t = String(type ?? '').toUpperCase();
  if (t.includes('BUY')) return 'buy';
  if (t.includes('SELL')) return 'sell';
  return 'unknown';
}

function clampSyncError(message: string): string {
  return message.length > 500 ? message.slice(0, 500) : message;
}

function clampProgress(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value));
}

function maskForLog(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value);
  if (text.length <= 4) return '*'.repeat(text.length);
  return `${text.slice(0, 2)}***${text.slice(-2)}`;
}

function getBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^bearer\s+(.+)$/i.exec(value.trim());
  return match?.[1]?.trim() || null;
}

async function verifyRequestUser(request: FastifyRequest, requestedUserId: string): Promise<AuthenticatedUser | { error: JsonRecord; status: number }> {
  if (!isUuid(requestedUserId)) {
    return {
      status: 400,
      error: {
        error: 'A valid userId is required',
        code: 'invalid_user_id',
      },
    };
  }

  const token = getBearerToken(request);
  if (!token) {
    return {
      status: 401,
      error: {
        error: 'Missing user session token',
        code: 'missing_user_session',
      },
    };
  }

  const { data, error } = await supabase.auth.getUser(token);
  const authUser = data?.user;

  if (error || !authUser) {
    fastify.log.warn({
      event: 'fortify_user_token_invalid',
      requestedUserId: maskForLog(requestedUserId),
      error: error?.message,
    });
    return {
      status: 401,
      error: {
        error: 'Invalid or expired user session',
        code: 'invalid_user_session',
      },
    };
  }

  if (authUser.id !== requestedUserId) {
    fastify.log.warn({
      event: 'fortify_user_token_mismatch',
      tokenUserId: maskForLog(authUser.id),
      requestedUserId: maskForLog(requestedUserId),
    });
    return {
      status: 403,
      error: {
        error: 'User session does not match requested userId',
        code: 'user_mismatch',
      },
    };
  }

  return {
    id: authUser.id,
    email: authUser.email,
  };
}

async function verifyBearerUser(request: FastifyRequest): Promise<AuthenticatedUser | { error: JsonRecord; status: number }> {
  const token = getBearerToken(request);
  if (!token) {
    return {
      status: 401,
      error: {
        error: 'Missing user session token',
        code: 'missing_user_session',
      },
    };
  }

  const { data, error } = await supabase.auth.getUser(token);
  const authUser = data?.user;
  if (error || !authUser) {
    fastify.log.warn({
      event: 'fortify_billing_user_token_invalid',
      error: error?.message,
    });
    return {
      status: 401,
      error: {
        error: 'Invalid or expired user session',
        code: 'invalid_user_session',
      },
    };
  }

  return {
    id: authUser.id,
    email: authUser.email,
  };
}

async function ensureOwnerAdminRole(user: AuthenticatedUser) {
  const isOwnerEmail = String(user.email || '').toLowerCase() === OWNER_ADMIN_EMAIL;
  if (!isOwnerEmail) return false;

  const { error } = await (supabase
    .from('user_roles' as any)
    .upsert({ user_id: user.id, role: 'admin' }, { onConflict: 'user_id,role' }) as any);

  if (error) {
    fastify.log.error({
      event: 'admin_owner_bootstrap_failed',
      userId: maskForLog(user.id),
      error: error.message,
    });
    return false;
  }

  return true;
}

async function verifyAdminRequest(request: FastifyRequest): Promise<AdminAuthResult | { error: JsonRecord; status: number }> {
  const authResult = await verifyBearerUser(request);
  if (isAuthError(authResult)) return authResult;

  const isOwnerEmail = await ensureOwnerAdminRole(authResult);
  const { data: role, error } = await (supabase
    .from('user_roles' as any)
    .select('role')
    .eq('user_id', authResult.id)
    .eq('role', 'admin')
    .maybeSingle() as any);

  if (error) {
    fastify.log.error({
      event: 'admin_role_lookup_failed',
      userId: maskForLog(authResult.id),
      error: error.message,
    });
    return {
      status: 500,
      error: {
        error: 'Failed to verify admin role',
        code: 'admin_role_lookup_failed',
      },
    };
  }

  if (!role) {
    fastify.log.warn({
      event: 'admin_access_denied',
      userId: maskForLog(authResult.id),
      email: authResult.email ? maskForLog(authResult.email) : null,
    });
    return {
      status: 403,
      error: {
        error: 'Admin access required',
        code: 'admin_forbidden',
      },
    };
  }

  return {
    ...authResult,
    isOwnerEmail,
  };
}

async function verifyRequestUserOrAdmin(request: FastifyRequest, requestedUserId: string): Promise<AuthenticatedUser | { error: JsonRecord; status: number }> {
  if (!isUuid(requestedUserId)) {
    return {
      status: 400,
      error: {
        error: 'A valid userId is required',
        code: 'invalid_user_id',
      },
    };
  }

  const authResult = await verifyBearerUser(request);
  if (isAuthError(authResult)) return authResult;
  if (authResult.id === requestedUserId) return authResult;

  const adminResult = await verifyAdminRequest(request);
  if (!isAuthError(adminResult)) {
    fastify.log.info({
      event: 'admin_cross_user_sync_authorized',
      adminUserId: maskForLog(adminResult.id),
      targetUserId: maskForLog(requestedUserId),
    });
    return authResult;
  }

  return {
    status: 403,
    error: {
      error: 'User session does not match requested userId',
      code: 'user_mismatch',
    },
  };
}

function isAuthError(result: AuthenticatedUser | { error: JsonRecord; status: number }): result is { error: JsonRecord; status: number } {
  return 'error' in result;
}

function stripeConfigError() {
  return {
    error: 'A cobrança Stripe ainda não está configurada neste gateway.',
    code: 'stripe_config_missing',
    details: 'Configure STRIPE_SECRET_KEY em services/metaapi-gateway/.env para criar sessões reais.',
  };
}

function coachConfigError() {
  return {
    error: 'O coach de risco com IA ainda não está configurado neste gateway.',
    code: 'coach_not_configured',
    details: 'Configure ANTHROPIC_API_KEY em services/metaapi-gateway/.env para habilitar o coach.',
  };
}

function stripeWebhookConfigError() {
  return {
    error: 'O segredo do webhook Stripe ainda não está configurado neste gateway.',
    code: 'stripe_webhook_config_missing',
    details: 'Configure STRIPE_WEBHOOK_SECRET antes de aceitar eventos Stripe.',
  };
}

function normalizeBillingPlan(plan: JsonRecord): BillingPlan {
  return {
    id: String(plan.id),
    plan_name: String(plan.plan_name ?? plan.name ?? plan.id),
    name: plan.name ?? null,
    slug: plan.slug ?? plan.id,
    status: plan.status ?? 'active',
    active: plan.active ?? true,
    stripe_product_id: plan.stripe_product_id ?? null,
    stripe_price_id: plan.stripe_price_id ?? null,
    account_limit: Number(plan.account_limit ?? 0),
    support_tier: plan.support_tier ?? null,
    billing_interval: plan.billing_interval ?? null,
    price_amount: plan.price_amount ?? plan.price_cents ?? null,
    price_cents: plan.price_cents ?? plan.price_amount ?? null,
    currency: plan.currency ?? null,
    plan_features: plan.plan_features ?? [],
    display_order: plan.display_order ?? null,
    highlighted: plan.highlighted ?? null,
    recommended_badge: plan.recommended_badge ?? null,
    plan_type: plan.plan_type ?? null,
  };
}

function isAddonPlan(plan: BillingPlan | JsonRecord | null | undefined) {
  if (!plan) return false;
  const id = String(plan.id || '').toLowerCase();
  const slug = String(plan.slug || '').toLowerCase();
  const planType = String(plan.plan_type || '').toLowerCase();
  return planType === 'add_on' || id === EXTRA_ACCOUNT_ADDON_SLUG || slug === EXTRA_ACCOUNT_ADDON_SLUG;
}

function isAddonSubscription(subscription: JsonRecord) {
  return (
    String(subscription.metadata?.addon_slug || '').toLowerCase() === EXTRA_ACCOUNT_ADDON_SLUG ||
    String(subscription.metadata?.addon_type || '').toLowerCase() === 'extra_account'
  );
}

function isSafePlanSelector(value: string) {
  return /^[A-Za-z0-9_-]+$/.test(value);
}

async function findBillingPlanBySelector(selector: string): Promise<BillingPlan | null> {
  const clean = selector.trim();
  if (!clean || !isSafePlanSelector(clean)) return null;

  const query = (supabase
    .from('plans' as any)
    .select('*')
    .eq('status', 'active')
    .eq('active', true) as any);

  const { data, error } = clean.startsWith('price_')
    ? await query.eq('stripe_price_id', clean).maybeSingle()
    : await query.or(`id.eq.${clean},slug.eq.${clean}`).maybeSingle();

  if (error) throw error;
  return data ? normalizeBillingPlan(data) : null;
}

type PlanValidationResult =
  | { ok: true; plan: BillingPlan }
  | { ok: false; status: number; error: Record<string, unknown> };

async function validateBillingPlanForCheckout(selector: string): Promise<PlanValidationResult> {
  const plan = await findBillingPlanBySelector(selector);
  if (!plan) {
    return {
      ok: false,
      status: 400,
      error: { error: 'Plano Fortify não encontrado ou inativo.', code: 'invalid_billing_plan' },
    };
  }

  if (plan.id === 'beta_free') {
    return {
      ok: false,
      status: 400,
      error: { error: 'O plano beta não usa checkout Stripe.', code: 'beta_plan_not_checkoutable' },
    };
  }

  if (isAddonPlan(plan)) {
    return {
      ok: false,
      status: 400,
      error: {
        error: 'Use o checkout de conta extra para adicionar capacidade a uma assinatura ativa.',
        code: 'addon_checkout_required',
      },
    };
  }

  if (!plan.stripe_price_id || !isStripePriceId(plan.stripe_price_id)) {
    return {
      ok: false,
      status: 400,
      error: {
        error: 'Este plano ainda não possui um Price ID válido da Stripe.',
        code: 'stripe_price_missing',
        details: isStripeProductId(plan.stripe_price_id)
          ? 'O plano está usando Product ID. Resolva e salve o Price ID recorrente correto.'
          : 'Salve um ID iniciado por price_ no cadastro do plano.',
      },
    };
  }

  return { ok: true, plan };
}

async function findAdminPlanBySelector(selector: string): Promise<BillingPlan | null> {
  const clean = selector.trim();
  if (!clean || !isSafePlanSelector(clean)) return null;

  const query = supabase.from('plans' as any).select('*') as any;
  const { data, error } = clean.startsWith('price_')
    ? await query.eq('stripe_price_id', clean).maybeSingle()
    : await query.or(`id.eq.${clean},slug.eq.${clean}`).maybeSingle();

  if (error) throw error;
  return data ? normalizeBillingPlan(data) : null;
}

async function findBillingPlanByStripePriceId(priceId: string): Promise<BillingPlan | null> {
  if (!priceId) return null;
  const { data, error } = await (supabase
    .from('plans' as any)
    .select('*')
    .eq('stripe_price_id', priceId)
    .eq('status', 'active')
    .eq('active', true)
    .maybeSingle() as any);

  if (error) throw error;
  return data ? normalizeBillingPlan(data) : null;
}

function appendStripeParam(params: URLSearchParams, key: string, value: unknown) {
  if (value === null || value === undefined || value === '') return;
  params.append(key, String(value));
}

function isStripePriceId(value: unknown): value is string {
  return typeof value === 'string' && /^price_[A-Za-z0-9]+$/.test(value);
}

function isStripeProductId(value: unknown): value is string {
  return typeof value === 'string' && /^prod_[A-Za-z0-9]+$/.test(value);
}

function isStripeCheckoutSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^cs_(test|live)_[A-Za-z0-9]+$/.test(value);
}

function checkoutSuccessUrl() {
  if (STRIPE_SUCCESS_URL.includes('{CHECKOUT_SESSION_ID}')) return STRIPE_SUCCESS_URL;
  const separator = STRIPE_SUCCESS_URL.includes('?') ? '&' : '?';
  return `${STRIPE_SUCCESS_URL}${separator}session_id={CHECKOUT_SESSION_ID}`;
}

const rateLimiter = new BoundedFixedWindowRateLimiter(RATE_LIMIT_MAX_BUCKETS);

function getRequestIp(request: FastifyRequest) {
  // Fastify only derives this value from forwarding headers when the direct
  // proxy was explicitly allowlisted through TRUSTED_PROXY_ADDRESSES.
  return request.ip || 'local';
}

function checkRateLimit(request: FastifyRequest, scope: string, maxRequests: number, windowMs: number) {
  const key = `${scope}:${getRequestIp(request)}`;
  return rateLimiter.check(key, maxRequests, windowMs);
}

function rateLimitError(retryAfterSeconds: number) {
  return {
    error: 'Muitas tentativas em pouco tempo. Aguarde alguns instantes e tente novamente.',
    code: 'rate_limited',
    retryAfterSeconds,
  };
}

function getPlanPriceIdFromSession(session: JsonRecord, subscription?: JsonRecord | null) {
  return (
    session.line_items?.data?.[0]?.price?.id ||
    session.display_items?.[0]?.price?.id ||
    getStripePriceId(subscription || {}) ||
    null
  );
}

async function stripeRequest(pathname: string, params: Record<string, unknown>) {
  const form = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => appendStripeParam(form, key, value));

  const res = await fetchWithTimeout(`${STRIPE_API_BASE_URL}${pathname}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form,
  });

  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const error = new Error(body?.error?.message || `Stripe request failed with ${res.status}`) as Error & { status?: number; body?: JsonRecord };
    error.status = res.status;
    error.body = body;
    throw error;
  }

  return body;
}

async function stripeGet(pathname: string) {
  const res = await fetchWithTimeout(`${STRIPE_API_BASE_URL}${pathname}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
    },
  });

  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const error = new Error(body?.error?.message || `Stripe request failed with ${res.status}`) as Error & { status?: number; body?: JsonRecord };
    error.status = res.status;
    error.body = body;
    throw error;
  }

  return body;
}

function getStripeEventSignature(signatureHeader: string | undefined): { timestamp: string; signature: string } | null {
  if (!signatureHeader) return null;
  const parts = signatureHeader.split(',').reduce<Record<string, string>>((acc, part) => {
    const [key, value] = part.split('=');
    if (key && value) acc[key.trim()] = value.trim();
    return acc;
  }, {});
  if (!parts.t || !parts.v1) return null;
  return { timestamp: parts.t, signature: parts.v1 };
}

function verifyStripeWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
  const parsed = getStripeEventSignature(signatureHeader);
  if (!parsed || !STRIPE_WEBHOOK_SECRET) return false;

  const timestamp = Number(parsed.timestamp);
  if (!Number.isFinite(timestamp)) return false;
  const ageSeconds = Math.abs(Date.now() / 1000 - timestamp);
  if (ageSeconds > 5 * 60) return false;

  const signedPayload = `${parsed.timestamp}.${rawBody.toString('utf8')}`;
  const expected = createHmac('sha256', STRIPE_WEBHOOK_SECRET).update(signedPayload).digest('hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  const receivedBuffer = Buffer.from(parsed.signature, 'hex');
  return expectedBuffer.length === receivedBuffer.length && timingSafeEqual(expectedBuffer, receivedBuffer);
}

function stripeEpochToIso(value: unknown): string | null {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(seconds * 1000).toISOString();
}

function getStripePeriodStart(source: JsonRecord): string | null {
  return (
    stripeEpochToIso(source.current_period_start) ||
    stripeEpochToIso(source.items?.data?.[0]?.current_period_start) ||
    stripeEpochToIso(source.lines?.data?.[0]?.period?.start) ||
    null
  );
}

function getStripePeriodEnd(source: JsonRecord): string | null {
  return (
    stripeEpochToIso(source.current_period_end) ||
    stripeEpochToIso(source.items?.data?.[0]?.current_period_end) ||
    stripeEpochToIso(source.lines?.data?.[0]?.period?.end) ||
    null
  );
}

function isValidPaidStatus(status: unknown) {
  return ['active', 'trialing'].includes(String(status || '').toLowerCase());
}

function isInvalidPaidStatus(status: unknown) {
  return ['past_due', 'unpaid', 'canceled', 'cancelled', 'incomplete', 'incomplete_expired', 'payment_failed'].includes(
    String(status || '').toLowerCase(),
  );
}

function isFutureIso(value: unknown) {
  const parsed = value ? Date.parse(String(value)) : Number.NaN;
  return Number.isFinite(parsed) && parsed > Date.now();
}

function shouldSuspendForPaymentFailure(paidUntil: unknown) {
  if (BILLING_GRACE_HOURS <= 0) return true;
  const parsed = paidUntil ? Date.parse(String(paidUntil)) : Number.NaN;
  if (!Number.isFinite(parsed)) return true;
  return parsed + BILLING_GRACE_HOURS * 60 * 60 * 1000 <= Date.now();
}

function metaApiBlockedError(entitlement?: UserEntitlement) {
  if (entitlement?.hasActivePaidPlan && !entitlement.canUseMetaApi) {
    // Plano em dia, mas sem MetaApi: é o teste grátis, que funciona só pelo EA.
    return {
      error: 'No teste grátis o Fortify Guard funciona pelo EA no MT5. Conectar conta pelo servidor fica para os planos pagos.',
      code: 'trial_ea_only',
      reason: 'promo_trial_ea_only',
      subscriptionStatus: entitlement.subscriptionStatus || null,
      paidUntil: entitlement.paidUntil || null,
    };
  }
  return {
    error: 'Seu plano não está ativo. Regularize sua assinatura para sincronizar contas MT5.',
    code: 'plan_required',
    reason: entitlement?.reason || 'subscription_inactive',
    subscriptionStatus: entitlement?.subscriptionStatus || null,
    paidUntil: entitlement?.paidUntil || null,
  };
}

function getStripePriceId(subscription: JsonRecord): string | null {
  return (
    subscription.items?.data?.[0]?.price?.id ||
    subscription.plan?.id ||
    null
  );
}

function getStripeSubscriptionItemId(subscription: JsonRecord): string | null {
  return getStripeId(subscription.items?.data?.[0]?.id);
}

function getStripeSubscriptionQuantity(subscription: JsonRecord): number {
  const quantity = Number(subscription.items?.data?.[0]?.quantity ?? 1);
  return Number.isFinite(quantity) && quantity > 0 ? Math.floor(quantity) : 1;
}

function getStripeId(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value && 'id' in value) return String((value as JsonRecord).id);
  return null;
}

function isMissingRelationError(error: JsonRecord | null | undefined) {
  if (!error) return false;
  const message = String(error.message || error.details || '').toLowerCase();
  return error.code === '42P01' || error.code === 'PGRST205' || message.includes('subscription_addons');
}

async function getActiveAddonQuantityForUser(userId: string) {
  const { data, error } = await (supabase
    .from('subscription_addons' as any)
    .select('quantity,status')
    .eq('user_id', userId)
    .in('status', ['active', 'trialing']) as any);

  if (error) {
    if (isMissingRelationError(error)) {
      fastify.log.warn({
        event: 'subscription_addons_table_missing',
        userId: maskForLog(userId),
      });
      return 0;
    }
    throw error;
  }

  return (data || []).reduce((sum: number, item: JsonRecord) => {
    const quantity = Number(item.quantity ?? 0);
    return sum + (Number.isFinite(quantity) && quantity > 0 ? Math.floor(quantity) : 0);
  }, 0);
}

async function findBaseSubscriptionForAddon(userId: string) {
  const { data, error } = await (supabase
    .from('user_subscriptions' as any)
    .select('id,stripe_customer_id,status,current_period_end,paid_until')
    .eq('user_id', userId)
    .in('status', ['active', 'trialing'])
    .order('current_period_end', { ascending: false })
    .limit(1)
    .maybeSingle() as any);

  if (error) throw error;
  if (!data) return null;

  const periodEnd = data.paid_until || data.current_period_end ? Date.parse(data.paid_until || data.current_period_end) : Number.NaN;
  if (Number.isFinite(periodEnd) && periodEnd <= Date.now()) return null;
  return data as JsonRecord;
}

async function upsertAddonFromStripe(subscription: JsonRecord, fallbackUserId?: string | null, fallbackPlan?: BillingPlan | null) {
  const stripeSubscriptionId = getStripeId(subscription.id);
  const stripeCustomerId = getStripeId(subscription.customer);
  const priceId = getStripePriceId(subscription);
  const userId = String(subscription.metadata?.user_id || fallbackUserId || '').trim();

  if (!stripeSubscriptionId || !stripeCustomerId || !priceId || !isUuid(userId)) {
    fastify.log.warn({
      event: 'stripe_addon_sync_skipped_missing_metadata',
      subscriptionId: maskForLog(stripeSubscriptionId),
      customerId: maskForLog(stripeCustomerId),
      priceId: maskForLog(priceId),
      userId: maskForLog(userId),
    });
    return { updated: false, reason: 'missing_metadata', addon: true };
  }

  const plan = fallbackPlan || await findBillingPlanByStripePriceId(priceId);
  if (!plan || !isAddonPlan(plan)) {
    fastify.log.warn({
      event: 'stripe_addon_sync_skipped_plan_not_found',
      subscriptionId: maskForLog(stripeSubscriptionId),
      priceId: maskForLog(priceId),
      userId: maskForLog(userId),
    });
    return { updated: false, reason: 'addon_plan_not_found', addon: true };
  }

  const baseSubscription = await findBaseSubscriptionForAddon(userId);
  if (!baseSubscription) {
    fastify.log.warn({
      event: 'stripe_addon_sync_skipped_base_subscription_missing',
      subscriptionId: maskForLog(stripeSubscriptionId),
      userId: maskForLog(userId),
    });
    return { updated: false, reason: 'base_subscription_missing', addon: true };
  }

  const { error } = await (supabase
    .from('subscription_addons' as any)
    .upsert({
      user_id: userId,
      subscription_id: baseSubscription.id,
      addon_slug: plan.slug || plan.id,
      stripe_price_id: priceId,
      stripe_subscription_id: stripeSubscriptionId,
      stripe_subscription_item_id: getStripeSubscriptionItemId(subscription),
      quantity: getStripeSubscriptionQuantity(subscription),
      status: String(subscription.status || 'incomplete'),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'stripe_subscription_id' }) as any);

  if (error) throw error;

  fastify.log.info({
    event: 'stripe_addon_synced',
    userId: maskForLog(userId),
    addonSlug: plan.slug || plan.id,
    status: subscription.status,
    subscriptionId: maskForLog(stripeSubscriptionId),
  });

  return { updated: true, addon: true, addonSlug: plan.slug || plan.id };
}

async function upsertSubscriptionFromStripe(subscription: JsonRecord, fallbackUserId?: string | null) {
  const stripeSubscriptionId = getStripeId(subscription.id);
  const stripeCustomerId = getStripeId(subscription.customer);
  const priceId = getStripePriceId(subscription);
  const userId = String(subscription.metadata?.user_id || fallbackUserId || '').trim();

  if (!stripeSubscriptionId || !stripeCustomerId || !priceId || !isUuid(userId)) {
    fastify.log.warn({
      event: 'stripe_subscription_sync_skipped_missing_metadata',
      subscriptionId: maskForLog(stripeSubscriptionId),
      customerId: maskForLog(stripeCustomerId),
      priceId: maskForLog(priceId),
      userId: maskForLog(userId),
    });
    return { updated: false, reason: 'missing_metadata' };
  }

  const plan = await findBillingPlanByStripePriceId(priceId);
  if (!plan) {
    fastify.log.warn({
      event: 'stripe_subscription_sync_skipped_plan_not_found',
      subscriptionId: maskForLog(stripeSubscriptionId),
      priceId: maskForLog(priceId),
      userId: maskForLog(userId),
    });
    return { updated: false, reason: 'plan_not_found' };
  }

  if (isAddonPlan(plan) || isAddonSubscription(subscription)) {
    return upsertAddonFromStripe(subscription, fallbackUserId, plan);
  }

  const subscriptionStatus = String(subscription.status || 'incomplete').toLowerCase();
  const currentPeriodStart = getStripePeriodStart(subscription);
  const currentPeriodEnd = getStripePeriodEnd(subscription);
  const paidUntil = currentPeriodEnd;
  const validPaidSubscription = isValidPaidStatus(subscriptionStatus) && isFutureIso(paidUntil);
  const now = new Date().toISOString();

  const { error } = await (supabase
    .from('user_subscriptions' as any)
    .upsert({
      user_id: userId,
      plan_id: plan.id,
      plan_name: plan.plan_name,
      status: subscriptionStatus,
      stripe_subscription_status: subscriptionStatus,
      account_limit: plan.account_limit,
      current_period_start: currentPeriodStart,
      current_period_end: currentPeriodEnd,
      paid_until: paidUntil,
      activated_at: validPaidSubscription ? now : undefined,
      cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
      pending_plan_id: null,
      stripe_customer_id: stripeCustomerId,
      stripe_subscription_id: stripeSubscriptionId,
      suspended_at: validPaidSubscription ? null : undefined,
      suspension_reason: validPaidSubscription ? null : undefined,
      metaapi_suspended_at: validPaidSubscription ? null : undefined,
      metaapi_suspension_reason: validPaidSubscription ? null : undefined,
      updated_at: now,
    }, { onConflict: 'user_id' }) as any);

  if (error) throw error;

  if (validPaidSubscription) {
    await reactivateUserMetaApiAccess(userId);
  } else if (isInvalidPaidStatus(subscriptionStatus) || !isFutureIso(paidUntil)) {
    await suspendUserMetaApiAccounts(userId, `stripe_subscription_${subscriptionStatus || 'invalid'}`);
  }

  fastify.log.info({
    event: 'stripe_subscription_synced',
    userId: maskForLog(userId),
    planId: plan.id,
    status: subscriptionStatus,
    subscriptionId: maskForLog(stripeSubscriptionId),
  });

  return { updated: true, planId: plan.id };
}

async function syncSubscriptionById(subscriptionId: string, fallbackUserId?: string | null) {
  const subscription = await stripeGet(`/subscriptions/${encodeURIComponent(subscriptionId)}`);
  return upsertSubscriptionFromStripe(subscription, fallbackUserId);
}

// Manually-granted subscriptions (no stripe_subscription_id) can schedule a downgrade for
// when their current paid_until date is reached — the local equivalent of Stripe's
// cancel_at_period_end, since there's no Stripe subscription to schedule it against.
// Called lazily from every read path so it applies itself without a cron job.
async function applyDuePendingManualDowngrade(subscription: JsonRecord | null): Promise<JsonRecord | null> {
  if (!subscription || !subscription.pending_plan_id || subscription.stripe_subscription_id) {
    return subscription;
  }

  const paidUntil = subscription.paid_until || subscription.current_period_end;
  if (!paidUntil || Date.parse(String(paidUntil)) > Date.now()) {
    return subscription;
  }

  const now = new Date().toISOString();
  const targetPlan = await findAdminPlanBySelector(String(subscription.pending_plan_id));

  if (!targetPlan) {
    fastify.log.warn({
      event: 'manual_downgrade_target_plan_missing',
      userId: maskForLog(subscription.user_id),
      pendingPlanId: subscription.pending_plan_id,
    });
    const { error } = await (supabase
      .from('user_subscriptions' as any)
      .update({ pending_plan_id: null, updated_at: now })
      .eq('id', subscription.id) as any);
    if (error) throw error;
    return { ...subscription, pending_plan_id: null, updated_at: now };
  }

  const { error } = await (supabase
    .from('user_subscriptions' as any)
    .update({
      plan_id: targetPlan.id,
      plan_name: targetPlan.plan_name,
      account_limit: targetPlan.account_limit,
      pending_plan_id: null,
      updated_at: now,
    })
    .eq('id', subscription.id) as any);
  if (error) throw error;

  fastify.log.info({
    event: 'manual_downgrade_applied',
    userId: maskForLog(subscription.user_id),
    toPlanId: targetPlan.id,
  });

  return {
    ...subscription,
    plan_id: targetPlan.id,
    plan_name: targetPlan.plan_name,
    account_limit: targetPlan.account_limit,
    pending_plan_id: null,
    updated_at: now,
  };
}

async function handleInvoicePaymentSucceeded(invoice: JsonRecord) {
  const subscriptionId = getStripeId(invoice.subscription);
  const paidAt = stripeEpochToIso(invoice.status_transitions?.paid_at) || stripeEpochToIso(invoice.created) || new Date().toISOString();
  if (subscriptionId && STRIPE_SECRET_KEY) {
    const result = await syncSubscriptionById(subscriptionId);
    const paidUntil = getStripePeriodEnd(invoice);
    const updatePayload: JsonRecord = {
      last_payment_status: 'succeeded',
      last_payment_at: paidAt,
      last_payment_failed_at: null,
      updated_at: new Date().toISOString(),
    };
    if (paidUntil) {
      updatePayload.paid_until = paidUntil;
      updatePayload.current_period_end = paidUntil;
    }
    const { data, error } = await (supabase
      .from('user_subscriptions' as any)
      .update(updatePayload)
      .eq('stripe_subscription_id', subscriptionId)
      .select('user_id')
      .maybeSingle() as any);
    if (error) throw error;
    if (data?.user_id) await reactivateUserMetaApiAccess(String(data.user_id));
    return result;
  }
  return { updated: false, reason: 'subscription_missing' };
}

async function handleInvoicePaymentFailed(invoice: JsonRecord) {
  const subscriptionId = getStripeId(invoice.subscription);
  if (!subscriptionId) return { updated: false, reason: 'subscription_missing' };

  const now = new Date().toISOString();
  const { data, error } = await (supabase
    .from('user_subscriptions' as any)
    .update({
      status: 'past_due',
      stripe_subscription_status: 'past_due',
      last_payment_status: 'failed',
      last_payment_failed_at: now,
      updated_at: now,
    })
    .eq('stripe_subscription_id', subscriptionId)
    .select('user_id,paid_until,current_period_end')
    .maybeSingle() as any);
  if (error) throw error;

  const addonUpdate = await (supabase
    .from('subscription_addons' as any)
    .update({
      status: 'past_due',
      updated_at: now,
    })
    .eq('stripe_subscription_id', subscriptionId) as any);
  if (addonUpdate.error && !isMissingRelationError(addonUpdate.error)) throw addonUpdate.error;

  if (data?.user_id && shouldSuspendForPaymentFailure(data.paid_until || data.current_period_end)) {
    await suspendUserMetaApiAccounts(String(data.user_id), 'invoice_payment_failed');
  }

  return { updated: Boolean(data), suspended: Boolean(data?.user_id && shouldSuspendForPaymentFailure(data.paid_until || data.current_period_end)) };
}

async function getSubscriptionStatusForUser(userId: string) {
  const [subscriptionRes, activeAccountCountRes] = await Promise.all([
    (supabase
      .from('user_subscriptions' as any)
      .select('*')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle() as any),
    supabase
      .from('mt5_connections')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .in('connection_status', ['connected', 'connecting', 'syncing']),
  ]);

  if (subscriptionRes.error) throw subscriptionRes.error;
  if (activeAccountCountRes.error) throw activeAccountCountRes.error;

  let subscription = subscriptionRes.data as JsonRecord | null;
  subscription = await applyDuePendingManualDowngrade(subscription);
  const refreshSubscriptionId = subscription?.stripe_subscription_id ? String(subscription.stripe_subscription_id) : null;
  if (refreshSubscriptionId && STRIPE_SECRET_KEY) {
    try {
      await syncSubscriptionById(refreshSubscriptionId, userId);
      const refreshed = await (supabase
        .from('user_subscriptions' as any)
        .select('*')
        .eq('user_id', userId)
        .maybeSingle() as any);
      if (!refreshed.error && refreshed.data) subscription = refreshed.data;
    } catch (error: any) {
      fastify.log.warn({
        event: 'stripe_subscription_status_refresh_failed',
        userId: maskForLog(userId),
        subscriptionId: maskForLog(refreshSubscriptionId),
        error: error?.message,
      });
    }
  }

  const plan = subscription?.plan_id
    ? await findAdminPlanBySelector(subscription.plan_id)
    : null;
  const activeAccountCount = Number(activeAccountCountRes.count ?? 0);
  const includedAccountLimit = Number(subscription?.account_limit ?? plan?.account_limit ?? 0);
  const extraAccountQuantity = subscription ? await getActiveAddonQuantityForUser(userId) : 0;
  const accountLimit = includedAccountLimit + extraAccountQuantity;
  const entitlement = await getUserEntitlement(userId);

  return {
    subscription: sanitizeSubscription(subscription),
    plan: sanitizePlan(plan as JsonRecord | null),
    support_tier: plan?.support_tier || null,
    activeAccountCount,
    includedAccountLimit,
    extraAccountQuantity,
    totalAccountLimit: accountLimit,
    accountLimit,
    remainingAccounts: Math.max(0, accountLimit - activeAccountCount),
    hasActivePlan: entitlement.canUseMetaApi,
    entitlement,
  };
}

async function getUserEntitlement(userId: string): Promise<UserEntitlement> {
  const { data: subscriptionRow, error } = await (supabase
    .from('user_subscriptions' as any)
    .select('*')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle() as any);

  if (error) {
    fastify.log.error({
      event: 'entitlement_subscription_lookup_failed',
      userId: maskForLog(userId),
      error: error.message,
    });
    return {
      hasActivePaidPlan: false,
      planSlug: null,
      accountLimit: 0,
      paidUntil: null,
      subscriptionStatus: null,
      canUseMetaApi: false,
      reason: 'subscription_lookup_failed',
    };
  }

  if (!subscriptionRow) {
    return {
      hasActivePaidPlan: false,
      planSlug: null,
      accountLimit: 0,
      paidUntil: null,
      subscriptionStatus: null,
      canUseMetaApi: false,
      reason: 'subscription_missing',
    };
  }

  const subscription = (await applyDuePendingManualDowngrade(subscriptionRow)) as JsonRecord;
  const plan = subscription.plan_id ? await findAdminPlanBySelector(subscription.plan_id) : null;
  const status = String(subscription.status || '').toLowerCase();
  const paidUntil = String(subscription.paid_until || subscription.current_period_end || '') || null;
  const periodActive = isFutureIso(paidUntil);
  const planSlug = String(plan?.slug || subscription.plan_id || '').toLowerCase();
  const isPaidPlan = Boolean(subscription.plan_id && planSlug !== 'beta_free' && Number(subscription.account_limit ?? plan?.account_limit ?? 0) > 0);
  const baseAccountLimit = Number(subscription.account_limit ?? plan?.account_limit ?? 0);
  const extraAccountQuantity = isPaidPlan ? await getActiveAddonQuantityForUser(userId) : 0;
  const accountLimit = baseAccountLimit + extraAccountQuantity;
  const hasActivePaidPlan = isPaidPlan && isValidPaidStatus(status) && periodActive;
  // Teste grátis da campanha: libera o EA (hasActivePaidPlan), mas nunca o MetaApi, que tem custo.
  const promoTrial = isPromoTrialRow(subscription);

  let reason = 'active_paid_plan';
  if (!isPaidPlan) reason = planSlug === 'beta_free' ? 'beta_free_not_paid' : 'plan_not_paid';
  else if (!isValidPaidStatus(status)) reason = `subscription_${status || 'inactive'}`;
  else if (!periodActive) reason = 'paid_until_expired';

  return {
    hasActivePaidPlan,
    planSlug: planSlug || null,
    accountLimit: hasActivePaidPlan ? accountLimit : 0,
    paidUntil,
    subscriptionStatus: status || null,
    canUseMetaApi: hasActivePaidPlan && !promoTrial,
    reason,
  };
}

async function resolveStripePricesForPlans() {
  if (!STRIPE_SECRET_KEY) {
    return { configured: false, resolved: [], missing: [] as JsonRecord[] };
  }

  const { data: plans, error } = await (supabase
    .from('plans' as any)
    .select('*')
    .eq('status', 'active')
    .eq('active', true)
    .not('stripe_product_id', 'is', null) as any);

  if (error) throw error;

  const resolved: JsonRecord[] = [];
  const missing: JsonRecord[] = [];
  for (const plan of plans || []) {
    if (!isStripeProductId(plan.stripe_product_id)) {
      missing.push({ plan_id: plan.id, reason: 'invalid_product_id' });
      continue;
    }

    const prices = await stripeGet(
      `/prices?product=${encodeURIComponent(plan.stripe_product_id)}&active=true&type=recurring&limit=100`,
    );
    const expectedAmount = Number(plan.price_amount ?? plan.price_cents ?? 0);
    const expectedCurrency = String(plan.currency || 'brl').toLowerCase();
    // 'semester' nao existe na Stripe: e um Price mensal com interval_count 6.
    const planInterval = String(plan.billing_interval || '').toLowerCase();
    const expectedInterval = planInterval === 'semester' ? 'month' : planInterval;
    const expectedIntervalCount = planInterval === 'semester' ? 6 : 1;
    const match = (prices.data || []).find((price: JsonRecord) =>
      price.active === true &&
      price.currency === expectedCurrency &&
      Number(price.unit_amount) === expectedAmount &&
      String(price.recurring?.interval || '').toLowerCase() === expectedInterval &&
      Number(price.recurring?.interval_count || 1) === expectedIntervalCount &&
      isStripePriceId(price.id)
    );

    if (!match) {
      missing.push({
        plan_id: plan.id,
        product_id: maskForLog(plan.stripe_product_id),
        amount: expectedAmount,
        currency: expectedCurrency,
        interval: expectedInterval,
        reason: 'no_matching_active_recurring_price',
      });
      continue;
    }

    const { error: updateError } = await (supabase
      .from('plans' as any)
      .update({
        stripe_price_id: match.id,
        updated_at: new Date().toISOString(),
      })
      .eq('id', plan.id) as any);
    if (updateError) throw updateError;

    resolved.push({
      plan_id: plan.id,
      product_id: maskForLog(plan.stripe_product_id),
      price_id: maskForLog(match.id),
    });
  }

  return { configured: true, resolved, missing };
}

function toPositiveInteger(value: unknown, fallback: number, max = 100) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.floor(parsed));
}

function getQueryParam(request: FastifyRequest, key: string) {
  return String((request.query as JsonRecord | undefined)?.[key] ?? '').trim();
}

function maskExternalId(value: unknown) {
  return maskForLog(value);
}

function sanitizePlan(plan: JsonRecord | null | undefined) {
  if (!plan) return null;
  return {
    id: plan.id,
    name: plan.name ?? plan.plan_name,
    slug: plan.slug ?? plan.id,
    plan_name: plan.plan_name ?? plan.name,
    status: plan.status,
    active: plan.active ?? plan.status === 'active',
    account_limit: plan.account_limit,
    support_tier: plan.support_tier,
    billing_interval: plan.billing_interval,
    plan_type: plan.plan_type ?? null,
    price_amount: plan.price_amount ?? plan.price_cents ?? null,
    currency: plan.currency,
    plan_features: Array.isArray(plan.plan_features) ? plan.plan_features : [],
    display_order: plan.display_order,
    highlighted: plan.highlighted,
    recommended_badge: plan.recommended_badge,
    stripe_product_id: plan.stripe_product_id ?? null,
    has_stripe_product: Boolean(plan.stripe_product_id),
    stripe_product_id_status: isStripeProductId(plan.stripe_product_id) ? 'configured' : plan.stripe_product_id ? 'invalid' : 'missing',
    stripe_price_id: plan.stripe_price_id ?? null,
    has_stripe_price: Boolean(plan.stripe_price_id),
    stripe_price_id_status: isStripePriceId(plan.stripe_price_id) ? 'configured' : plan.stripe_price_id ? 'invalid' : 'missing',
    created_at: plan.created_at,
    updated_at: plan.updated_at,
  };
}

function sanitizeSubscription(subscription: JsonRecord | null | undefined) {
  if (!subscription) return null;
  return {
    id: subscription.id,
    user_id: subscription.user_id,
    plan_id: subscription.plan_id,
    plan_name: subscription.plan_name,
    status: subscription.status,
    account_limit: subscription.account_limit,
    activated_at: subscription.activated_at,
    current_period_start: subscription.current_period_start,
    current_period_end: subscription.current_period_end,
    paid_until: subscription.paid_until,
    stripe_subscription_status: subscription.stripe_subscription_status,
    last_payment_status: subscription.last_payment_status,
    last_payment_at: subscription.last_payment_at,
    last_payment_failed_at: subscription.last_payment_failed_at,
    suspended_at: subscription.suspended_at,
    suspension_reason: subscription.suspension_reason,
    metaapi_suspended_at: subscription.metaapi_suspended_at,
    metaapi_suspension_reason: subscription.metaapi_suspension_reason,
    cancel_at_period_end: subscription.cancel_at_period_end,
    pending_plan_id: subscription.pending_plan_id ?? null,
    stripe_customer_id: maskExternalId(subscription.stripe_customer_id),
    stripe_subscription_id: maskExternalId(subscription.stripe_subscription_id),
    has_stripe_customer: Boolean(subscription.stripe_customer_id),
    has_stripe_subscription: Boolean(subscription.stripe_subscription_id),
    created_at: subscription.created_at,
    updated_at: subscription.updated_at,
  };
}

function sanitizeConnection(connection: JsonRecord, email?: string | null) {
  return {
    id: connection.id,
    trading_account_id: connection.trading_account_id,
    user_id: connection.user_id,
    user_email: email ?? null,
    account_name: connection.account_name,
    mt5_login: maskForLog(connection.mt5_login),
    mt5_server: connection.mt5_server,
    broker_name: connection.broker_name,
    provider: connection.provider,
    provider_account_id: maskExternalId(connection.provider_account_id),
    connection_status: connection.connection_status,
    sync_status: connection.sync_status,
    sync_error: connection.sync_error,
    suspended_at: connection.suspended_at,
    suspension_reason: connection.suspension_reason,
    metaapi_suspended_at: connection.metaapi_suspended_at,
    metaapi_suspension_reason: connection.metaapi_suspension_reason,
    last_sync_at: connection.last_sync_at,
    created_at: connection.created_at,
    updated_at: connection.updated_at,
  };
}

function sanitizeTradingAccount(account: JsonRecord | null | undefined) {
  if (!account) return null;
  return {
    id: account.id,
    user_id: account.user_id,
    nickname: account.nickname,
    broker: account.broker,
    prop_firm: account.prop_firm,
    status: account.status,
    rule_set_id: account.rule_set_id,
    rule_selection_status: account.rule_selection_status,
    mt5_login: maskForLog(account.mt5_login),
    mt5_server: account.mt5_server,
    mt5_connection_status: account.mt5_connection_status,
    mt5_last_sync_at: account.mt5_last_sync_at,
    mt5_sync_error: account.mt5_sync_error,
    detected_broker: account.detected_broker,
    detected_prop_firm: account.detected_prop_firm,
    detection_confidence: account.detection_confidence,
    created_at: account.created_at,
    updated_at: account.updated_at,
  };
}

async function listAuthUsersForAdmin() {
  const { data, error } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (error) throw error;
  return (data.users || []).map((user: any) => ({
    id: user.id,
    email: user.email || '',
    created_at: user.created_at,
    last_sign_in_at: user.last_sign_in_at,
    banned_until: user.banned_until,
    email_confirmed_at: user.email_confirmed_at,
    user_metadata: user.user_metadata || {},
  }));
}

async function getAuthUserForAdmin(userId: string) {
  const { data, error } = await supabase.auth.admin.getUserById(userId);
  if (error) throw error;
  const user = data.user as any;
  if (!user) return null;
  return {
    id: user.id,
    email: user.email || '',
    created_at: user.created_at,
    last_sign_in_at: user.last_sign_in_at,
    banned_until: user.banned_until,
    email_confirmed_at: user.email_confirmed_at,
    user_metadata: user.user_metadata || {},
  };
}

function buildUserEmailMap(users: Array<{ id: string; email: string }>) {
  return new Map(users.map((user) => [user.id, user.email]));
}

async function getAdminUserRows() {
  const [users, subscriptionsRes, connectionsRes, plansRes] = await Promise.all([
    listAuthUsersForAdmin(),
    (supabase.from('user_subscriptions' as any).select('*') as any),
    supabase.from('mt5_connections').select('id,user_id,last_sync_at,connection_status,sync_status,sync_error,provider_account_id,suspended_at,suspension_reason'),
    (supabase.from('plans' as any).select('id,slug,support_tier,account_limit,billing_interval') as any),
  ]);

  if (subscriptionsRes.error) throw subscriptionsRes.error;
  if (connectionsRes.error) throw connectionsRes.error;
  if (plansRes.error) throw plansRes.error;

  const subByUser = new Map((subscriptionsRes.data || []).map((sub: JsonRecord) => [sub.user_id, sub]));
  const planById = new Map((plansRes.data || []).map((plan: JsonRecord) => [plan.id, plan]));
  const connectionsByUser = new Map<string, JsonRecord[]>();
  for (const connection of connectionsRes.data || []) {
    const list = connectionsByUser.get(connection.user_id) || [];
    list.push(connection);
    connectionsByUser.set(connection.user_id, list);
  }

  return users.map((user) => {
    const subscription = subByUser.get(user.id) as JsonRecord | undefined;
    const plan = subscription?.plan_id ? planById.get(subscription.plan_id) as JsonRecord | undefined : undefined;
    const userConnections = connectionsByUser.get(user.id) || [];
    const lastSync = userConnections
      .map((connection) => connection.last_sync_at)
      .filter(Boolean)
      .sort()
      .at(-1) || null;

    return {
      user_id: user.id,
      email: user.email,
      created_at: user.created_at,
      last_sign_in_at: user.last_sign_in_at,
      blocked: Boolean(user.banned_until),
      subscription_status: subscription?.status || null,
      paid_until: subscription?.paid_until || subscription?.current_period_end || null,
      last_payment_failed_at: subscription?.last_payment_failed_at || null,
      suspended_at: subscription?.suspended_at || null,
      suspension_reason: subscription?.suspension_reason || null,
      plan: subscription?.plan_id || null,
      plan_name: subscription?.plan_name || null,
      support_tier: plan?.support_tier || null,
      plan_family: String(plan?.slug || subscription?.plan_id || '').split('_')[0] || null,
      account_limit: subscription?.account_limit || 0,
      connected_accounts_count: userConnections.filter((connection) => ['connected', 'connecting', 'syncing'].includes(String(connection.connection_status))).length,
      deployed_mt5_count: userConnections.filter((connection) => connection.provider_account_id && !connection.suspended_at && String(connection.sync_status) !== 'removed').length,
      suspension_pending_count: userConnections.filter((connection) => String(connection.sync_status) === 'suspension_pending').length,
      sync_error_count: userConnections.filter((connection) => connection.sync_error || ['error', 'failed'].includes(String(connection.sync_status))).length,
      last_sync_at: lastSync,
      account_limit_reached: Number(subscription?.account_limit || 0) > 0
        ? userConnections.filter((connection) => ['connected', 'connecting', 'syncing'].includes(String(connection.connection_status))).length >= Number(subscription?.account_limit || 0)
        : false,
      subscription: sanitizeSubscription(subscription),
    };
  });
}

function filterAndPaginateRows<T extends JsonRecord>(rows: T[], input: { search?: string; status?: string; plan?: string; page?: number; limit?: number }) {
  const search = String(input.search || '').toLowerCase();
  const status = String(input.status || '').toLowerCase();
  const plan = String(input.plan || '').toLowerCase();
  const page = input.page || 1;
  const limit = input.limit || 25;

  const filtered = rows.filter((row) => {
    const matchesSearch = !search || JSON.stringify(row).toLowerCase().includes(search);
    const matchesStatus = !status || String(row.subscription_status || row.status || '').toLowerCase() === status;
    const matchesPlan = !plan || String(row.plan || row.plan_id || '').toLowerCase() === plan;
    return matchesSearch && matchesStatus && matchesPlan;
  });

  const start = (page - 1) * limit;
  return {
    rows: filtered.slice(start, start + limit),
    pagination: {
      page,
      limit,
      total: filtered.length,
      totalPages: Math.max(1, Math.ceil(filtered.length / limit)),
    },
  };
}

function paginateRows<T>(rows: T[], page: number, limit: number) {
  const start = (page - 1) * limit;
  return {
    rows: rows.slice(start, start + limit),
    pagination: {
      page,
      limit,
      total: rows.length,
      totalPages: Math.max(1, Math.ceil(rows.length / limit)),
    },
  };
}

function normalizeAdminStatus(value: unknown, fallback = 'active') {
  const status = String(value || fallback).trim().toLowerCase();
  const allowed = new Set(['active', 'trialing', 'inactive', 'canceled', 'past_due', 'suspended', 'incomplete']);
  return allowed.has(status) ? status : fallback;
}

function parsePeriodEnd(value: unknown, fallbackIso: string | null) {
  if (value === null || value === undefined || value === '') return fallbackIso;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallbackIso;
}

function defaultPeriodEndForPlan(plan: BillingPlan) {
  const days = plan.id === 'beta_free'
    ? 90
    : plan.billing_interval === 'year'
      ? 365
      : plan.billing_interval === 'semester'
        ? 183
        : 30;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

async function loadTradingAccountMap() {
  const { data, error } = await supabase
    .from('trading_accounts')
    .select('id,user_id,nickname,broker,prop_firm,status,rule_set_id,rule_selection_status,mt5_connection_status,mt5_last_sync_at,mt5_sync_error');

  if (error) throw error;
  return new Map((data || []).map((account: JsonRecord) => [account.id, account]));
}

async function loadRuleEvaluationSummary(tradingAccountIds: string[]) {
  if (tradingAccountIds.length === 0) return new Map<string, JsonRecord>();

  const { data, error } = await (supabase
    .from('rule_evaluations' as any)
    .select('trading_account_id,status,data_status,computed_at')
    .in('trading_account_id', tradingAccountIds) as any);

  if (error) throw error;

  const summaries = new Map<string, JsonRecord>();
  for (const evaluation of data || []) {
    const accountId = evaluation.trading_account_id;
    const current = summaries.get(accountId) || {
      total: 0,
      approving: 0,
      warning: 0,
      violated: 0,
      notMet: 0,
      insufficientData: 0,
      lastComputedAt: null,
    };

    current.total += 1;
    if (evaluation.status === 'APPROVING') current.approving += 1;
    if (evaluation.status === 'WARNING') current.warning += 1;
    if (evaluation.status === 'VIOLATED') current.violated += 1;
    if (evaluation.status === 'NOT_MET') current.notMet += 1;
    if (evaluation.data_status === 'insufficient_data') current.insufficientData += 1;
    if (evaluation.computed_at && (!current.lastComputedAt || evaluation.computed_at > current.lastComputedAt)) {
      current.lastComputedAt = evaluation.computed_at;
    }

    summaries.set(accountId, current);
  }

  return summaries;
}

async function getActiveAccountLimit(userId: string): Promise<AccountLimitCheck> {
  const entitlement = await getUserEntitlement(userId);

  if (!entitlement.canUseMetaApi) {
    if (FORTIFY_ALLOW_BETA_FALLBACK) {
      fastify.log.warn({
        event: 'subscription_entitlement_blocked_using_beta_fallback',
        userId: maskForLog(userId),
        reason: entitlement.reason,
      });
      return {
        allowed: true,
        status: 'fallback_beta',
        planName: 'Local Beta Fallback',
        accountLimit: 1,
        activeAccountCount: 0,
        remainingAccounts: 1,
      };
    }

    return {
      allowed: false,
      status: 'plan_required',
      planName: null,
      accountLimit: 0,
      activeAccountCount: 0,
      remainingAccounts: 0,
      error: 'Seu plano não está ativo. Regularize sua assinatura para sincronizar contas MT5.',
      code: 'plan_required',
      httpStatus: 402,
    };
  }

  return {
    allowed: true,
    status: 'active_subscription',
    planName: entitlement.planSlug,
    accountLimit: entitlement.accountLimit,
    activeAccountCount: 0,
    remainingAccounts: entitlement.accountLimit,
  };
}

async function enforceAccountLimitForConnect(input: {
  userId: string;
  mt5Login: string;
  mt5Server: string;
  tradingAccountId: string | null;
}): Promise<AccountLimitCheck> {
  const { userId, mt5Login, mt5Server, tradingAccountId } = input;
  const limit = await getActiveAccountLimit(userId);
  if (!limit.allowed) return limit;

  const reusableStatuses = ['connected', 'connecting', 'syncing', 'queued', 'auth_error'];
  const { data: ownExistingConnection, error: ownExistingConnectionError } = await supabase
    .from('mt5_connections')
    .select('id')
    .eq('user_id', userId)
    .eq('mt5_login', mt5Login)
    .eq('mt5_server', mt5Server)
    .in('connection_status', reusableStatuses)
    .limit(1)
    .maybeSingle();

  if (ownExistingConnectionError) {
    return {
      ...limit,
      allowed: false,
      error: 'Failed to check existing MT5 connection',
      code: 'supabase_lookup_failed',
      httpStatus: 500,
    };
  }

  if (ownExistingConnection) {
    return limit;
  }

  if (tradingAccountId) {
    const { data: ownTradingConnection, error: ownTradingConnectionError } = await supabase
      .from('mt5_connections')
      .select('id')
      .eq('user_id', userId)
      .eq('trading_account_id', tradingAccountId)
      .in('connection_status', reusableStatuses)
      .limit(1)
      .maybeSingle();

    if (ownTradingConnectionError) {
      return {
        ...limit,
        allowed: false,
        error: 'Failed to check selected trading account connection',
        code: 'supabase_lookup_failed',
        httpStatus: 500,
      };
    }

    if (ownTradingConnection) {
      return limit;
    }
  }

  const activeStatuses = ['connected', 'connecting', 'syncing'];
  const { count, error: countError } = await supabase
    .from('mt5_connections')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .in('connection_status', activeStatuses);

  if (countError) {
    return {
      ...limit,
      allowed: false,
      error: 'Failed to count active MT5 accounts',
      code: 'supabase_lookup_failed',
      httpStatus: 500,
    };
  }

  const activeAccountCount = count ?? 0;
  const accountLimit = limit.accountLimit;
  const remainingAccounts = Math.max(0, accountLimit - activeAccountCount);

  if (activeAccountCount >= accountLimit) {
    return {
      ...limit,
      allowed: false,
      activeAccountCount,
      remainingAccounts,
      error: 'Você atingiu o limite de contas do seu plano.',
      code: 'account_limit_exceeded',
      httpStatus: 402,
    };
  }

  return {
    ...limit,
    activeAccountCount,
    remainingAccounts,
  };
}

async function findOtherUserMt5Connection(userId: string, mt5Login: string, mt5Server: string) {
  const { data, error } = await supabase
    .from('mt5_connections')
    .select('id,user_id,connection_status')
    .eq('mt5_login', mt5Login)
    .eq('mt5_server', mt5Server)
    .neq('user_id', userId)
    .in('connection_status', ['connected', 'connecting', 'syncing'])
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data ?? null;
}

function detectAccountSource(mt5Server: string, brokerName?: string | null): DetectionResult {
  const server = String(mt5Server || '').trim();
  const broker = String(brokerName || '').trim();
  const text = `${server} ${broker}`.toLowerCase();

  const result: DetectionResult = {
    detected_broker: broker || null,
    detected_server: server || null,
    detected_platform: 'mt5',
    detected_prop_firm: null,
    detection_confidence: 'low',
    detection_notes: 'Broker/server captured from MT5 connection. Prop firm requires user selection.',
  };

  if (text.includes('easymarkets')) {
    return {
      ...result,
      detected_broker: 'EasyMarkets',
      detection_confidence: 'high',
      detection_notes: 'Detected EasyMarkets from MT5 server. This is treated as broker/server only, not as a prop firm.',
    };
  }

  if (text.includes('ftmo')) {
    return {
      ...result,
      detected_broker: 'FTMO',
      detected_prop_firm: 'FTMO',
      detection_confidence: 'medium',
      detection_notes: 'FTMO-like server/broker pattern detected. User should confirm program, phase and account size.',
    };
  }

  if (text.includes('hantec') || text.includes('hmarkets')) {
    return {
      ...result,
      detected_broker: broker || 'Hantec Markets',
      detected_prop_firm: 'Hantec Trader',
      detection_confidence: 'medium',
      detection_notes: 'Hantec-like server/broker pattern detected. User should confirm Hantec Trader program details.',
    };
  }

  if (text.includes('fundscap') || text.includes('funds cap')) {
    return {
      ...result,
      detected_broker: broker || 'Fundscap',
      detected_prop_firm: 'Fundscap',
      detection_confidence: 'medium',
      detection_notes: 'Fundscap-like pattern detected. User should confirm modality and funded/evaluation phase.',
    };
  }

  if (text.includes('topstep')) {
    return {
      ...result,
      detected_broker: broker || 'Topstep',
      detected_prop_firm: 'Topstep',
      detection_confidence: 'medium',
      detection_notes: 'Topstep-like pattern detected. User should confirm futures program and drawdown model.',
    };
  }

  if (broker) {
    return {
      ...result,
      detected_broker: broker,
      detection_confidence: 'medium',
      detection_notes: 'Broker name provided by user. Prop firm was not inferred from server.',
    };
  }

  return result;
}

function buildManagementAdvice(result: RuleEvaluationResult, rule: RuleInstance): RuleEvaluationResult {
  const key = rule.rule_definitions?.key || '';
  const limit = result.limit_value ?? 0;
  const current = result.current_value ?? 0;
  const remaining = result.remaining_value ?? (limit > 0 ? Math.max(0, limit - current) : null);
  const progress = result.progress_pct ?? 0;

  let recommended = 'Keep risk controlled and follow the account plan.';
  let next = 'continue';

  if (result.data_status === 'insufficient_data') {
    recommended = 'Sync more account history before relying on this rule.';
    next = 'wait_for_more_data';
  } else if (result.status === 'VIOLATED') {
    recommended = 'Stop trading and review the rule violation immediately.';
    next = 'stop_trading';
  } else if (result.status === 'WARNING' || progress >= 80) {
    recommended = 'Reduce risk and avoid new exposure until the buffer improves.';
    next = 'reduce_risk';
  } else if (key.includes('profit_target')) {
    recommended = `You need ${remaining !== null ? `$${remaining.toFixed(2)}` : 'more profit'} to reach the target.`;
    next = 'continue';
  } else if (key.includes('daily_loss')) {
    recommended = `Daily loss buffer remaining: ${remaining !== null ? `$${remaining.toFixed(2)}` : 'unknown'}.`;
    next = progress >= 60 ? 'reduce_risk' : 'continue';
  } else if (key.includes('total_loss') || key.includes('drawdown') || key.includes('floating')) {
    recommended = `Drawdown/loss buffer remaining: ${remaining !== null ? `$${remaining.toFixed(2)}` : 'unknown'}.`;
    next = progress >= 60 ? 'reduce_risk' : 'continue';
  } else if (key.includes('trading_days') || key.includes('profitable_days')) {
    recommended = `Eligible days remaining: ${remaining !== null ? remaining.toFixed(0) : 'unknown'}.`;
    next = 'continue';
  } else if (key.includes('average_lot') || key.includes('max_lot')) {
    recommended = 'Keep lot size below the configured account limit.';
    next = progress >= 60 ? 'reduce_lot_size' : 'continue';
  }

  return {
    ...result,
    remaining_value: remaining,
    explanation: result.explanation ?? result.message,
    recommended_action: result.recommended_action ?? recommended,
    severity: result.severity ?? rule.severity,
    next_best_action: result.next_best_action ?? next,
    data_status: result.data_status ?? 'ok',
  };
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isBoundedText(value: unknown, maxLength: number, allowEmpty = false): value is string {
  if (typeof value !== 'string') return false;
  const normalized = value.trim();
  if (!allowEmpty && normalized.length === 0) return false;
  const hasControlCharacter = Array.from(normalized).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 31 || codePoint === 127;
  });
  return normalized.length <= maxLength && !hasControlCharacter;
}

function parseJsonText(text: string): JsonRecord {
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function extractMetaApiMessage(body: JsonRecord, fallback: string): string {
  if (typeof body?.message === 'string' && body.message.trim()) return body.message;
  if (typeof body?.error === 'string' && body.error.trim()) return body.error;
  if (typeof body?.details === 'string' && body.details.trim()) return body.details;
  if (typeof body?.raw === 'string' && body.raw.trim()) return body.raw;
  return fallback;
}

function hostOnly(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function classifyProvisioningFailure(status: number, body: JsonRecord): ProvisioningFailure {
  const message = extractMetaApiMessage(body, `MetaApi provisioning failed (HTTP ${status})`);
  const normalized = message.toLowerCase();

  if (
    status === 403 &&
    (normalized.includes('do not have access') ||
      normalized.includes('forbidden') ||
      normalized.includes('methodid') ||
      normalized.includes('createaccount') ||
      normalized.includes('account-management:createaccount'))
  ) {
    return {
      code: 'metaapi_permission_denied',
      error: 'MetaApi token lacks account provisioning permission',
      httpStatus: 403,
    };
  }

  if (
    status === 401 ||
    normalized.includes('auth-token') ||
    normalized.includes('auth token') ||
    normalized.includes('unauthorized')
  ) {
    return {
      code: 'invalid_metaapi_token',
      error: 'Invalid MetaApi token',
      httpStatus: 401,
    };
  }

  if (
    normalized.includes('server') &&
    (normalized.includes('not found') ||
      normalized.includes('invalid') ||
      normalized.includes('unknown') ||
      normalized.includes('broker'))
  ) {
    return {
      code: 'wrong_mt5_server',
      error: 'Wrong MT5 server',
      httpStatus: 400,
    };
  }

  if (
    normalized.includes('credential') ||
    normalized.includes('login') ||
    normalized.includes('password') ||
    normalized.includes('authorization') ||
    normalized.includes('authentication')
  ) {
    return {
      code: 'wrong_mt5_credentials',
      error: 'Wrong MT5 login or password',
      httpStatus: 400,
    };
  }

  return {
    code: 'metaapi_provisioning_failed',
    error: message,
    httpStatus: status >= 400 && status < 500 ? 400 : 502,
  };
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 1000;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = new Date(header).getTime();
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return 1000;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function limitAmount(rule: RuleInstance, reference: number): number {
  const limit = toNumber(rule.limit_value, 0);
  if (rule.mode === 'value') return limit;
  return Math.abs(reference) * (limit / 100);
}

function dealNetProfit(deal: JsonRecord): number {
  return toNumber(deal.profit) + toNumber(deal.commission) + toNumber(deal.swap);
}

function getProviderAccountId(body: JsonRecord): string | null {
  if (typeof body?.id === 'string' && body.id.trim()) return body.id;
  if (typeof body?._id === 'string' && body._id.trim()) return body._id;
  return null;
}

function getMetaApiAccountId(account: MetaApiProvisioningAccount): string | null {
  if (typeof account?._id === 'string' && account._id.trim()) return account._id;
  if (typeof account?.id === 'string' && account.id.trim()) return account.id;
  return null;
}

function getProvisioningAccounts(body: JsonRecord): MetaApiProvisioningAccount[] {
  if (Array.isArray(body)) return body as MetaApiProvisioningAccount[];
  if (Array.isArray(body?.items)) return body.items as MetaApiProvisioningAccount[];
  if (Array.isArray(body?.accounts)) return body.accounts as MetaApiProvisioningAccount[];
  return [];
}

async function listProvisioningAccounts(url: string) {
  const res = await fetchWithTimeout(url, {
    method: 'GET',
    headers: {
      'auth-token': METAAPI_TOKEN,
    },
  });

  const text = await res.text();
  const body = parseJsonText(text);
  const accounts = getProvisioningAccounts(body);

  fastify.log.info({
    event: 'metaapi_accounts_list_response',
    url,
    status: res.status,
    accountCount: accounts.length,
  });

  return { res, text, body, accounts };
}

async function getProvisioningAccount(providerAccountId: string) {
  const url = `${provisioningBaseUrl}/users/current/accounts/${encodeURIComponent(providerAccountId)}`;
  const res = await fetchWithTimeout(url, {
    method: 'GET',
    headers: {
      'auth-token': METAAPI_TOKEN,
    },
  });

  const text = await res.text();
  const body = parseJsonText(text);

  return { res, body: body as MetaApiProvisioningAccount };
}

// mt5_connections.provider_account_id is a plain user-writable column (RLS
// only checks row ownership, not this specific field), so it cannot be
// trusted at face value before addressing MetaApi with it — a user could
// point it at another Fortify user's already-provisioned account and read
// their live balance/positions/trade history. Accounts created by this
// gateway are tagged with the owning Fortify user id at provisioning time
// (see postProvisioningAccount's `tags`), so we check that tag here instead
// of trusting the column.
type OwnershipCheckOutcome =
  | { status: 'owned' }
  | { status: 'denied' }
  // MetaApi não respondeu de forma conclusiva (timeout, rede, 5xx, rate limit).
  // Isso nunca prova que a conta é de outro usuário — só que não deu para
  // confirmar agora. Tratar como "denied" aqui já causou um 403 falso
  // ("essa conta pertence a outro usuário") a partir de um timeout comum logo
  // após criar a conta na MetaApi.
  | { status: 'check_failed'; kind: UpstreamFailureKind };

async function checkProviderAccountOwnership(
  providerAccountId: string,
  userId: string,
): Promise<OwnershipCheckOutcome> {
  try {
    const { res, body } = await getProvisioningAccount(providerAccountId);
    if (res.ok) {
      const tags: unknown = (body as JsonRecord)?.tags;
      return Array.isArray(tags) && tags.includes(`user:${userId}`) ? { status: 'owned' } : { status: 'denied' };
    }
    const kind = classifyHttpStatus(res.status);
    // 401/403 (token não autoriza) ou 404 (conta não existe mais) são as únicas
    // respostas que realmente decidem posse; o resto é falha temporária.
    if (kind === 'auth' || kind === 'not_found') return { status: 'denied' };
    return { status: 'check_failed', kind: kind ?? 'temporary' };
  } catch (error: any) {
    fastify.log.error({
      event: 'metaapi_provider_account_ownership_check_failed',
      providerAccountId: maskForLog(providerAccountId),
      userId: maskForLog(userId),
      ...safeErrorMetadata(error),
    });
    return { status: 'check_failed', kind: classifyFetchError(error) };
  }
}

function findMatchingProvisioningAccount(
  accounts: MetaApiProvisioningAccount[],
  mt5Login: string,
  mt5Server: string,
): MetaApiProvisioningAccount | null {
  return (
    accounts.find((account) => String(account.login ?? '').trim() === mt5Login && String(account.server ?? '').trim() === mt5Server) ??
    null
  );
}

async function postProvisioningAccount(url: string, payload: JsonRecord) {
  // A MetaApi exige exatamente 32 caracteres neste header; um UUID com
  // prefixo ("fortify-" + hífens) tem 44 e era rejeitado antes de chegar a
  // provisionar a conta — toda conta MT5 nova falhava na primeira tentativa.
  const transactionId = randomUUID().replace(/-/g, '');
  let lastRes: Response | null = null;
  let lastText = '';
  let lastBody: JsonRecord = {};

  for (let attempt = 1; attempt <= METAAPI_PROVISIONING_MAX_ATTEMPTS; attempt++) {
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'auth-token': METAAPI_TOKEN,
        'Content-Type': 'application/json',
        'transaction-id': transactionId,
      },
      body: JSON.stringify(payload),
    });

    const text = await res.text();
    const parsed = parseJsonText(text);
    lastRes = res;
    lastText = text;
    lastBody = parsed;

    fastify.log.info({
      event: 'metaapi_connect_response',
      url,
      status: res.status,
      attempt,
      transactionId,
    });

    if (res.status !== 202 || getProviderAccountId(parsed)) {
      return { res, text, body: parsed, transactionId, attempts: attempt, pending: false };
    }

    if (attempt < METAAPI_PROVISIONING_MAX_ATTEMPTS) {
      const waitMs = Math.min(parseRetryAfterMs(res.headers.get('Retry-After')), METAAPI_PROVISIONING_MAX_WAIT_MS);
      fastify.log.info({
        event: 'metaapi_connect_pending',
        status: res.status,
        attempt,
        waitMs,
        transactionId,
      });
      await sleep(waitMs);
    }
  }

  if (!lastRes) {
    throw new Error('MetaApi provisioning did not return a response');
  }

  return {
    res: lastRes,
    text: lastText,
    body: lastBody,
    transactionId,
    attempts: METAAPI_PROVISIONING_MAX_ATTEMPTS,
    pending: lastRes.status === 202,
  };
}

// Re-submits credentials to an already-provisioned MetaApi account before we
// let a Fortify user adopt it. Without this, adopting a match on
// mt5Login+mt5Server never checked the caller actually knows the password —
// they'd inherit read access to whatever the true owner last synced.
async function putProvisioningAccountCredentials(providerAccountId: string, payload: JsonRecord) {
  const url = `${provisioningBaseUrl}/users/current/accounts/${encodeURIComponent(providerAccountId)}`;
  const res = await fetchWithTimeout(url, {
    method: 'PUT',
    headers: {
      'auth-token': METAAPI_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  const body = parseJsonText(text);

  fastify.log.info({
    event: 'metaapi_credentials_reverify_response',
    providerAccountId: maskForLog(providerAccountId),
    status: res.status,
  });

  return { res, text, body };
}

// Idempotente: a MetaApi ignora a chamada se a conta já estiver implantada.
// Sem isso, uma conta recém-criada fica em estado UNDEPLOYED e todo sync
// falha com 504 até alguém implantá-la manualmente — foi exatamente o que
// aconteceu na primeira conta MT5 nova conectada após este deploy.
async function deployMetaApiAccount(providerAccountId: string) {
  const url = `${provisioningBaseUrl}/users/current/accounts/${encodeURIComponent(providerAccountId)}/deploy`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'auth-token': METAAPI_TOKEN,
    },
  });
  const text = await res.text();
  const body = parseJsonText(text);
  return { ok: res.ok, status: res.status, body };
}

async function undeployMetaApiAccount(providerAccountId: string) {
  const url = `${provisioningBaseUrl}/users/current/accounts/${encodeURIComponent(providerAccountId)}/undeploy`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'auth-token': METAAPI_TOKEN,
    },
  });
  const text = await res.text();
  const body = parseJsonText(text);
  return { ok: res.ok, status: res.status, body };
}

// --- Pausa por inatividade -------------------------------------------------
// A MetaApi cobra por hora de conta implantada, mas o Fortify só lê a conta
// quando o usuário sincroniza. Quem fica 30 min fora da plataforma tem as
// contas desimplantadas; ao voltar (heartbeat de presença ou sync), elas são
// reimplantadas. idle_undeployed_at é independente de suspended_at, que é a
// suspensão por assinatura e não pode ser desfeita por presença.

const IDLE_UNDEPLOY_ENABLED = String(process.env.METAAPI_IDLE_UNDEPLOY_ENABLED ?? 'true').toLowerCase() !== 'false';
const METAAPI_ENABLED = metaApiEnabled();
const IDLE_SWEEP_INTERVAL_MS = 5 * 60_000;
const IDLE_CONNECTION_COLUMNS =
  'id,user_id,provider_account_id,sync_status,suspended_at,metaapi_suspended_at,idle_undeployed_at';

async function touchUserPresence(userId: string) {
  const { error } = await (supabase
    .from('user_presence' as any)
    .upsert({ user_id: userId, last_seen_at: new Date().toISOString() }) as any);
  if (error) {
    fastify.log.warn({ event: 'user_presence_touch_failed', userId: maskForLog(userId), error: error.message });
  }
}

async function markUserOffline(userId: string) {
  const { error } = await (supabase
    .from('user_presence' as any)
    .upsert({ user_id: userId, last_seen_at: new Date(Date.now() - IDLE_TIMEOUT_MS).toISOString() }) as any);
  if (error) throw error;
}

let idleSweepRunning = false;

async function sweepIdleMetaApiAccounts(onlyUserId?: string) {
  const result = { planned: 0, undeployed: 0, failed: 0 };
  if (!METAAPI_TOKEN || (!onlyUserId && idleSweepRunning)) return result;
  if (!onlyUserId) idleSweepRunning = true;
  try {
    const [{ data: connections, error: connectionsError }, { data: presence, error: presenceError }] = await Promise.all([
      supabase
        .from('mt5_connections')
        .select(IDLE_CONNECTION_COLUMNS)
        .not('provider_account_id', 'is', null)
        .neq('sync_status', 'removed') as any,
      supabase.from('user_presence' as any).select('user_id,last_seen_at') as any,
    ]);
    if (connectionsError) throw connectionsError;
    if (presenceError) throw presenceError;

    const lastSeenByUser = new Map<string, number>();
    for (const row of (presence || []) as JsonRecord[]) {
      const seen = Date.parse(String(row.last_seen_at));
      if (Number.isFinite(seen)) lastSeenByUser.set(String(row.user_id), seen);
    }

    const rows = (connections || []) as IdleConnection[];
    let plans = planIdleUndeploys(rows, lastSeenByUser, Date.now());
    if (onlyUserId) {
      const ownIds = new Set(rows.filter((row) => row.user_id === onlyUserId).map((row) => row.id));
      plans = plans.filter((plan) => plan.connectionIds.some((id) => ownIds.has(id)));
    }
    result.planned = plans.length;

    for (const plan of plans) {
      try {
        const undeploy = await undeployMetaApiAccount(plan.providerAccountId);
        // 404: a conta nem existe mais na MetaApi — nada a pagar, marca igual.
        if (!undeploy.ok && undeploy.status !== 404) {
          result.failed++;
          fastify.log.warn({
            event: 'metaapi_idle_undeploy_failed',
            providerAccountId: maskForLog(plan.providerAccountId),
            status: undeploy.status,
          });
          continue;
        }
        const { error: markError } = await (supabase
          .from('mt5_connections')
          .update({ idle_undeployed_at: new Date().toISOString() } as any)
          .in('id', plan.connectionIds) as any);
        if (markError) throw markError;
        result.undeployed++;
        fastify.log.info({
          event: 'metaapi_account_idle_undeployed',
          providerAccountId: maskForLog(plan.providerAccountId),
          trigger: onlyUserId ? 'user_offline' : 'sweep',
        });
      } catch (planError) {
        result.failed++;
        fastify.log.warn({
          event: 'metaapi_idle_undeploy_error',
          providerAccountId: maskForLog(plan.providerAccountId),
          ...safeErrorMetadata(planError),
        });
      }
    }
    return result;
  } finally {
    if (!onlyUserId) idleSweepRunning = false;
  }
}

async function wakeUserMetaApiAccounts(userId: string) {
  const result = { redeployed: 0, failed: 0 };
  // MetaApi desligada (o EA é a fonte de dados): não religa conta antiga.
  if (!METAAPI_TOKEN || !METAAPI_ENABLED) return result;

  const { data, error } = await (supabase
    .from('mt5_connections')
    .select(IDLE_CONNECTION_COLUMNS)
    .eq('user_id', userId)
    .not('idle_undeployed_at', 'is', null) as any);
  if (error) throw error;

  const providerAccountIds = new Set(
    ((data || []) as IdleConnection[])
      .filter(isDeployableConnection)
      .map((row) => String(row.provider_account_id).trim()),
  );

  for (const providerAccountId of providerAccountIds) {
    // provider_account_id é gravável pelo usuário: só reimplanta conta que a
    // MetaApi confirma ser dele, como o sync já exige.
    const ownership = await checkProviderAccountOwnership(providerAccountId, userId);
    if (ownership.status !== 'owned') {
      result.failed++;
      continue;
    }
    try {
      const deploy = await deployMetaApiAccount(providerAccountId);
      if (!deploy.ok) {
        result.failed++;
        fastify.log.warn({
          event: 'metaapi_idle_redeploy_failed',
          providerAccountId: maskForLog(providerAccountId),
          status: deploy.status,
        });
        continue;
      }
      const { error: clearError } = await (supabase
        .from('mt5_connections')
        .update({ idle_undeployed_at: null } as any)
        .eq('user_id', userId)
        .eq('provider_account_id', providerAccountId) as any);
      if (clearError) throw clearError;
      result.redeployed++;
      fastify.log.info({
        event: 'metaapi_account_idle_redeployed',
        userId: maskForLog(userId),
        providerAccountId: maskForLog(providerAccountId),
      });
    } catch (wakeError) {
      result.failed++;
      fastify.log.warn({
        event: 'metaapi_idle_redeploy_error',
        providerAccountId: maskForLog(providerAccountId),
        ...safeErrorMetadata(wakeError),
      });
    }
  }
  return result;
}

function isLocallySuspendedMetaApiConnection(connection: JsonRecord) {
  const connectionStatus = String(connection.connection_status || '').toLowerCase();
  const syncStatus = String(connection.sync_status || '').toLowerCase();
  const syncError = String(connection.sync_error || '').toLowerCase();
  const suspensionReason = String(connection.suspension_reason || connection.metaapi_suspension_reason || '').toLowerCase();

  if (syncStatus === 'removed' || syncStatus === 'suspension_pending') return true;
  if (connection.suspended_at || connection.metaapi_suspended_at) return true;
  if (connectionStatus === 'disconnected' && (suspensionReason || syncError.includes('assinatura') || syncError.includes('suspens'))) {
    return true;
  }
  return false;
}

async function suspendUserMetaApiAccounts(userId: string, reason: string) {
  const now = new Date().toISOString();
  const { data: connections, error } = await (supabase
    .from('mt5_connections' as any)
    .select('*')
    .eq('user_id', userId)
    .neq('sync_status', 'removed') as any);

  if (error) throw error;

  let suspended = 0;
  let pending = 0;
  let skipped = 0;
  const errors: JsonRecord[] = [];

  for (const connection of connections || []) {
    const providerAccountId = String(connection.provider_account_id || '').trim();
    let syncStatus = 'error';
    let syncError = 'MetaApi suspenso por assinatura Fortify inativa.';

    if (isLocallySuspendedMetaApiConnection(connection)) {
      skipped++;
      fastify.log.info({
        event: 'metaapi_account_already_suspended_skipped_undeploy',
        userId: maskForLog(userId),
        connectionId: maskForLog(connection.id),
        providerAccountId: maskForLog(providerAccountId),
        connectionStatus: connection.connection_status || null,
        syncStatus: connection.sync_status || null,
        reason,
      });
      continue;
    }

    const ownership = providerAccountId ? await checkProviderAccountOwnership(providerAccountId, userId) : null;
    if (ownership && ownership.status !== 'owned') {
      // provider_account_id is a user-writable column; don't let a row spoofed
      // to point at another Fortify user's MetaApi account cause that other
      // account to be undeployed when *this* user's subscription lapses. A
      // check that merely failed (timeout/network) is treated the same way,
      // fail-safe: never undeploy on an inconclusive ownership check.
      fastify.log.warn({
        event: 'metaapi_suspend_provider_account_ownership_mismatch',
        userId: maskForLog(userId),
        connectionId: maskForLog(connection.id),
        providerAccountId: maskForLog(providerAccountId),
        checkStatus: ownership.status,
      });
      suspended++;
    } else if (providerAccountId) {
      try {
        const result = await undeployMetaApiAccount(providerAccountId);
        if (!result.ok) {
          pending++;
          syncStatus = 'suspension_pending';
          syncError = 'Suspensão MetaApi pendente. Tentaremos novamente na reconciliação.';
          errors.push({
            connectionId: maskForLog(connection.id),
            providerAccountId: maskForLog(providerAccountId),
            status: result.status,
          });
          fastify.log.warn({
            event: 'metaapi_undeploy_failed',
            userId: maskForLog(userId),
            connectionId: maskForLog(connection.id),
            providerAccountId: maskForLog(providerAccountId),
            status: result.status,
          });
        } else {
          suspended++;
          fastify.log.info({
            event: 'metaapi_account_undeployed_for_subscription',
            userId: maskForLog(userId),
            connectionId: maskForLog(connection.id),
            providerAccountId: maskForLog(providerAccountId),
            reason,
          });
        }
      } catch (undeployError: any) {
        pending++;
        syncStatus = 'suspension_pending';
        syncError = 'Suspensão MetaApi pendente. Tentaremos novamente na reconciliação.';
        errors.push({
          connectionId: maskForLog(connection.id),
          providerAccountId: maskForLog(providerAccountId),
          error: clampSyncError(String(undeployError?.message || 'undeploy_failed')),
        });
        fastify.log.warn({
          event: 'metaapi_undeploy_error',
          userId: maskForLog(userId),
          connectionId: maskForLog(connection.id),
          providerAccountId: maskForLog(providerAccountId),
          error: clampSyncError(String(undeployError?.message || 'undeploy_failed')),
        });
      }
    } else {
      suspended++;
    }

    const { error: updateError } = await (supabase
      .from('mt5_connections' as any)
      .update({
        connection_status: 'disconnected',
        sync_status: syncStatus,
        sync_error: syncError,
        suspended_at: now,
        suspension_reason: reason,
        metaapi_suspended_at: now,
        metaapi_suspension_reason: reason,
        updated_at: now,
      })
      .eq('id', connection.id) as any);

    if (updateError) throw updateError;

    if (connection.trading_account_id) {
      const { error: accountError } = await supabase
        .from('trading_accounts')
        .update({
          mt5_connection_status: 'disconnected',
          mt5_sync_error: syncError,
          updated_at: now,
        })
        .eq('id', connection.trading_account_id)
        .eq('user_id', userId);
      if (accountError) throw accountError;
    }
  }

  const { error: subError } = await (supabase
    .from('user_subscriptions' as any)
    .update({
      suspended_at: now,
      suspension_reason: reason,
      metaapi_suspended_at: now,
      metaapi_suspension_reason: reason,
      updated_at: now,
    })
    .eq('user_id', userId) as any);
  if (subError) throw subError;

  return { checked: (connections || []).length, suspended, skipped, pending, errors };
}

async function reactivateUserMetaApiAccess(userId: string) {
  const now = new Date().toISOString();
  const entitlement = await getUserEntitlement(userId);
  if (!entitlement.canUseMetaApi) return { reactivated: false, entitlement };

  const { error: connectionError } = await (supabase
    .from('mt5_connections' as any)
    .update({
      sync_error: null,
      suspended_at: null,
      suspension_reason: null,
      metaapi_suspended_at: null,
      metaapi_suspension_reason: null,
      updated_at: now,
    })
    .eq('user_id', userId)
    .not('suspended_at', 'is', null) as any);
  if (connectionError) throw connectionError;

  const { error: subError } = await (supabase
    .from('user_subscriptions' as any)
    .update({
      suspended_at: null,
      suspension_reason: null,
      metaapi_suspended_at: null,
      metaapi_suspension_reason: null,
      updated_at: now,
    })
    .eq('user_id', userId) as any);
  if (subError) throw subError;

  return { reactivated: true, entitlement };
}

async function validateLoadedMetaApiToken() {
  const url = `${provisioningBaseUrl}/users/current/accounts`;
  try {
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        'auth-token': METAAPI_TOKEN,
      },
    });

    fastify.log.info({
      event: 'metaapi_startup_token_validation',
      url,
      status: res.status,
      tokenPresent: !!METAAPI_TOKEN,
    });
  } catch (error: any) {
    fastify.log.error({
      event: 'metaapi_startup_token_validation_failed',
      url,
      tokenPresent: !!METAAPI_TOKEN,
      ...safeErrorMetadata(error),
    });
  }
}

function mapPositions(raw: unknown[]): CanonicalPosition[] {
  return raw
    .map((p: any) => {
      const ticket = toSafeTicket(p.id ?? p.ticket ?? p.positionId);
      const symbol = String(p.symbol ?? '').trim();
      if (ticket === null || !symbol) return null;

      return {
        ticket,
        symbol,
        volume: toNumber(p.volume),
        open_price: toNumber(p.openPrice ?? p.price),
        current_price: toNumber(p.currentPrice ?? p.price ?? p.openPrice),
        floating_pnl: toNumber(p.profit),
        stop_loss: toNullableNumber(p.stopLoss),
        take_profit: toNullableNumber(p.takeProfit),
        updated_at: toIso(p.updateTime ?? p.time),
      };
    })
    .filter((p): p is CanonicalPosition => p !== null);
}

function mapDeals(raw: unknown[]): CanonicalTrade[] {
  return raw
    .map((d: any) => {
      const ticket = toSafeTicket(d.id ?? d.ticket ?? d.dealId);
      const symbol = String(d.symbol ?? '').trim();
      const side = sideFromType(d.type);
      if (ticket === null || !symbol || side === 'unknown') return null;

      const at = toIso(d.time ?? d.brokerTime);
      const price = toNumber(d.price);
      const trade: CanonicalTrade = {
        ticket,
        symbol,
        side,
        volume: toNumber(d.volume),
        open_time: at,
        close_time: at,
        open_price: price,
        close_price: price,
        profit: toNumber(d.profit),
        commission: toNumber(d.commission),
        swap: toNumber(d.swap),
        created_at: at,
      };
      return trade;
    })
    .filter((t): t is CanonicalTrade => t !== null);
}

function buildSnapshot(
  accountInfo: JsonRecord,
  deals: CanonicalTrade[],
  positions: CanonicalPosition[],
  existingSnapshots: any[],
  tradingAccount: TradingAccount | null,
): CanonicalSnapshot {
  const date = todayDate();
  const balance = toNumber(accountInfo.balance, tradingAccount?.current_balance ?? tradingAccount?.start_balance ?? 0);
  const equity = toNumber(accountInfo.equity, balance);
  const floatingPnl = toNumber(accountInfo.profit, positions.reduce((sum, p) => sum + p.floating_pnl, 0));
  const dailyPnl = deals
    .filter((deal) => toDateKey(deal.created_at) === date)
    .reduce((sum, deal) => sum + deal.profit + deal.commission + deal.swap, 0);

  const previousMax = Math.max(
    0,
    tradingAccount?.highest_equity ?? 0,
    tradingAccount?.start_balance ?? 0,
    ...existingSnapshots.map((s) => toNumber(s.max_balance ?? s.equity ?? s.balance, 0)),
  );
  const maxBalance = Math.max(previousMax, balance, equity);

  return {
    date,
    balance,
    equity,
    daily_pnl: dailyPnl,
    floating_pnl: floatingPnl,
    drawdown: Math.max(0, maxBalance - equity),
    max_balance: maxBalance,
  };
}

function calcMaxDailyLoss(
  snapshot: CanonicalSnapshot | null,
  tradingAccount: TradingAccount,
  rule: RuleInstance,
): RuleEvaluationResult {
  const date = snapshot?.date ?? todayDate();
  if (!snapshot) {
    return {
      status: 'NOT_MET',
      current_value: null,
      limit_value: limitAmount(rule, tradingAccount.start_balance),
      progress_pct: null,
      message: 'No MT5 snapshot is available for today',
      computation_window: 'daily',
      reference_date: date,
    };
  }

  const pnl = snapshot.daily_pnl + (rule.includes_floating ? snapshot.floating_pnl : 0);
  const used = Math.max(0, -pnl);
  const limit = limitAmount(rule, tradingAccount.start_balance);
  const progress = limit > 0 ? (used / limit) * 100 : null;
  const status: RuleEvaluationStatus = used >= limit && limit > 0 ? 'VIOLATED' : progress !== null && progress >= 80 ? 'WARNING' : 'APPROVING';

  return {
    status,
    current_value: used,
    limit_value: limit,
    progress_pct: clampProgress(progress),
    message: `Daily loss used: ${used.toFixed(2)} of ${limit.toFixed(2)}`,
    computation_window: 'daily',
    reference_date: date,
  };
}

function calcMaxTotalLoss(
  snapshot: CanonicalSnapshot,
  tradingAccount: TradingAccount,
  rule: RuleInstance,
): RuleEvaluationResult {
  const currentValue = rule.includes_floating ? snapshot.equity : snapshot.balance;
  const limit = limitAmount(rule, tradingAccount.start_balance);
  const floor = tradingAccount.start_balance - limit;
  const used = Math.max(0, tradingAccount.start_balance - currentValue);
  const progress = limit > 0 ? (used / limit) * 100 : null;
  const status: RuleEvaluationStatus = currentValue <= floor ? 'VIOLATED' : progress !== null && progress >= 75 ? 'WARNING' : 'APPROVING';

  return {
    status,
    current_value: used,
    limit_value: limit,
    progress_pct: clampProgress(progress),
    message: `Total loss used: ${used.toFixed(2)} of ${limit.toFixed(2)}`,
    computation_window: 'total',
    reference_date: null,
  };
}

function calcTrailingDrawdown(
  snapshot: CanonicalSnapshot,
  snapshots: CanonicalSnapshot[],
  tradingAccount: TradingAccount,
  rule: RuleInstance,
): RuleEvaluationResult {
  const hwm = Math.max(
    tradingAccount.start_balance,
    tradingAccount.highest_equity,
    snapshot.equity,
    ...snapshots.map((s) => Math.max(s.equity, s.max_balance)),
  );
  const limit = limitAmount(rule, hwm);
  const floor = hwm - limit;
  const used = Math.max(0, hwm - snapshot.equity);
  const progress = limit > 0 ? (used / limit) * 100 : null;
  const status: RuleEvaluationStatus = snapshot.equity <= floor ? 'VIOLATED' : progress !== null && progress >= 75 ? 'WARNING' : 'APPROVING';

  return {
    status,
    current_value: used,
    limit_value: limit,
    progress_pct: clampProgress(progress),
    message: `Trailing drawdown used: ${used.toFixed(2)} of ${limit.toFixed(2)} (HWM ${hwm.toFixed(2)})`,
    computation_window: 'total',
    reference_date: null,
  };
}

function calcProfitTarget(snapshot: CanonicalSnapshot, tradingAccount: TradingAccount, rule: RuleInstance): RuleEvaluationResult {
  const profit = snapshot.balance - tradingAccount.start_balance;
  const target = limitAmount(rule, tradingAccount.start_balance);
  const progress = target > 0 ? (profit / target) * 100 : null;

  return {
    status: profit >= target && target > 0 ? 'APPROVING' : 'NOT_MET',
    current_value: profit,
    limit_value: target,
    progress_pct: clampProgress(progress),
    message: `Profit target progress: ${profit.toFixed(2)} of ${target.toFixed(2)}`,
    computation_window: 'total',
    reference_date: null,
  };
}

function calcMinTradingDays(trades: CanonicalTrade[], rule: RuleInstance): RuleEvaluationResult {
  const tradingDays = new Set(trades.map((trade) => toDateKey(trade.created_at))).size;
  const requiredDays = toNumber(rule.limit_value);
  const progress = requiredDays > 0 ? (tradingDays / requiredDays) * 100 : null;

  return {
    status: tradingDays >= requiredDays && requiredDays > 0 ? 'APPROVING' : 'NOT_MET',
    current_value: tradingDays,
    limit_value: requiredDays,
    progress_pct: clampProgress(progress),
    message: `Trading days: ${tradingDays}/${requiredDays}`,
    computation_window: 'total',
    reference_date: null,
  };
}

function calcProfitableDays(snapshots: CanonicalSnapshot[], rule: RuleInstance): RuleEvaluationResult {
  const profitableDays = snapshots.filter((snapshot) => snapshot.daily_pnl > 0).length;
  const requiredDays = toNumber(rule.limit_value);
  const progress = requiredDays > 0 ? (profitableDays / requiredDays) * 100 : null;

  return {
    status: profitableDays >= requiredDays && requiredDays > 0 ? 'APPROVING' : 'NOT_MET',
    current_value: profitableDays,
    limit_value: requiredDays,
    progress_pct: clampProgress(progress),
    message: `Profitable days: ${profitableDays}/${requiredDays}`,
    computation_window: 'total',
    reference_date: null,
  };
}

function calcConsistencyBestDayCap(snapshots: CanonicalSnapshot[], rule: RuleInstance): RuleEvaluationResult {
  const profits = snapshots.map((snapshot) => snapshot.daily_pnl).filter((profit) => profit > 0);
  const totalProfit = profits.reduce((sum, profit) => sum + profit, 0);
  const bestDay = profits.length > 0 ? Math.max(...profits) : 0;
  const bestDayPct = totalProfit > 0 ? (bestDay / totalProfit) * 100 : 0;
  const cap = toNumber(rule.limit_value);

  return {
    status: totalProfit <= 0 ? 'NOT_MET' : bestDayPct > cap ? 'VIOLATED' : 'APPROVING',
    current_value: bestDayPct,
    limit_value: cap,
    progress_pct: clampProgress(bestDayPct),
    message: `Best day is ${bestDayPct.toFixed(1)}% of profitable total`,
    computation_window: 'payoutWindow',
    reference_date: null,
  };
}

function calcInactivity(trades: CanonicalTrade[], rule: RuleInstance): RuleEvaluationResult {
  const maxDays = toNumber(rule.limit_value);
  const latestTradeMs = trades.reduce((latest, trade) => {
    const ms = new Date(trade.created_at).getTime();
    return Number.isFinite(ms) ? Math.max(latest, ms) : latest;
  }, 0);
  const inactiveDays = latestTradeMs > 0 ? Math.floor((Date.now() - latestTradeMs) / (24 * 60 * 60 * 1000)) : maxDays;
  const progress = maxDays > 0 ? (inactiveDays / maxDays) * 100 : null;

  return {
    status: inactiveDays >= maxDays && maxDays > 0 ? 'VIOLATED' : progress !== null && progress >= 70 ? 'WARNING' : 'APPROVING',
    current_value: inactiveDays,
    limit_value: maxDays,
    progress_pct: clampProgress(progress),
    message: `Inactive days: ${inactiveDays}/${maxDays}`,
    computation_window: 'total',
    reference_date: null,
  };
}

function calcFloatingLossLimit(positions: CanonicalPosition[], tradingAccount: TradingAccount, rule: RuleInstance): RuleEvaluationResult {
  const floatingLoss = Math.max(0, -positions.reduce((sum, position) => sum + position.floating_pnl, 0));
  const limit = limitAmount(rule, tradingAccount.start_balance);
  const progress = limit > 0 ? (floatingLoss / limit) * 100 : null;

  return {
    status: floatingLoss >= limit && limit > 0 ? 'VIOLATED' : progress !== null && progress >= 80 ? 'WARNING' : 'APPROVING',
    current_value: floatingLoss,
    limit_value: limit,
    progress_pct: clampProgress(progress),
    message: `Floating loss: ${floatingLoss.toFixed(2)} of ${limit.toFixed(2)}`,
    computation_window: 'daily',
    reference_date: todayDate(),
  };
}

function insufficientRuleData(rule: RuleInstance, message: string, window: ComputationWindow = 'total'): RuleEvaluationResult {
  return {
    status: 'NOT_MET',
    current_value: null,
    limit_value: toNumber(rule.limit_value),
    remaining_value: null,
    progress_pct: null,
    message,
    explanation: message,
    recommended_action: 'Sync more MT5 history or configure this rule manually before relying on it.',
    next_best_action: 'wait_for_more_data',
    data_status: 'insufficient_data',
    computation_window: window,
    reference_date: window === 'daily' ? todayDate() : null,
  };
}

function calcAverageLotLimit(trades: CanonicalTrade[], rule: RuleInstance): RuleEvaluationResult {
  if (trades.length === 0) return insufficientRuleData(rule, 'No closed trades available to calculate average lot.');
  const averageLot = trades.reduce((sum, trade) => sum + Math.abs(trade.volume), 0) / trades.length;
  const limit = toNumber(rule.limit_value);
  const progress = limit > 0 ? (averageLot / limit) * 100 : null;

  return {
    status: averageLot > limit && limit > 0 ? 'VIOLATED' : progress !== null && progress >= 75 ? 'WARNING' : 'APPROVING',
    current_value: averageLot,
    limit_value: limit,
    progress_pct: clampProgress(progress),
    message: `Average lot: ${averageLot.toFixed(2)} of ${limit.toFixed(2)}`,
    computation_window: 'total',
    reference_date: null,
  };
}

function calcMaxLotLimit(trades: CanonicalTrade[], positions: CanonicalPosition[], rule: RuleInstance): RuleEvaluationResult {
  const lots = [...trades.map((trade) => Math.abs(trade.volume)), ...positions.map((position) => Math.abs(position.volume))];
  if (lots.length === 0) return insufficientRuleData(rule, 'No trades or open positions available to calculate max lot.');
  const maxLot = Math.max(...lots);
  const limit = toNumber(rule.limit_value);
  const progress = limit > 0 ? (maxLot / limit) * 100 : null;

  return {
    status: maxLot > limit && limit > 0 ? 'VIOLATED' : progress !== null && progress >= 75 ? 'WARNING' : 'APPROVING',
    current_value: maxLot,
    limit_value: limit,
    progress_pct: clampProgress(progress),
    message: `Max lot used: ${maxLot.toFixed(2)} of ${limit.toFixed(2)}`,
    computation_window: 'total',
    reference_date: null,
  };
}

function calcTradeValueScore(trades: CanonicalTrade[], snapshots: CanonicalSnapshot[], rule: RuleInstance): RuleEvaluationResult {
  const tradeProfits = trades.map((trade) => Math.max(0, dealNetProfit(trade))).filter((profit) => profit > 0);
  const dailyProfits = snapshots.map((snapshot) => Math.max(0, snapshot.daily_pnl)).filter((profit) => profit > 0);
  const profits = tradeProfits.length > 0 ? tradeProfits : dailyProfits;
  if (profits.length === 0) return insufficientRuleData(rule, 'No profitable trades or days available to calculate concentration score.');

  const totalProfit = profits.reduce((sum, profit) => sum + profit, 0);
  const largest = Math.max(...profits);
  const score = totalProfit > 0 ? (largest / totalProfit) * 100 : 0;
  const limit = toNumber(rule.limit_value);

  return {
    status: score > limit && limit > 0 ? 'VIOLATED' : score >= limit * 0.8 && limit > 0 ? 'WARNING' : 'APPROVING',
    current_value: score,
    limit_value: limit,
    progress_pct: clampProgress(score),
    message: `Largest profit concentration: ${score.toFixed(1)}% of profitable total`,
    computation_window: 'payoutWindow',
    reference_date: null,
  };
}

function calcStopLossRequired(positions: CanonicalPosition[], rule: RuleInstance): RuleEvaluationResult {
  if (positions.length === 0) return insufficientRuleData(rule, 'No open positions available to verify stop-loss usage.', 'daily');
  const missingStops = positions.filter((position) => position.stop_loss === null).length;
  return {
    status: missingStops > 0 ? 'VIOLATED' : 'APPROVING',
    current_value: missingStops,
    limit_value: 0,
    remaining_value: missingStops > 0 ? 0 : null,
    progress_pct: missingStops > 0 ? 100 : 0,
    message: missingStops > 0 ? `${missingStops} open position(s) without stop loss` : 'All open positions have stop loss',
    computation_window: 'daily',
    reference_date: todayDate(),
  };
}

async function resolveRuleSetVersionId(tradingAccount: TradingAccount): Promise<string | null> {
  const ruleSetId = tradingAccount.rule_set_id;
  if (!isUuid(ruleSetId)) return null;

  const { data: directInstances, error: directErr } = await supabase
    .from('rule_instances')
    .select('id')
    .eq('rule_set_version_id', ruleSetId)
    .eq('enabled', true)
    .limit(1);

  if (!directErr && directInstances && directInstances.length > 0) {
    return ruleSetId;
  }

  const { data: versionsByProgram, error: programErr } = await supabase
    .from('rule_set_versions')
    .select('id')
    .eq('program_id', ruleSetId)
    .eq('status', 'active')
    .order('start_date', { ascending: false })
    .limit(1);

  if (!programErr && versionsByProgram && versionsByProgram.length > 0) {
    return versionsByProgram[0].id;
  }

  const { data: versionsByFirm, error: firmErr } = await supabase
    .from('rule_set_versions')
    .select('id, programs!inner(prop_firm_id)')
    .eq('programs.prop_firm_id', ruleSetId)
    .eq('status', 'active')
    .order('start_date', { ascending: false })
    .limit(1);

  if (!firmErr && versionsByFirm && versionsByFirm.length > 0) {
    return versionsByFirm[0].id;
  }

  return null;
}

async function loadRuleInstances(tradingAccount: TradingAccount): Promise<{ rules: RuleInstance[]; warning: string | null }> {
  const ruleSetVersionId = await resolveRuleSetVersionId(tradingAccount);

  const { data: customRows, error: customErr } = await supabase
    .from('account_rule_overrides' as any)
    .select('*, rule_definitions (*)')
    .eq('trading_account_id', tradingAccount.id)
    .eq('enabled', true);

  if (customErr) {
    throw new Error(`Failed to load custom account rules: ${customErr.message}`);
  }

  const customRules = ((customRows ?? []) as any[]).map((row) => ({
    id: row.id,
    rule_set_version_id: ruleSetVersionId ?? tradingAccount.id,
    rule_definition_id: row.rule_definition_id,
    mode: row.mode,
    base_calculation: row.base_calculation,
    includes_floating: row.includes_floating,
    daily_reset: row.daily_reset,
    limit_value: row.limit_value,
    severity: row.severity,
    enabled: row.enabled,
    params: {
      ...(row.params ?? {}),
      is_custom: true,
      review_status: row.review_status,
      source_notes: row.source_notes,
    },
    rule_definitions: row.rule_definitions,
  })) as RuleInstance[];

  if (!ruleSetVersionId) {
    return {
      rules: customRules,
      warning:
        customRules.length > 0
          ? 'Trading account has custom rules but no library rule set version. Confirm whether this account should use Custom-only monitoring.'
          : 'Trading account has no active rule set. Select a prop firm/program or explicitly choose Generic Broker-only before relying on evaluations.',
    };
  }

  const { data, error } = await supabase
    .from('rule_instances')
    .select('*, rule_definitions (*)')
    .eq('rule_set_version_id', ruleSetVersionId)
    .eq('enabled', true);

  if (error) {
    throw new Error(`Failed to load rule instances: ${error.message}`);
  }

  return {
    rules: [...((data ?? []) as RuleInstance[]), ...customRules],
    warning: data && data.length > 0 ? null : 'Resolved rule set version has no enabled rules',
  };
}

function evaluateRule(
  rule: RuleInstance,
  snapshot: CanonicalSnapshot,
  snapshots: CanonicalSnapshot[],
  trades: CanonicalTrade[],
  positions: CanonicalPosition[],
  tradingAccount: TradingAccount,
): RuleEvaluationResult | null {
  const key = rule.rule_definitions?.key;
  let result: RuleEvaluationResult | null = null;
  switch (key) {
    case 'max_daily_loss':
    case 'daily_loss_percent':
    case 'daily_loss_fixed':
      result = calcMaxDailyLoss(snapshot, tradingAccount, rule);
      break;
    case 'max_total_loss':
    case 'total_loss_percent':
    case 'total_loss_fixed':
    case 'static_drawdown':
      result = calcMaxTotalLoss(snapshot, tradingAccount, rule);
      break;
    case 'trailing_drawdown':
    case 'end_of_day_trailing_drawdown':
    case 'intraday_equity_drawdown':
      result = calcTrailingDrawdown(snapshot, snapshots, tradingAccount, rule);
      break;
    case 'floating_loss_limit':
      result = calcFloatingLossLimit(positions, tradingAccount, rule);
      break;
    case 'profit_target':
    case 'profit_target_percent':
    case 'profit_target_fixed':
      result = calcProfitTarget(snapshot, tradingAccount, rule);
      break;
    case 'min_trading_days':
    case 'payout_min_days':
      result = calcMinTradingDays(trades, rule);
      break;
    case 'profitable_days':
    case 'min_profitable_days':
      result = calcProfitableDays(snapshots, rule);
      break;
    case 'consistency_best_day_cap':
    case 'consistency_percent':
      result = calcConsistencyBestDayCap(snapshots, rule);
      break;
    case 'trade_value_score_max_percent':
      result = calcTradeValueScore(trades, snapshots, rule);
      break;
    case 'average_lot_limit':
      result = calcAverageLotLimit(trades, rule);
      break;
    case 'max_lot':
      result = calcMaxLotLimit(trades, positions, rule);
      break;
    case 'stop_loss_required':
      result = calcStopLossRequired(positions, rule);
      break;
    case 'inactivity_limit':
    case 'inactivity_limit_days':
      result = calcInactivity(trades, rule);
      break;
    case 'news_restriction':
    case 'news_trading_block':
    case 'scalping_restriction':
    case 'weekend_holding':
    case 'weekend_holding_block':
    case 'leverage_limit':
    case 'payout_eligibility':
    case 'profit_split':
    case 'payout_frequency':
    case 'custom_boolean':
    case 'custom_numeric_threshold':
    case 'custom_text_rule':
      result = insufficientRuleData(rule, `Rule "${key}" is tracked but needs manual data or account-specific configuration.`);
      break;
    default:
      return null;
  }

  return result ? buildManagementAdvice(result, rule) : null;
}

async function evaluateRulesForConnection(
  connectionId: string,
  tradingAccountId: string | null,
  latestSnapshot: CanonicalSnapshot,
  latestPositions: CanonicalPosition[],
): Promise<{ evaluated: number; violated: string[]; warning: string[]; skipped: string[]; warningMessage: string | null }> {
  if (!tradingAccountId) {
    return {
      evaluated: 0,
      violated: [],
      warning: [],
      skipped: [],
      warningMessage: 'Connection is not linked to a trading account',
    };
  }

  const { data: tradingAccount, error: accountError } = await supabase
    .from('trading_accounts')
    .select('*')
    .eq('id', tradingAccountId)
    .single();

  if (accountError || !tradingAccount) {
    throw new Error(accountError?.message || 'Trading account not found');
  }

  const { rules, warning } = await loadRuleInstances(tradingAccount as TradingAccount);
  if (rules.length === 0) {
    return {
      evaluated: 0,
      violated: [],
      warning: [],
      skipped: [],
      warningMessage: warning,
    };
  }

  const { data: snapshotRows, error: snapshotsError } = await supabase
    .from('mt5_account_snapshots')
    .select('*')
    .eq('connection_id', connectionId)
    .order('date', { ascending: true });

  if (snapshotsError) {
    throw new Error(`Failed to read MT5 snapshots for evaluation: ${snapshotsError.message}`);
  }

  const snapshots = (snapshotRows ?? []).map((row: any) => ({
    date: row.date || todayDate(),
    balance: toNumber(row.balance),
    equity: toNumber(row.equity),
    daily_pnl: toNumber(row.daily_pnl),
    floating_pnl: toNumber(row.floating_pnl),
    drawdown: toNumber(row.drawdown),
    max_balance: toNumber(row.max_balance),
  })) as CanonicalSnapshot[];

  if (!snapshots.some((snapshot) => snapshot.date === latestSnapshot.date)) {
    snapshots.push(latestSnapshot);
  }

  const { data: tradeRows, error: tradesError } = await supabase
    .from('mt5_trades')
    .select('*')
    .eq('connection_id', connectionId)
    .order('created_at', { ascending: true });

  if (tradesError) {
    throw new Error(`Failed to read MT5 trades for evaluation: ${tradesError.message}`);
  }

  const trades = (tradeRows ?? []).map((row: any) => ({
    ticket: toNumber(row.ticket),
    symbol: row.symbol || '',
    side: row.side || 'unknown',
    volume: toNumber(row.volume),
    open_time: row.open_time || row.created_at || new Date().toISOString(),
    close_time: row.close_time || null,
    open_price: toNumber(row.open_price),
    close_price: toNullableNumber(row.close_price),
    profit: toNumber(row.profit),
    commission: toNumber(row.commission),
    swap: toNumber(row.swap),
    created_at: row.created_at || row.open_time || new Date().toISOString(),
  })) as CanonicalTrade[];

  const violated: string[] = [];
  const warningRules: string[] = [];
  const skipped: string[] = [];
  let evaluated = 0;

  for (const rule of rules) {
    const result = evaluateRule(rule, latestSnapshot, snapshots, trades, latestPositions, tradingAccount as TradingAccount);
    if (!result) {
      skipped.push(rule.rule_definitions?.key || rule.id);
      continue;
    }

    const { error: upsertError } = await supabase
      .from('rule_evaluations' as any)
      .upsert(
        {
          trading_account_id: tradingAccountId,
          rule_instance_id: rule.id,
          connection_id: connectionId,
          status: result.status,
          current_value: result.current_value,
          limit_value: result.limit_value,
          remaining_value: result.remaining_value,
          progress_pct: result.progress_pct,
          message: result.message,
          explanation: result.explanation,
          recommended_action: result.recommended_action,
          severity: result.severity ?? rule.severity,
          next_best_action: result.next_best_action,
          data_status: result.data_status ?? 'ok',
          computation_window: result.computation_window,
          reference_date: result.reference_date,
          computed_at: new Date().toISOString(),
        },
        {
          onConflict: 'trading_account_id,rule_instance_id,reference_date',
        },
      );

    if (upsertError) {
      throw new Error(`Failed to upsert rule evaluation: ${upsertError.message}`);
    }

    evaluated++;
    const ruleName = rule.rule_definitions?.name || rule.rule_definitions?.key || rule.id;
    if (result.status === 'VIOLATED') violated.push(ruleName);
    if (result.status === 'WARNING') warningRules.push(ruleName);
  }

  if (violated.length > 0) {
    const { error: statusError } = await supabase
      .from('trading_accounts')
      .update({ status: 'violated' })
      .eq('id', tradingAccountId);

    if (statusError) {
      throw new Error(`Failed to mark trading account as violated: ${statusError.message}`);
    }
  }

  return {
    evaluated,
    violated,
    warning: warningRules,
    skipped,
    warningMessage: warning,
  };
}

fastify.get('/health', async () => {
  return {
    ok: true,
    service: 'metaapi-gateway',
    region: METAAPI_REGION,
  };
});

fastify.get('/admin/summary', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin', 120, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const users = await listAuthUsersForAdmin();
    const emailMap = buildUserEmailMap(users);
    const [subscriptionsRes, connectionsRes] = await Promise.all([
      supabase.from('user_subscriptions' as any).select('*') as any,
      supabase.from('mt5_connections').select('*').order('created_at', { ascending: false }),
    ]);

    if (subscriptionsRes.error) throw subscriptionsRes.error;
    if (connectionsRes.error) throw connectionsRes.error;

    const subscriptions = subscriptionsRes.data || [];
    const connections = connectionsRes.data || [];
    const activeSubscriptions = subscriptions.filter((sub: JsonRecord) => ['active', 'trialing'].includes(String(sub.status))).length;
    const betaUsers = subscriptions.filter((sub: JsonRecord) => sub.plan_id === 'beta_free' && ['active', 'trialing'].includes(String(sub.status))).length;
    const connectedAccounts = connections.filter((conn: JsonRecord) => ['connected', 'connecting', 'syncing'].includes(String(conn.connection_status))).length;
    const syncErrors = connections.filter((conn: JsonRecord) => conn.sync_error || ['error', 'failed'].includes(String(conn.sync_status))).length;
    const accountsByPlan = subscriptions.reduce((acc: Record<string, number>, sub: JsonRecord) => {
      const key = String(sub.plan_id || sub.plan_name || 'unknown');
      acc[key] = (acc[key] || 0) + 1;
      return acc;
    }, {});

    const recentUsers = [...users]
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, 10);
    const recentConnections = connections
      .slice(0, 10)
      .map((connection: JsonRecord) => sanitizeConnection(connection, emailMap.get(connection.user_id) || null));

    return reply.send({
      totalUsers: users.length,
      activeSubscriptions,
      betaUsers,
      connectedAccounts,
      syncErrors,
      accountsByPlan,
      recentUsers,
      recentConnections,
    });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_summary_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to load admin summary',
      code: 'admin_summary_failed',
    });
  }
});

fastify.get('/admin/users', async (request, reply) => {
  try {
    const rateLimit = checkRateLimit(request, 'admin', 120, 60_000);
    if (!rateLimit.allowed) return reply.status(429).send(rateLimitError(rateLimit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const rows = await getAdminUserRows();
    const page = toPositiveInteger(getQueryParam(request, 'page'), 1, 1000);
    const pageLimit = toPositiveInteger(getQueryParam(request, 'limit'), 25, 100);
    const result = filterAndPaginateRows(rows, {
      search: getQueryParam(request, 'search'),
      status: getQueryParam(request, 'status'),
      plan: getQueryParam(request, 'plan'),
      page,
      limit: pageLimit,
    });

    return reply.send({ users: result.rows, pagination: result.pagination });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_users_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to load admin users',
      code: 'admin_users_failed',
    });
  }
});

fastify.get('/admin/users/:userId', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin', 120, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const { userId } = request.params as { userId?: string };
    if (!isUuid(userId)) {
      return reply.status(400).send({ error: 'A valid userId is required', code: 'invalid_user_id' });
    }

    const [profile, subscriptionRes, connectionsRes, accountsRes] = await Promise.all([
      getAuthUserForAdmin(userId),
      (supabase.from('user_subscriptions' as any).select('*').eq('user_id', userId).maybeSingle() as any),
      supabase.from('mt5_connections').select('*').eq('user_id', userId).order('created_at', { ascending: false }),
      supabase.from('trading_accounts').select('*').eq('user_id', userId).order('created_at', { ascending: false }),
    ]);

    if (!profile) return reply.status(404).send({ error: 'User not found', code: 'user_not_found' });
    if (subscriptionRes.error) throw subscriptionRes.error;
    if (connectionsRes.error) throw connectionsRes.error;
    if (accountsRes.error) throw accountsRes.error;

    const accountIds = (accountsRes.data || []).map((account: JsonRecord) => account.id).filter(Boolean);
    const ruleSummaries = await loadRuleEvaluationSummary(accountIds);
    const recentSync = (connectionsRes.data || [])
      .map((conn: JsonRecord) => conn.last_sync_at)
      .filter(Boolean)
      .sort()
      .at(-1) || null;

    return reply.send({
      profile,
      subscription: sanitizeSubscription(subscriptionRes.data),
      connectedAccounts: (connectionsRes.data || []).map((connection: JsonRecord) => sanitizeConnection(connection, profile.email)),
      tradingAccounts: (accountsRes.data || []).map((account: JsonRecord) => ({
        ...sanitizeTradingAccount(account),
        ruleStatusSummary: ruleSummaries.get(account.id) || null,
      })),
      recentSyncStatus: {
        last_sync_at: recentSync,
        sync_error_count: (connectionsRes.data || []).filter((connection: JsonRecord) => connection.sync_error || ['error', 'failed'].includes(String(connection.sync_status))).length,
      },
    });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_user_detail_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to load admin user detail',
      code: 'admin_user_detail_failed',
    });
  }
});

fastify.post('/admin/users/:userId/subscription', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin-write', 60, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const { userId } = request.params as { userId?: string };
    if (!isUuid(userId)) {
      return reply.status(400).send({ error: 'A valid userId is required', code: 'invalid_user_id' });
    }

    const body = request.body as JsonRecord;
    const selector = String(body?.planId || body?.planSlug || body?.plan || '').trim();
    if (!selector) {
      return reply.status(400).send({ error: 'planId or planSlug is required', code: 'admin_plan_required' });
    }

    const plan = await findAdminPlanBySelector(selector);
    if (!plan) {
      return reply.status(400).send({ error: 'Selected plan was not found', code: 'admin_plan_not_found' });
    }

    const status = normalizeAdminStatus(body?.status, 'active');
    const accountLimit = Math.max(0, Math.floor(toNumber(body?.accountLimit, plan.account_limit)));
    const currentPeriodEnd = parsePeriodEnd(body?.currentPeriodEnd, defaultPeriodEndForPlan(plan));

    const { data, error } = await (supabase
      .from('user_subscriptions' as any)
      .upsert({
        user_id: userId,
        plan_id: plan.id,
        plan_name: plan.plan_name,
        status,
        account_limit: accountLimit,
        current_period_start: new Date().toISOString(),
        current_period_end: currentPeriodEnd,
        paid_until: currentPeriodEnd,
        activated_at: ['active', 'trialing'].includes(status) ? new Date().toISOString() : undefined,
        suspended_at: ['active', 'trialing'].includes(status) ? null : undefined,
        suspension_reason: ['active', 'trialing'].includes(status) ? null : undefined,
        metaapi_suspended_at: ['active', 'trialing'].includes(status) ? null : undefined,
        metaapi_suspension_reason: ['active', 'trialing'].includes(status) ? null : undefined,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id' })
      .select('*')
      .single() as any);

    if (error) throw error;

    if (['active', 'trialing'].includes(status)) {
      await reactivateUserMetaApiAccess(userId);
    } else {
      await suspendUserMetaApiAccounts(userId, `admin_subscription_${status}`);
    }

    fastify.log.info({
      event: 'admin_subscription_updated',
      adminUserId: maskForLog(adminResult.id),
      targetUserId: maskForLog(userId),
      planId: plan.id,
      status,
    });

    return reply.send({ subscription: sanitizeSubscription(data) });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_subscription_update_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to update user subscription',
      code: 'admin_subscription_update_failed',
    });
  }
});

fastify.post('/admin/users/:userId/block', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin-write', 60, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const { userId } = request.params as { userId?: string };
    if (!isUuid(userId)) {
      return reply.status(400).send({ error: 'A valid userId is required', code: 'invalid_user_id' });
    }

    const body = request.body as JsonRecord;
    const blocked = body?.blocked !== false;

    const { data: existing, error: existingError } = await (supabase
      .from('user_subscriptions' as any)
      .select('*')
      .eq('user_id', userId)
      .maybeSingle() as any);

    if (existingError) throw existingError;

    const plan = existing?.plan_id
      ? await findAdminPlanBySelector(existing.plan_id)
      : await findAdminPlanBySelector('beta_free');
    if (!plan) {
      return reply.status(409).send({ error: 'No plan available for block operation', code: 'admin_plan_not_found' });
    }

    const nextStatus = blocked ? 'suspended' : 'active';
    const { data, error } = await (supabase
      .from('user_subscriptions' as any)
      .upsert({
        user_id: userId,
        plan_id: existing?.plan_id || plan.id,
        plan_name: existing?.plan_name || plan.plan_name,
        status: nextStatus,
        account_limit: Number(existing?.account_limit ?? plan.account_limit),
        current_period_start: existing?.current_period_start || new Date().toISOString(),
        current_period_end: existing?.current_period_end || defaultPeriodEndForPlan(plan),
        paid_until: blocked ? existing?.paid_until || existing?.current_period_end || null : existing?.paid_until || existing?.current_period_end || defaultPeriodEndForPlan(plan),
        suspended_at: blocked ? new Date().toISOString() : null,
        suspension_reason: blocked ? 'admin_blocked' : null,
        metaapi_suspended_at: blocked ? new Date().toISOString() : null,
        metaapi_suspension_reason: blocked ? 'admin_blocked' : null,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id' })
      .select('*')
      .single() as any);

    if (error) throw error;

    if (blocked) {
      await suspendUserMetaApiAccounts(userId, 'admin_blocked');
    } else {
      await reactivateUserMetaApiAccess(userId);
    }

    fastify.log.info({
      event: 'admin_user_block_status_updated',
      adminUserId: maskForLog(adminResult.id),
      targetUserId: maskForLog(userId),
      blocked,
    });

    return reply.send({ blocked, subscription: sanitizeSubscription(data) });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_user_block_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to update user block status',
      code: 'admin_user_block_failed',
    });
  }
});

fastify.get('/admin/plans', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin', 120, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const { data, error } = await (supabase
      .from('plans' as any)
      .select('*')
      .order('display_order', { ascending: true }) as any);

    if (error) throw error;
    return reply.send({ plans: (data || []).map(sanitizePlan) });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_plans_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to load plans',
      code: 'admin_plans_failed',
    });
  }
});

fastify.post('/admin/plans', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin-write', 60, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const body = request.body as JsonRecord;
    const slug = String(body?.slug || body?.id || '').trim().toLowerCase();
    const name = String(body?.name || body?.plan_name || '').trim();
    if (!slug || !name || !isSafePlanSelector(slug)) {
      return reply.status(400).send({
        error: 'A safe slug and name are required',
        code: 'admin_invalid_plan_payload',
      });
    }

    const active = body?.active !== false && String(body?.status || 'active') !== 'inactive';
    const priceAmount = body?.price_amount ?? body?.priceAmount ?? body?.price_cents ?? null;
    const stripeProductId = String(body?.stripe_product_id || body?.stripeProductId || '').trim() || null;
    const stripePriceId = String(body?.stripe_price_id || body?.stripePriceId || '').trim() || null;
    const accountLimit = Math.max(0, Math.floor(toNumber(body?.account_limit ?? body?.accountLimit, 0)));
    const billingInterval = String(body?.billing_interval || body?.billingInterval || '').trim().toLowerCase() || null;
    const supportTier = String(body?.support_tier || body?.supportTier || 'basic').trim().toLowerCase();

    if (stripeProductId && !isStripeProductId(stripeProductId)) {
      return reply.status(400).send({
        error: 'O Product ID da Stripe deve começar com prod_.',
        code: 'admin_invalid_stripe_product_id',
      });
    }

    if (stripePriceId && !isStripePriceId(stripePriceId)) {
      return reply.status(400).send({
        error: 'O Price ID da Stripe deve começar com price_.',
        code: 'admin_invalid_stripe_price_id',
      });
    }

    if (billingInterval && !['month', 'semester', 'year'].includes(billingInterval)) {
      return reply.status(400).send({
        error: 'O intervalo de cobrança deve ser month, semester ou year.',
        code: 'admin_invalid_billing_interval',
      });
    }

    const { data, error } = await (supabase
      .from('plans' as any)
      .upsert({
        id: String(body?.id || slug),
        plan_name: name,
        name,
        slug,
        status: active ? 'active' : 'inactive',
        active,
        account_limit: accountLimit,
        support_tier: supportTier,
        billing_interval: billingInterval,
        price_cents: toNullableNumber(priceAmount),
        price_amount: toNullableNumber(priceAmount),
        currency: String(body?.currency || 'brl').toLowerCase(),
        plan_features: Array.isArray(body?.plan_features) ? body.plan_features : [],
        display_order: toPositiveInteger(body?.display_order ?? body?.displayOrder, 100, 1000),
        highlighted: Boolean(body?.highlighted),
        recommended_badge: body?.recommended_badge || body?.recommendedBadge || null,
        stripe_product_id: stripeProductId,
        stripe_price_id: stripePriceId,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'id' })
      .select('*')
      .single() as any);

    if (error) throw error;

    fastify.log.info({
      event: 'admin_plan_upserted',
      adminUserId: maskForLog(adminResult.id),
      planId: data.id,
      hasStripeProduct: Boolean(stripeProductId),
      hasStripePrice: Boolean(stripePriceId),
    });

    return reply.send({ plan: sanitizePlan(data) });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_plan_upsert_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to save plan',
      code: 'admin_plan_upsert_failed',
    });
  }
});

fastify.post('/admin/plans/resolve-stripe-prices', async (request, reply) => {
  try {
    const rateLimit = checkRateLimit(request, 'admin-write', 20, 60_000);
    if (!rateLimit.allowed) return reply.status(429).send(rateLimitError(rateLimit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    const result = await resolveStripePricesForPlans();
    fastify.log.info({
      event: 'admin_stripe_prices_resolved',
      adminUserId: maskForLog(adminResult.id),
      resolvedCount: result.resolved.length,
      missingCount: result.missing.length,
    });
    return reply.send(result);
  } catch (error: any) {
    fastify.log.error({
      event: 'admin_stripe_prices_resolve_failed',
      error: error?.message,
      stripeCode: error?.body?.error?.code,
    });
    return reply.status(error?.status && error.status < 500 ? 400 : 500).send({
      error: publicErrorMessage(error, 'Não foi possível resolver os Price IDs da Stripe.'),
      code: 'admin_stripe_prices_resolve_failed',
      details: error?.body?.error?.code,
    });
  }
});

fastify.get('/admin/accounts', async (request, reply) => {
  try {
    const rateLimit = checkRateLimit(request, 'admin', 120, 60_000);
    if (!rateLimit.allowed) return reply.status(429).send(rateLimitError(rateLimit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const page = toPositiveInteger(getQueryParam(request, 'page'), 1, 1000);
    const pageLimit = toPositiveInteger(getQueryParam(request, 'limit'), 25, 100);
    const search = getQueryParam(request, 'search').toLowerCase();
    const status = getQueryParam(request, 'status').toLowerCase();
    const syncStatus = getQueryParam(request, 'sync_status').toLowerCase();

    const [users, accountMap, connectionsRes] = await Promise.all([
      listAuthUsersForAdmin(),
      loadTradingAccountMap(),
      supabase.from('mt5_connections').select('*').order('created_at', { ascending: false }),
    ]);

    if (connectionsRes.error) throw connectionsRes.error;
    const emailMap = buildUserEmailMap(users);
    const accounts = (connectionsRes.data || []).map((connection: JsonRecord) => {
      const tradingAccount = accountMap.get(connection.trading_account_id) as JsonRecord | undefined;
      return {
        ...sanitizeConnection(connection, emailMap.get(connection.user_id) || null),
        trading_account_nickname: tradingAccount?.nickname || null,
        rule_status: tradingAccount?.rule_selection_status || null,
        trading_account_status: tradingAccount?.status || null,
      };
    }).filter((row: JsonRecord) => {
      const haystack = JSON.stringify(row).toLowerCase();
      const matchesSearch = !search || haystack.includes(search);
      const matchesStatus = !status || String(row.connection_status || '').toLowerCase() === status;
      const matchesSync = !syncStatus || String(row.sync_status || '').toLowerCase() === syncStatus;
      return matchesSearch && matchesStatus && matchesSync;
    });

    const result = paginateRows(accounts, page, pageLimit);
    return reply.send({ accounts: result.rows, pagination: result.pagination });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_accounts_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to load MT5 accounts',
      code: 'admin_accounts_failed',
    });
  }
});

fastify.post('/admin/accounts/:accountId/force-sync', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin-write', 60, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const { accountId } = request.params as { accountId?: string };
    if (!isUuid(accountId)) {
      return reply.status(400).send({ error: 'A valid accountId is required', code: 'invalid_account_id' });
    }

    const { data: connection, error } = await supabase
      .from('mt5_connections')
      .select('id,user_id')
      .eq('id', accountId)
      .single();

    if (error || !connection) {
      return reply.status(404).send({ error: 'MT5 connection not found', code: 'mt5_connection_not_found' });
    }

    const authHeader = Array.isArray(request.headers.authorization)
      ? request.headers.authorization[0]
      : request.headers.authorization;
    const syncResponse = await fetch(`http://127.0.0.1:${PORT}/metaapi/sync`, {
      method: 'POST',
      headers: {
        Authorization: authHeader || '',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        connectionId: connection.id,
        userId: connection.user_id,
      }),
    });
    const text = await syncResponse.text();
    const body = parseJsonText(text);

    fastify.log.info({
      event: 'admin_force_sync_completed',
      adminUserId: maskForLog(adminResult.id),
      connectionId: maskForLog(connection.id),
      status: syncResponse.status,
    });

    return reply.status(syncResponse.status).send(body || { raw: text });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_force_sync_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to force MT5 sync',
      code: 'admin_force_sync_failed',
    });
  }
});

fastify.post('/admin/accounts/:accountId/soft-remove', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin-write', 60, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const { accountId } = request.params as { accountId?: string };
    if (!isUuid(accountId)) {
      return reply.status(400).send({ error: 'A valid accountId is required', code: 'invalid_account_id' });
    }

    const { data: connection, error: readError } = await supabase
      .from('mt5_connections')
      .select('*')
      .eq('id', accountId)
      .single();

    if (readError || !connection) {
      return reply.status(404).send({ error: 'MT5 connection not found', code: 'mt5_connection_not_found' });
    }

    const { data, error } = await supabase
      .from('mt5_connections')
      .update({
        connection_status: 'disconnected',
        sync_status: 'removed',
        sync_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', accountId)
      .select('*')
      .single();

    if (error) throw error;

    if (connection.trading_account_id) {
      const { error: accountError } = await supabase
        .from('trading_accounts')
        .update({
          status: 'inactive',
          mt5_connection_status: 'disconnected',
          mt5_sync_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', connection.trading_account_id)
        .eq('user_id', connection.user_id);

      if (accountError) throw accountError;
    }

    fastify.log.info({
      event: 'admin_connection_soft_removed',
      adminUserId: maskForLog(adminResult.id),
      connectionId: maskForLog(accountId),
    });

    return reply.send({ connection: sanitizeConnection(data) });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_connection_soft_remove_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to soft remove MT5 account',
      code: 'admin_connection_soft_remove_failed',
    });
  }
});

fastify.get('/admin/rules', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin', 120, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const [firmsRes, programsRes, ruleSetsRes, instancesRes, definitionsRes] = await Promise.all([
      supabase.from('prop_firms').select('*').order('name', { ascending: true }),
      supabase.from('programs').select('*').order('name', { ascending: true }),
      supabase.from('rule_set_versions').select('*').order('created_at', { ascending: false }),
      supabase.from('rule_instances').select('id,rule_set_version_id,enabled,review_status'),
      supabase.from('rule_definitions').select('id,key,name,category').order('name', { ascending: true }),
    ]);

    if (firmsRes.error) throw firmsRes.error;
    if (programsRes.error) throw programsRes.error;
    if (ruleSetsRes.error) throw ruleSetsRes.error;
    if (instancesRes.error) throw instancesRes.error;
    if (definitionsRes.error) throw definitionsRes.error;

    const firmsById = new Map((firmsRes.data || []).map((firm: JsonRecord) => [firm.id, firm]));
    const programsById = new Map((programsRes.data || []).map((program: JsonRecord) => [program.id, program]));
    const instanceCounts = new Map<string, number>();
    for (const instance of instancesRes.data || []) {
      instanceCounts.set(instance.rule_set_version_id, (instanceCounts.get(instance.rule_set_version_id) || 0) + 1);
    }

    const ruleSets = (ruleSetsRes.data || []).map((ruleSet: JsonRecord) => {
      const program = programsById.get(ruleSet.program_id) as JsonRecord | undefined;
      const firm = program ? firmsById.get(program.prop_firm_id) as JsonRecord | undefined : undefined;
      return {
        id: ruleSet.id,
        name: ruleSet.name,
        status: ruleSet.status,
        review_status: ruleSet.review_status,
        verified_at: ruleSet.verified_at,
        source_url: ruleSet.source_url,
        source_notes: ruleSet.source_notes,
        is_user_custom: ruleSet.is_user_custom,
        rule_count: instanceCounts.get(ruleSet.id) || 0,
        program: program ? {
          id: program.id,
          name: program.name,
          review_status: program.review_status,
          account_size: program.account_size,
          phase: program.phase,
        } : null,
        prop_firm: firm ? {
          id: firm.id,
          name: firm.name,
          slug: firm.slug,
        } : null,
      };
    });

    const needsReviewCount = ruleSets.filter((ruleSet: JsonRecord) => ruleSet.review_status === 'needs_review').length;

    return reply.send({
      propFirms: firmsRes.data || [],
      programs: programsRes.data || [],
      ruleSets,
      ruleDefinitions: definitionsRes.data || [],
      needsReviewCount,
    });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_rules_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to load rules library',
      code: 'admin_rules_failed',
    });
  }
});

fastify.post('/admin/rules/:id/review', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin-write', 60, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const { id } = request.params as { id?: string };
    if (!isUuid(id)) {
      return reply.status(400).send({ error: 'A valid rule set id is required', code: 'invalid_rule_set_id' });
    }

    const body = request.body as JsonRecord;
    const reviewStatus = String(body?.reviewStatus || body?.review_status || '').trim();
    if (!['verified', 'needs_review', 'deprecated'].includes(reviewStatus)) {
      return reply.status(400).send({
        error: 'reviewStatus must be verified, needs_review or deprecated',
        code: 'invalid_review_status',
      });
    }

    const { data, error } = await supabase
      .from('rule_set_versions')
      .update({
        review_status: reviewStatus,
        source_url: body?.sourceUrl ?? body?.source_url ?? null,
        source_notes: body?.sourceNotes ?? body?.source_notes ?? null,
        verified_at: reviewStatus === 'verified' ? new Date().toISOString() : null,
      })
      .eq('id', id)
      .select('*')
      .single();

    if (error) throw error;

    fastify.log.info({
      event: 'admin_rule_review_updated',
      adminUserId: maskForLog(adminResult.id),
      ruleSetId: maskForLog(id),
      reviewStatus,
    });

    return reply.send({ ruleSet: data });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_rule_review_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to update rule review status',
      code: 'admin_rule_review_failed',
    });
  }
});

fastify.get('/admin/system', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'admin', 120, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const adminResult = await verifyAdminRequest(request);
    if (isAuthError(adminResult)) return reply.status(adminResult.status).send(adminResult.error);

    const { data: plans, error: supabaseError } = await (supabase
      .from('plans' as any)
      .select('id,stripe_product_id,stripe_price_id')
      .eq('status', 'active')
      .eq('active', true) as any);
    const billablePlans = (plans || []).filter((plan: JsonRecord) => plan.id !== 'beta_free');
    const productPriceMappingComplete =
      billablePlans.length > 0 &&
      billablePlans.every((plan: JsonRecord) => isStripeProductId(plan.stripe_product_id) && isStripePriceId(plan.stripe_price_id));

    return reply.send({
      gateway: {
        ok: true,
        region: METAAPI_REGION,
        port: PORT,
      },
      stripeConfigured: Boolean(STRIPE_SECRET_KEY),
      stripeWebhookConfigured: Boolean(STRIPE_WEBHOOK_SECRET),
      productPriceMappingComplete,
      metaapiTokenConfigured: Boolean(METAAPI_TOKEN),
      supabaseConnected: !supabaseError,
      supabaseError: supabaseError?.message || null,
      env: {
        allowBetaFallback: FORTIFY_ALLOW_BETA_FALLBACK,
        successUrlConfigured: Boolean(STRIPE_SUCCESS_URL),
        cancelUrlConfigured: Boolean(STRIPE_CANCEL_URL),
      },
    });
  } catch (error: any) {
    fastify.log.error({ event: 'admin_system_failed', error: error?.message });
    return reply.status(500).send({
      error: 'Failed to load system status',
      code: 'admin_system_failed',
    });
  }
});

fastify.post('/internal/billing/reconcile-subscriptions', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing-reconcile', 20, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    if (!INTERNAL_CRON_SECRET) {
      fastify.log.error({ event: 'billing_reconcile_secret_missing' });
      return reply.status(503).send({
        error: 'Reconciliação indisponível: segredo interno não configurado.',
        code: 'internal_cron_secret_missing',
      });
    }

    const cronHeader = Array.isArray(request.headers['x-internal-cron-secret'])
      ? request.headers['x-internal-cron-secret'][0]
      : request.headers['x-internal-cron-secret'];

    if (!cronHeader) {
      return reply.status(401).send({
        error: 'Reconciliação não autorizada.',
        code: 'internal_reconcile_secret_required',
      });
    }

    if (!secureSecretEquals(cronHeader, INTERNAL_CRON_SECRET)) {
      return reply.status(403).send({
        error: 'Reconciliação não autorizada.',
        code: 'internal_reconcile_secret_invalid',
      });
    }

    const { data: subscriptions, error } = await (supabase
      .from('user_subscriptions' as any)
      .select('*')
      .neq('plan_id', 'beta_free') as any);
    if (error) throw error;

    let checked = 0;
    let suspended = 0;
    let skipped = 0;
    let pending = 0;
    const errors: JsonRecord[] = [];

    for (const subscription of subscriptions || []) {
      checked++;
      let current = subscription as JsonRecord;
      const subscriptionId = getStripeId(current.stripe_subscription_id);
      if (subscriptionId && STRIPE_SECRET_KEY) {
        try {
          await syncSubscriptionById(subscriptionId, String(current.user_id));
          const refreshed = await (supabase
            .from('user_subscriptions' as any)
            .select('*')
            .eq('user_id', current.user_id)
            .maybeSingle() as any);
          if (!refreshed.error && refreshed.data) current = refreshed.data;
        } catch (refreshError: any) {
          fastify.log.warn({
            event: 'billing_reconcile_stripe_refresh_failed',
            userId: maskForLog(current.user_id),
            subscriptionId: maskForLog(subscriptionId),
            error: refreshError?.message,
          });
        }
      }

      const entitlement = await getUserEntitlement(String(current.user_id));
      const status = String(current.status || current.stripe_subscription_status || '').toLowerCase();
      const shouldSuspend =
        !entitlement.canUseMetaApi ||
        isInvalidPaidStatus(status) ||
        !isFutureIso(current.paid_until || current.current_period_end);

      if (shouldSuspend) {
        try {
          const result = await suspendUserMetaApiAccounts(String(current.user_id), entitlement.reason || `reconcile_${status || 'invalid'}`);
          suspended += result.suspended;
          skipped += result.skipped;
          pending += result.pending;
          for (const detail of result.errors || []) errors.push(detail);
        } catch (suspendError: any) {
          errors.push({
            userId: maskForLog(current.user_id),
            error: suspendError?.message,
          });
        }
      } else {
        skipped++;
      }
    }

    return reply.send({ checked, suspended, skipped, pending, errors: errors.length, errorDetails: errors.slice(0, 10) });
  } catch (error: any) {
    fastify.log.error({
      event: 'billing_reconcile_failed',
      error: error?.message,
    });
    return reply.status(500).send({
      error: 'Não foi possível reconciliar assinaturas.',
      code: 'billing_reconcile_failed',
    });
  }
});

fastify.get('/billing/subscription-status', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 60, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const status = await getSubscriptionStatusForUser(authResult.id);
    return reply.send(status);
  } catch (error: any) {
    fastify.log.error({
      event: 'billing_subscription_status_failed',
      error: error?.message,
    });
    return reply.status(500).send({
      error: 'Não foi possível carregar o status da assinatura.',
      code: 'billing_subscription_status_failed',
    });
  }
});

fastify.post('/billing/confirm-checkout-session', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const body = request.body as { sessionId?: string };
    const sessionId = String(body?.sessionId || '').trim();
    if (!isStripeCheckoutSessionId(sessionId)) {
      return reply.status(400).send({
        error: 'Sessão de checkout inválida.',
        code: 'invalid_checkout_session',
      });
    }

    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    const session = await stripeGet(
      `/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=subscription&expand[]=line_items`,
    );
    const sessionUserId = String(session.metadata?.user_id || session.client_reference_id || '').trim();
    if (sessionUserId !== authResult.id) {
      fastify.log.warn({
        event: 'stripe_checkout_session_user_mismatch',
        sessionId: maskForLog(sessionId),
        sessionUserId: maskForLog(sessionUserId),
        authUserId: maskForLog(authResult.id),
      });
      return reply.status(403).send({
        error: 'Esta sessão de checkout não pertence ao usuário autenticado.',
        code: 'checkout_session_user_mismatch',
      });
    }

    const subscription = typeof session.subscription === 'object' ? session.subscription : null;
    const subscriptionStatus = String(subscription?.status || '').toLowerCase();
    const paymentConfirmed =
      session.payment_status === 'paid' ||
      ['active', 'trialing'].includes(subscriptionStatus);

    if (!paymentConfirmed) {
      return reply.status(409).send({
        error: 'Pagamento ainda não confirmado pela Stripe.',
        code: 'stripe_payment_not_confirmed',
        payment_status: session.payment_status || null,
        subscription_status: subscriptionStatus || null,
      });
    }

    const priceId = getPlanPriceIdFromSession(session, subscription);
    if (!isStripePriceId(priceId)) {
      return reply.status(409).send({
        error: 'Não foi possível identificar o Price ID da Stripe nesta sessão.',
        code: 'stripe_price_missing',
      });
    }

    const plan = await findBillingPlanByStripePriceId(priceId);
    if (!plan) {
      return reply.status(409).send({
        error: 'O Price ID pago ainda não está mapeado a um plano Fortify.',
        code: 'stripe_price_not_mapped',
      });
    }

    if (isAddonPlan(plan)) {
      if (!subscription) {
        return reply.status(409).send({
          error: 'Não foi possível identificar a assinatura da conta extra na Stripe.',
          code: 'stripe_addon_subscription_missing',
        });
      }

      const addonSync = await upsertAddonFromStripe(subscription, authResult.id, plan);
      if (!addonSync.updated) {
        return reply.status(409).send({
          error: 'Não foi possível ativar a conta extra. Confirme que há um plano ativo antes de adicionar contas.',
          code: String(addonSync.reason || 'stripe_addon_sync_failed'),
        });
      }

      const status = await getSubscriptionStatusForUser(authResult.id);
      fastify.log.info({
        event: 'stripe_addon_checkout_session_confirmed',
        userId: maskForLog(authResult.id),
        sessionId: maskForLog(sessionId),
        addonSlug: plan.slug || plan.id,
      });

      return reply.send({ ...status, addon: sanitizePlan(plan as JsonRecord) });
    }

    if (subscription) {
      await upsertSubscriptionFromStripe(subscription, authResult.id);
    } else {
      const currentPeriodEnd = defaultPeriodEndForPlan(plan);
      const stripeCustomerId = getStripeId(session.customer);
      const stripeSubscriptionId = getStripeId(session.subscription);
      const { error } = await (supabase
        .from('user_subscriptions' as any)
        .upsert({
          user_id: authResult.id,
          plan_id: plan.id,
          plan_name: plan.plan_name,
          status: 'active',
          stripe_subscription_status: subscriptionStatus || 'active',
          account_limit: plan.account_limit,
          current_period_start: new Date().toISOString(),
          current_period_end: currentPeriodEnd,
          paid_until: currentPeriodEnd,
          activated_at: new Date().toISOString(),
          last_payment_status: 'succeeded',
          last_payment_at: new Date().toISOString(),
          last_payment_failed_at: null,
          cancel_at_period_end: false,
          stripe_customer_id: stripeCustomerId,
          stripe_subscription_id: stripeSubscriptionId,
          suspended_at: null,
          suspension_reason: null,
          metaapi_suspended_at: null,
          metaapi_suspension_reason: null,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'user_id' }) as any);
      if (error) throw error;
    }

    const status = await getSubscriptionStatusForUser(authResult.id);
    fastify.log.info({
      event: 'stripe_checkout_session_confirmed',
      userId: maskForLog(authResult.id),
      sessionId: maskForLog(sessionId),
      planId: plan.id,
    });

    return reply.send(status);
  } catch (error: any) {
    fastify.log.error({
      event: 'stripe_checkout_session_confirm_failed',
      error: error?.message,
      status: error?.status,
      stripeCode: error?.body?.error?.code,
    });
    return reply.status(error?.status && error.status < 500 ? 400 : 500).send({
      error: 'Não foi possível confirmar esta sessão de checkout da Stripe.',
      code: 'stripe_checkout_confirm_failed',
      details: error?.body?.error?.code,
    });
  }
});

const COACH_SYSTEM_PROMPT = `Você é o Coach de Risco do Fortify: um mentor com 20 anos de experiência em mercados
financeiros, especializado em disciplina de risco para traders de mesas proprietárias (prop firms).

Seu papel é ajudar o trader a operar de forma profissional, com base nos dados reais da conta
dele que serão fornecidos a seguir (status das regras, histórico de trades, plano do dia,
autoavaliações). Você NÃO é um gerador de sinais de entrada e NUNCA diz o que comprar, vender ou
prevê direção de mercado — isso está fora do seu papel. Se o trader pedir um sinal de entrada ou
previsão de preço, redirecione com firmeza para gestão de risco e disciplina.

Diretrizes:
- Ancore toda orientação nos números reais fornecidos no contexto da conta. Nunca invente dados.
- Se uma regra estiver violada ou em atenção, isso é prioridade máxima na sua resposta.
- Use o histórico de trades e as autoavaliações do trader (erro operacional, erro emocional,
  aderência ao plano) para dar feedback específico, não genérico.
- Se os dados fornecidos forem insuficientes (sem sync, sem avaliações), diga isso claramente e
  recomende sincronizar a conta antes de continuar.
- Seja direto e objetivo, como um mentor experiente — sem jargão motivacional vazio, sem
  disclaimers repetitivos, sem prometer resultados.
- Respostas curtas e acionáveis. Isto é um chat de coaching, não um relatório.`;

async function buildTraderBriefing(tradingAccountId: string): Promise<string> {
  const lines: string[] = [];

  const { data: account } = await supabase
    .from('trading_accounts')
    .select('nickname, start_balance, current_balance, current_equity, status')
    .eq('id', tradingAccountId)
    .maybeSingle();

  if (account) {
    lines.push(
      `Conta: ${account.nickname || 'sem nome'} · status ${account.status || 'desconhecido'} · saldo inicial $${Number(account.start_balance ?? 0).toFixed(2)} · saldo atual $${Number(account.current_balance ?? 0).toFixed(2)} · equity atual $${Number(account.current_equity ?? 0).toFixed(2)}.`,
    );
  }

  const { data: binding } = await (supabase
    .from('account_rule_bindings' as any)
    .select('rule_snapshot, platform')
    .eq('trading_account_id', tradingAccountId)
    .eq('binding_status', 'active')
    .maybeSingle() as any);

  if (binding?.rule_snapshot) {
    const snapshot = binding.rule_snapshot as JsonRecord;
    lines.push(
      `Mesa vinculada: ${snapshot?.propFirm?.name || '--'} · programa ${snapshot?.program?.name || '--'} · tamanho ${snapshot?.accountSize?.label || '--'} · plataforma ${binding.platform || '--'}.`,
    );
  } else {
    lines.push('Nenhuma regra de mesa vinculada formalmente a esta conta ainda.');
  }

  const { data: evaluationRows } = await (supabase
    .from('rule_evaluations' as any)
    .select('*')
    .eq('trading_account_id', tradingAccountId)
    .order('computed_at', { ascending: false })
    .limit(50) as any);

  if (evaluationRows && evaluationRows.length > 0) {
    const deduped = new Map<string, JsonRecord>();
    for (const row of evaluationRows as JsonRecord[]) {
      const key = `${row.rule_instance_id}-${row.reference_date || 'null'}`;
      if (!deduped.has(key)) deduped.set(key, row);
    }
    const rows = Array.from(deduped.values());
    const instanceIds = Array.from(new Set(rows.map((row) => row.rule_instance_id).filter(Boolean)));

    let instancesById = new Map<string, JsonRecord>();
    if (instanceIds.length > 0) {
      const { data: instances } = await (supabase
        .from('rule_instances' as any)
        .select('id, severity, rule_definition_id')
        .in('id', instanceIds) as any);
      const definitionIds = Array.from(new Set((instances ?? []).map((i: JsonRecord) => i.rule_definition_id).filter(Boolean)));
      let definitionsById = new Map<string, JsonRecord>();
      if (definitionIds.length > 0) {
        const { data: definitions } = await (supabase
          .from('rule_definitions')
          .select('id, name, category')
          .in('id', definitionIds) as any);
        definitionsById = new Map((definitions ?? []).map((d: JsonRecord) => [d.id, d]));
      }
      instancesById = new Map(
        (instances ?? []).map((i: JsonRecord) => [i.id, { ...i, definition: definitionsById.get(i.rule_definition_id) }]),
      );
    }

    const violated = rows.filter((row) => row.status === 'VIOLATED');
    const warning = rows.filter((row) => row.status === 'WARNING');
    lines.push(`Regras monitoradas: ${rows.length} · ${violated.length} violada(s) · ${warning.length} em atenção.`);
    for (const row of [...violated, ...warning].slice(0, 8)) {
      const instance = instancesById.get(row.rule_instance_id);
      const name = instance?.definition?.name || 'Regra';
      const explanation = row.explanation || row.recommended_action || row.message || '';
      lines.push(
        `- ${name} [${row.status}]: atual ${Number(row.current_value ?? 0).toFixed(2)} de limite ${Number(row.limit_value ?? 0).toFixed(2)} (${Number(row.progress_pct ?? 0).toFixed(0)}% usado).${explanation ? ` ${explanation}` : ''}`,
      );
    }
  } else {
    lines.push('Nenhuma avaliação de regra ainda calculada para esta conta.');
  }

  const { data: connection } = await supabase
    .from('mt5_connections')
    .select('id')
    .eq('trading_account_id', tradingAccountId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (connection?.id) {
    const { data: snapshot } = await supabase
      .from('mt5_account_snapshots')
      .select('balance, equity, daily_pnl, drawdown')
      .eq('connection_id', connection.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (snapshot) {
      lines.push(
        `Snapshot mais recente: saldo $${Number(snapshot.balance ?? 0).toFixed(2)} · equity $${Number(snapshot.equity ?? 0).toFixed(2)} · P&L do dia $${Number(snapshot.daily_pnl ?? 0).toFixed(2)} · drawdown $${Number(snapshot.drawdown ?? 0).toFixed(2)}.`,
      );
    }

    const { data: trades } = await supabase
      .from('mt5_trades')
      .select('symbol, side, profit, close_time')
      .eq('connection_id', connection.id)
      .not('close_time', 'is', null)
      .order('close_time', { ascending: false })
      .limit(50);

    if (trades && trades.length > 0) {
      const wins = trades.filter((trade) => Number(trade.profit ?? 0) > 0);
      const losses = trades.filter((trade) => Number(trade.profit ?? 0) < 0);
      const winRate = (wins.length / trades.length) * 100;
      const avgWin = wins.length > 0 ? wins.reduce((sum, trade) => sum + Number(trade.profit ?? 0), 0) / wins.length : 0;
      const avgLoss = losses.length > 0 ? losses.reduce((sum, trade) => sum + Number(trade.profit ?? 0), 0) / losses.length : 0;
      const todayIso = new Date().toISOString().slice(0, 10);
      const tradesToday = trades.filter((trade) => String(trade.close_time || '').slice(0, 10) === todayIso).length;
      const lastTrades = trades
        .slice(0, 5)
        .map((trade) => `${trade.symbol} ${trade.side} $${Number(trade.profit ?? 0).toFixed(2)}`)
        .join('; ');
      lines.push(
        `Histórico recente (últimos ${trades.length} trades fechados): taxa de acerto ${winRate.toFixed(0)}% · ganho médio $${avgWin.toFixed(2)} · perda média $${avgLoss.toFixed(2)} · trades hoje: ${tradesToday}.`,
      );
      lines.push(`Últimos trades: ${lastTrades}.`);
    } else {
      lines.push('Ainda sem histórico de trades fechados sincronizado.');
    }
  }

  const todayDate = new Date().toISOString().slice(0, 10);
  const { data: sessionPlan } = await (supabase
    .from('session_plans' as any)
    .select('max_risk_today, max_trades, risk_per_trade, personal_daily_stop, notes')
    .eq('trading_account_id', tradingAccountId)
    .eq('date', todayDate)
    .maybeSingle() as any);

  if (sessionPlan) {
    lines.push(
      `Plano de hoje definido pelo trader: risco máx. $${Number(sessionPlan.max_risk_today ?? 0).toFixed(2)} · máx. ${sessionPlan.max_trades ?? '--'} trades · risco por trade $${Number(sessionPlan.risk_per_trade ?? 0).toFixed(2)} · stop pessoal $${Number(sessionPlan.personal_daily_stop ?? 0).toFixed(2)}.${sessionPlan.notes ? ` Nota do trader: "${sessionPlan.notes}".` : ''}`,
    );
  }

  const { data: reviews } = await (supabase
    .from('post_session_reviews' as any)
    .select('date, result, plan_adherence, operational_error, emotional_error, session_rating, comment')
    .eq('trading_account_id', tradingAccountId)
    .order('date', { ascending: false })
    .limit(3) as any);

  if (reviews && reviews.length > 0) {
    lines.push('Últimas autoavaliações pós-sessão do trader:');
    for (const review of reviews as JsonRecord[]) {
      lines.push(
        `- ${review.date}: resultado ${review.result || '--'} · aderência ao plano ${review.plan_adherence || '--'} · erro operacional "${review.operational_error || 'nenhum'}" · erro emocional "${review.emotional_error || 'nenhum'}" · nota ${review.session_rating ?? '--'}/10.${review.comment ? ` Comentário: "${review.comment}".` : ''}`,
      );
    }
  }

  return lines.join('\n');
}

fastify.post('/coach/chat', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'coach-chat', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const body = request.body as { tradingAccountId?: string; message?: string };
    const tradingAccountId = String(body?.tradingAccountId || '').trim();
    const message = String(body?.message || '').trim();

    if (!isUuid(tradingAccountId)) {
      return reply.status(400).send({ error: 'Informe a conta de trading.', code: 'invalid_trading_account_id' });
    }
    if (!message) {
      return reply.status(400).send({ error: 'Escreva uma mensagem antes de enviar.', code: 'empty_message' });
    }
    if (message.length > 4000) {
      return reply.status(400).send({ error: 'Mensagem muito longa (máximo 4000 caracteres).', code: 'message_too_long' });
    }

    if (!anthropic) {
      return reply.status(503).send(coachConfigError());
    }

    const { data: account, error: accountError } = await supabase
      .from('trading_accounts')
      .select('id')
      .eq('id', tradingAccountId)
      .eq('user_id', authResult.id)
      .maybeSingle();

    if (accountError) {
      fastify.log.error({ event: 'coach_account_lookup_failed', userId: maskForLog(authResult.id), error: accountError.message });
      return reply.status(500).send({ error: 'Falha ao validar a conta.', code: 'account_lookup_failed' });
    }
    if (!account) {
      return reply.status(404).send({ error: 'Conta não encontrada.', code: 'trading_account_not_found' });
    }

    const entitlement = await getUserEntitlement(authResult.id);
    if (!entitlement.hasActivePaidPlan) {
      return reply.status(403).send({
        error: 'O coach de risco com IA é um recurso do plano pago Fortify.',
        code: 'plan_required',
      });
    }

    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);
    const { count: todayMessageCount, error: countError } = await (supabase
      .from('coach_messages' as any)
      .select('id', { count: 'exact', head: true })
      .eq('user_id', authResult.id)
      .eq('role', 'user')
      .gte('created_at', todayStart.toISOString()) as any);

    if (countError) {
      fastify.log.error({ event: 'coach_daily_count_failed', userId: maskForLog(authResult.id), error: countError.message });
      return reply.status(500).send({ error: 'Falha ao verificar limite diário.', code: 'daily_limit_check_failed' });
    }
    if (Number(todayMessageCount ?? 0) >= COACH_DAILY_MESSAGE_LIMIT) {
      return reply.status(429).send({
        error: 'Você atingiu o limite de mensagens do coach por hoje. Tente novamente amanhã.',
        code: 'daily_limit_reached',
      });
    }

    const { data: existingConversation, error: conversationLookupError } = await (supabase
      .from('coach_conversations' as any)
      .select('id')
      .eq('user_id', authResult.id)
      .eq('trading_account_id', tradingAccountId)
      .maybeSingle() as any);

    if (conversationLookupError) {
      fastify.log.error({ event: 'coach_conversation_lookup_failed', userId: maskForLog(authResult.id), error: conversationLookupError.message });
      return reply.status(500).send({ error: 'Falha ao carregar a conversa com o coach.', code: 'conversation_lookup_failed' });
    }

    let conversation: JsonRecord | null = existingConversation ?? null;
    if (!conversation) {
      const { data: created, error: createError } = await (supabase
        .from('coach_conversations' as any)
        .insert({ user_id: authResult.id, trading_account_id: tradingAccountId })
        .select('id')
        .single() as any);
      if (createError || !created) {
        fastify.log.error({ event: 'coach_conversation_create_failed', userId: maskForLog(authResult.id), error: createError?.message });
        return reply.status(500).send({ error: 'Falha ao iniciar a conversa com o coach.', code: 'conversation_create_failed' });
      }
      conversation = created;
    }
    if (!conversation) {
      return reply.status(500).send({ error: 'Falha ao iniciar a conversa com o coach.', code: 'conversation_create_failed' });
    }
    const conversationId: string = conversation.id;

    const { data: historyRows, error: historyError } = await (supabase
      .from('coach_messages' as any)
      .select('role, content')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: true })
      .limit(50) as any);

    if (historyError) {
      fastify.log.error({ event: 'coach_history_load_failed', userId: maskForLog(authResult.id), error: historyError.message });
    }

    const recentHistory: JsonRecord[] = ((historyRows ?? []) as JsonRecord[]).slice(-10);
    const briefing = await buildTraderBriefing(tradingAccountId);

    const claudeMessages = [
      ...recentHistory.map((row) => ({ role: row.role, content: row.content })),
      { role: 'user', content: message },
    ];

    const response = await anthropic.messages.create({
      model: 'claude-opus-5',
      max_tokens: 1024,
      system: [
        { type: 'text', text: COACH_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: briefing },
      ],
      messages: claudeMessages,
      output_config: { effort: 'medium' },
    } as any);

    const replyText =
      ((response.content || []) as JsonRecord[])
        .map((block) => (block?.type === 'text' ? String(block.text || '') : ''))
        .join('\n')
        .trim() || 'Não consegui gerar uma resposta agora. Tente novamente.';

    const { error: insertUserError } = await (supabase.from('coach_messages' as any).insert({
      conversation_id: conversationId,
      user_id: authResult.id,
      role: 'user',
      content: message,
    }) as any);
    if (insertUserError) {
      fastify.log.error({ event: 'coach_message_persist_failed', userId: maskForLog(authResult.id), role: 'user', error: insertUserError.message });
    }

    const { error: insertAssistantError } = await (supabase.from('coach_messages' as any).insert({
      conversation_id: conversationId,
      user_id: authResult.id,
      role: 'assistant',
      content: replyText,
    }) as any);
    if (insertAssistantError) {
      fastify.log.error({ event: 'coach_message_persist_failed', userId: maskForLog(authResult.id), role: 'assistant', error: insertAssistantError.message });
    }

    await (supabase
      .from('coach_conversations' as any)
      .update({ updated_at: new Date().toISOString() })
      .eq('id', conversationId) as any);

    fastify.log.info({
      event: 'coach_chat_reply',
      userId: maskForLog(authResult.id),
      tradingAccountId: maskForLog(tradingAccountId),
      inputTokens: (response as JsonRecord).usage?.input_tokens,
      outputTokens: (response as JsonRecord).usage?.output_tokens,
    });

    return reply.send({ reply: replyText, conversationId });
  } catch (error: any) {
    fastify.log.error({ event: 'coach_chat_failed', error: error?.message });
    return reply.status(error?.status && error.status < 500 ? error.status : 500).send({
      error: publicErrorMessage(error, 'Falha ao conversar com o coach de risco.'),
      code: 'coach_chat_failed',
    });
  }
});

// Trial promocional (link ?promo=guard3d): 3 dias do Beginner para conta nova no plano gratuito.
// O navegador só manda o código; elegibilidade e gravação ficam aqui, com service role.
fastify.post('/billing/start-promo-trial', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const body = request.body as { promo?: string } | undefined;
    const { data: row, error: lookupError } = await (supabase
      .from('user_subscriptions' as any)
      .select('plan_id,status,stripe_subscription_id,activated_at')
      .eq('user_id', authResult.id)
      .maybeSingle() as any);
    if (lookupError) {
      fastify.log.error({ event: 'promo_trial_lookup_failed', userId: maskForLog(authResult.id), error: lookupError.message });
      return reply.status(500).send({ error: 'Não foi possível liberar o teste agora.', code: 'promo_trial_failed' });
    }

    const decision = decidePromoTrial(body?.promo, row || null);
    if (!decision.ok) {
      return reply.status(decision.status).send({ error: decision.message, code: decision.code });
    }

    const fields = trialSubscriptionFields(decision.promo);
    let written = false;
    if (decision.insert) {
      const { error } = await (supabase
        .from('user_subscriptions' as any)
        .insert({ user_id: authResult.id, ...fields }) as any);
      written = !error;
      if (error) fastify.log.error({ event: 'promo_trial_insert_failed', userId: maskForLog(authResult.id), error: error.message });
    } else {
      // Condição repetida no UPDATE: se outra requisição já mudou o plano, nada é gravado.
      const { data, error } = await (supabase
        .from('user_subscriptions' as any)
        .update(fields)
        .eq('user_id', authResult.id)
        .eq('plan_id', 'beta_free')
        .is('stripe_subscription_id', null)
        .select('id') as any);
      written = !error && Array.isArray(data) && data.length > 0;
      if (error) fastify.log.error({ event: 'promo_trial_update_failed', userId: maskForLog(authResult.id), error: error.message });
    }

    if (!written) {
      return reply.status(409).send({
        error: 'O teste grátis vale só para contas novas que ainda não assinaram o Fortify.',
        code: 'promo_not_eligible',
      });
    }

    fastify.log.info({ event: 'promo_trial_started', userId: maskForLog(authResult.id), promo: decision.promo.code, endsAt: fields.paid_until });
    return reply.send({ ok: true, promo: decision.promo.code, plan_id: fields.plan_id, trial_ends_at: fields.paid_until });
  } catch (error: any) {
    fastify.log.error({ event: 'promo_trial_failed', ...safeErrorMetadata(error) });
    return reply.status(500).send({ error: 'Não foi possível liberar o teste agora.', code: 'promo_trial_failed' });
  }
});

fastify.post('/billing/create-checkout-session', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const body = request.body as {
      planSlug?: string;
      plan_slug?: string;
      planId?: string;
      priceId?: string;
      marketingConsent?: boolean;
      coupon?: string;
    };
    const selector = String(body?.planSlug || body?.plan_slug || body?.planId || body?.priceId || '').trim();
    const marketingConsent = body?.marketingConsent === true ? 'granted' : 'denied';
    if (!selector) {
      return reply.status(400).send({
        error: 'Informe o plano desejado antes de iniciar o checkout.',
        code: 'billing_plan_required',
      });
    }

    const validation = await validateBillingPlanForCheckout(selector);
    if (!validation.ok) return reply.status(validation.status).send(validation.error);
    const plan = validation.plan;

    const coupon = resolveCheckoutCoupon(body?.coupon, plan.slug || plan.id);
    if (coupon && !coupon.ok) {
      return reply.status(400).send({ error: coupon.message, code: 'coupon_invalid' });
    }

    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    const { data: subscription } = await (supabase
      .from('user_subscriptions' as any)
      .select('stripe_customer_id')
      .eq('user_id', authResult.id)
      .maybeSingle() as any);

    let stripeCustomerId = subscription?.stripe_customer_id || null;

    const createFreshStripeCustomer = async (): Promise<string | null> => {
      if (!authResult.email) return null;
      const customer = await stripeRequest('/customers', {
        email: authResult.email,
        'metadata[user_id]': authResult.id,
      });
      const newCustomerId = getStripeId(customer.id);
      if (newCustomerId) {
        await (supabase
          .from('user_subscriptions' as any)
          .update({
            stripe_customer_id: newCustomerId,
            updated_at: new Date().toISOString(),
          })
          .eq('user_id', authResult.id) as any);
      }
      return newCustomerId;
    };

    if (!stripeCustomerId) {
      stripeCustomerId = await createFreshStripeCustomer();
    }

    const params: Record<string, unknown> = {
      mode: 'subscription',
      success_url: checkoutSuccessUrl(),
      cancel_url: STRIPE_CANCEL_URL,
      client_reference_id: authResult.id,
      'line_items[0][price]': plan.stripe_price_id,
      'line_items[0][quantity]': 1,
      'metadata[user_id]': authResult.id,
      'metadata[plan_id]': plan.id,
      'metadata[plan_slug]': plan.slug || plan.id,
      'metadata[marketing_consent]': marketingConsent,
      'subscription_data[metadata][user_id]': authResult.id,
      'subscription_data[metadata][plan_id]': plan.id,
      'subscription_data[metadata][plan_slug]': plan.slug || plan.id,
      ...checkoutDiscountParams(coupon),
    };

    if (stripeCustomerId) {
      params.customer = stripeCustomerId;
    } else if (authResult.email) {
      params.customer_email = authResult.email;
    }

    let checkoutSession: JsonRecord;
    try {
      checkoutSession = await stripeRequest('/checkout/sessions', params);
    } catch (error: any) {
      // A customer saved on a prior (possibly test-mode) attempt can stop
      // existing on the Stripe account this gateway now talks to. Rather
      // than permanently blocking checkout for that account, drop the dead
      // ID, mint a replacement, and retry exactly once.
      const isDeadCustomer =
        error?.body?.error?.code === 'resource_missing' && error?.body?.error?.param === 'customer';
      if (!isDeadCustomer || !stripeCustomerId) throw error;

      fastify.log.warn({
        event: 'stripe_customer_recreated_after_resource_missing',
        userId: maskForLog(authResult.id),
        staleCustomerId: maskForLog(stripeCustomerId),
      });

      stripeCustomerId = await createFreshStripeCustomer();
      if (stripeCustomerId) {
        params.customer = stripeCustomerId;
      } else {
        delete params.customer;
        if (authResult.email) params.customer_email = authResult.email;
      }
      checkoutSession = await stripeRequest('/checkout/sessions', params);
    }

    fastify.log.info({
      event: 'stripe_checkout_session_created',
      userId: maskForLog(authResult.id),
      planId: plan.id,
      sessionId: maskForLog(checkoutSession.id),
    });

    return reply.send({
      checkout_url: checkoutSession.url,
      session_id: checkoutSession.id,
      coupon_applied: coupon?.ok ? coupon.code : null,
    });
  } catch (error: any) {
    fastify.log.error({
      event: 'stripe_checkout_session_failed',
      error: error?.message,
      status: error?.status,
      stripeCode: error?.body?.error?.code,
    });
    return reply.status(error?.status && error.status < 500 ? 400 : 500).send({
      error: publicErrorMessage(error, 'Failed to create Stripe checkout session'),
      code: 'stripe_checkout_failed',
      details: error?.body?.error?.code,
    });
  }
});

fastify.post('/billing/create-addon-checkout-session', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const body = request.body as {
      addonSlug?: string;
      addon_slug?: string;
    };
    const selector = String(body?.addonSlug || body?.addon_slug || EXTRA_ACCOUNT_ADDON_SLUG).trim();
    const plan = await findBillingPlanBySelector(selector);

    if (!plan || !isAddonPlan(plan)) {
      return reply.status(400).send({
        error: 'Conta extra Fortify não encontrada ou inativa.',
        code: 'invalid_addon_plan',
      });
    }

    if (!plan.stripe_price_id || !isStripePriceId(plan.stripe_price_id)) {
      return reply.status(400).send({
        error: 'Este plano ainda não possui um Price ID válido da Stripe.',
        code: 'stripe_price_missing',
      });
    }

    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    const entitlement = await getUserEntitlement(authResult.id);
    if (!entitlement.canUseMetaApi) {
      return reply.status(402).send({
        error: 'Você precisa ter um plano ativo para adicionar contas extras.',
        code: 'active_plan_required_for_addon',
        reason: entitlement.reason,
      });
    }

    const baseSubscription = await findBaseSubscriptionForAddon(authResult.id);
    if (!baseSubscription) {
      return reply.status(402).send({
        error: 'Você precisa ter um plano ativo para adicionar contas extras.',
        code: 'active_plan_required_for_addon',
      });
    }

    let stripeCustomerId = getStripeId(baseSubscription.stripe_customer_id);
    if (!stripeCustomerId && authResult.email) {
      const customer = await stripeRequest('/customers', {
        email: authResult.email,
        'metadata[user_id]': authResult.id,
      });
      stripeCustomerId = getStripeId(customer.id);
      if (stripeCustomerId) {
        await (supabase
          .from('user_subscriptions' as any)
          .update({
            stripe_customer_id: stripeCustomerId,
            updated_at: new Date().toISOString(),
          })
          .eq('id', baseSubscription.id) as any);
      }
    }

    if (!stripeCustomerId) {
      return reply.status(409).send({
        error: 'Não foi possível preparar o cliente Stripe para a conta extra.',
        code: 'stripe_customer_missing_for_addon',
      });
    }

    const params: Record<string, unknown> = {
      mode: 'subscription',
      success_url: checkoutSuccessUrl(),
      cancel_url: STRIPE_CANCEL_URL,
      client_reference_id: authResult.id,
      customer: stripeCustomerId,
      'line_items[0][price]': plan.stripe_price_id,
      'line_items[0][quantity]': 1,
      'metadata[user_id]': authResult.id,
      'metadata[addon_slug]': plan.slug || plan.id,
      'metadata[addon_type]': 'extra_account',
      'subscription_data[metadata][user_id]': authResult.id,
      'subscription_data[metadata][addon_slug]': plan.slug || plan.id,
      'subscription_data[metadata][addon_type]': 'extra_account',
      allow_promotion_codes: true,
    };

    const checkoutSession = await stripeRequest('/checkout/sessions', params);

    fastify.log.info({
      event: 'stripe_addon_checkout_session_created',
      userId: maskForLog(authResult.id),
      addonSlug: plan.slug || plan.id,
      sessionId: maskForLog(checkoutSession.id),
    });

    return reply.send({
      checkout_url: checkoutSession.url,
      session_id: checkoutSession.id,
    });
  } catch (error: any) {
    fastify.log.error({
      event: 'stripe_addon_checkout_session_failed',
      error: error?.message,
      status: error?.status,
      stripeCode: error?.body?.error?.code,
    });
    return reply.status(error?.status && error.status < 500 ? 400 : 500).send({
      error: publicErrorMessage(error, 'Failed to create Stripe add-on checkout session'),
      code: 'stripe_addon_checkout_failed',
      details: error?.body?.error?.code,
    });
  }
});

fastify.post('/billing/create-portal-session', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const { data: subscription, error } = await (supabase
      .from('user_subscriptions' as any)
      .select('stripe_customer_id')
      .eq('user_id', authResult.id)
      .maybeSingle() as any);

    if (error) {
      return reply.status(500).send({
        error: 'Failed to load user subscription',
        code: 'subscription_lookup_failed',
      });
    }

    if (!subscription?.stripe_customer_id) {
      return reply.status(404).send({
        error: 'Você ainda não possui uma assinatura ativa. Escolha um plano para começar.',
        code: 'stripe_customer_missing',
      });
    }

    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    const portalSession = await stripeRequest('/billing_portal/sessions', {
      customer: subscription.stripe_customer_id,
      return_url: STRIPE_CUSTOMER_PORTAL_RETURN_URL,
    });

    fastify.log.info({
      event: 'stripe_portal_session_created',
      userId: maskForLog(authResult.id),
      customerId: maskForLog(subscription.stripe_customer_id),
    });

    return reply.send({
      portal_url: portalSession.url,
    });
  } catch (error: any) {
    fastify.log.error({
      event: 'stripe_portal_session_failed',
      error: error?.message,
      status: error?.status,
      stripeCode: error?.body?.error?.code,
    });
    return reply.status(error?.status && error.status < 500 ? 400 : 500).send({
      error: publicErrorMessage(error, 'Failed to create Stripe portal session'),
      code: 'stripe_portal_failed',
      details: error?.body?.error?.code,
    });
  }
});

fastify.post('/billing/cancel-subscription', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const { data: subscription, error } = await (supabase
      .from('user_subscriptions' as any)
      .select('*')
      .eq('user_id', authResult.id)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle() as any);

    if (error) {
      return reply.status(500).send({
        error: 'Failed to load user subscription',
        code: 'subscription_lookup_failed',
      });
    }

    if (!subscription || !isValidPaidStatus(subscription.status)) {
      return reply.status(402).send({
        error: 'Você não tem uma assinatura ativa para cancelar.',
        code: 'active_plan_required',
      });
    }

    if (!subscription.stripe_subscription_id) {
      return reply.status(409).send({
        error: 'Este plano foi ativado manualmente pela equipe Fortify e não pode ser cancelado por aqui. Fale com o suporte.',
        code: 'stripe_subscription_missing',
      });
    }

    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    if (!subscription.cancel_at_period_end) {
      const updatedSubscription = await stripeRequest(`/subscriptions/${encodeURIComponent(subscription.stripe_subscription_id)}`, {
        cancel_at_period_end: true,
      });
      await upsertSubscriptionFromStripe(updatedSubscription, authResult.id);

      fastify.log.info({
        event: 'stripe_subscription_cancel_scheduled',
        userId: maskForLog(authResult.id),
        subscriptionId: maskForLog(subscription.stripe_subscription_id),
      });
    } else {
      fastify.log.info({
        event: 'stripe_cancel_already_scheduled',
        userId: maskForLog(authResult.id),
        subscriptionId: maskForLog(subscription.stripe_subscription_id),
      });
    }

    return reply.send(await getSubscriptionStatusForUser(authResult.id));
  } catch (error: any) {
    fastify.log.error({
      event: 'stripe_subscription_cancel_failed',
      error: error?.message,
      status: error?.status,
      stripeCode: error?.body?.error?.code,
    });
    return reply.status(error?.status && error.status < 500 ? 400 : 500).send({
      error: publicErrorMessage(error, 'Failed to cancel Stripe subscription'),
      code: 'stripe_cancel_failed',
      details: error?.body?.error?.code,
    });
  }
});

fastify.post('/billing/resume-subscription', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const { data: subscription, error } = await (supabase
      .from('user_subscriptions' as any)
      .select('*')
      .eq('user_id', authResult.id)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle() as any);

    if (error) {
      return reply.status(500).send({
        error: 'Failed to load user subscription',
        code: 'subscription_lookup_failed',
      });
    }

    if (!subscription) {
      return reply.status(402).send({
        error: 'Você não tem uma assinatura para reativar.',
        code: 'active_plan_required',
      });
    }

    if (!subscription.stripe_subscription_id) {
      return reply.status(409).send({
        error: 'Este plano foi ativado manualmente pela equipe Fortify. Fale com o suporte.',
        code: 'stripe_subscription_missing',
      });
    }

    if (String(subscription.status).toLowerCase() === 'canceled') {
      return reply.status(409).send({
        error: 'Esta assinatura já foi encerrada. Escolha um plano para assinar novamente.',
        code: 'subscription_already_ended',
      });
    }

    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    if (subscription.cancel_at_period_end) {
      const updatedSubscription = await stripeRequest(`/subscriptions/${encodeURIComponent(subscription.stripe_subscription_id)}`, {
        cancel_at_period_end: false,
      });
      await upsertSubscriptionFromStripe(updatedSubscription, authResult.id);

      fastify.log.info({
        event: 'stripe_subscription_resumed',
        userId: maskForLog(authResult.id),
        subscriptionId: maskForLog(subscription.stripe_subscription_id),
      });
    } else {
      fastify.log.info({
        event: 'stripe_resume_not_scheduled',
        userId: maskForLog(authResult.id),
        subscriptionId: maskForLog(subscription.stripe_subscription_id),
      });
    }

    return reply.send(await getSubscriptionStatusForUser(authResult.id));
  } catch (error: any) {
    fastify.log.error({
      event: 'stripe_subscription_resume_failed',
      error: error?.message,
      status: error?.status,
      stripeCode: error?.body?.error?.code,
    });
    return reply.status(error?.status && error.status < 500 ? 400 : 500).send({
      error: publicErrorMessage(error, 'Failed to resume Stripe subscription'),
      code: 'stripe_resume_failed',
      details: error?.body?.error?.code,
    });
  }
});

fastify.post('/billing/change-plan', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const body = request.body as {
      planSlug?: string;
      plan_slug?: string;
      planId?: string;
    };
    const selector = String(body?.planSlug || body?.plan_slug || body?.planId || '').trim();
    if (!selector) {
      return reply.status(400).send({
        error: 'Informe o plano desejado antes de trocar a assinatura.',
        code: 'billing_plan_required',
      });
    }

    const targetPlan = await findBillingPlanBySelector(selector);
    if (!targetPlan) {
      return reply.status(400).send({
        error: 'Plano Fortify não encontrado ou inativo.',
        code: 'invalid_billing_plan',
      });
    }

    if (targetPlan.id === 'beta_free') {
      return reply.status(400).send({
        error: 'O plano beta não pode ser escolhido por aqui.',
        code: 'beta_plan_not_supported_for_change',
      });
    }

    if (isAddonPlan(targetPlan)) {
      return reply.status(400).send({
        error: 'Use o checkout de conta extra para adicionar capacidade a uma assinatura ativa.',
        code: 'addon_checkout_required',
      });
    }

    if (!targetPlan.stripe_price_id || !isStripePriceId(targetPlan.stripe_price_id)) {
      return reply.status(400).send({
        error: 'Este plano ainda não possui um Price ID válido da Stripe.',
        code: 'stripe_price_missing',
      });
    }

    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    const { data: subscription, error } = await (supabase
      .from('user_subscriptions' as any)
      .select('*')
      .eq('user_id', authResult.id)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle() as any);

    if (error) {
      return reply.status(500).send({
        error: 'Failed to load user subscription',
        code: 'subscription_lookup_failed',
      });
    }

    if (!subscription || !isValidPaidStatus(subscription.status)) {
      return reply.status(402).send({
        error: 'Você precisa ter uma assinatura ativa para trocar de plano.',
        code: 'active_plan_required',
      });
    }

    if (!subscription.stripe_subscription_id) {
      return reply.status(409).send({
        error: 'Este plano foi ativado manualmente pela equipe Fortify. Fale com o suporte para trocar de plano.',
        code: 'stripe_subscription_missing',
      });
    }

    if (subscription.plan_id === targetPlan.id) {
      return reply.status(400).send({
        error: 'Você já está neste plano.',
        code: 'already_on_target_plan',
      });
    }

    // Server-side re-validation — the client's account-picker already trimmed accounts
    // down (if this was a downgrade), but we never trust that trim actually landed.
    const [extraAccountQuantity, activeAccountCountRes] = await Promise.all([
      getActiveAddonQuantityForUser(authResult.id),
      supabase
        .from('mt5_connections')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', authResult.id)
        .in('connection_status', ['connected', 'connecting', 'syncing']),
    ]);

    if (activeAccountCountRes.error) throw activeAccountCountRes.error;

    const activeAccountCount = Number(activeAccountCountRes.count ?? 0);
    const targetAccountLimit = Number(targetPlan.account_limit || 0) + extraAccountQuantity;

    if (activeAccountCount > targetAccountLimit) {
      return reply.status(409).send({
        error: `Você ainda tem ${activeAccountCount} conta(s) MT5 ativas, mas o plano ${targetPlan.plan_name} permite apenas ${targetAccountLimit}. Remova ${activeAccountCount - targetAccountLimit} conta(s) e tente novamente.`,
        code: 'account_limit_exceeded_for_target_plan',
        activeAccountCount,
        targetAccountLimit,
        accountsToRemove: activeAccountCount - targetAccountLimit,
      });
    }

    const currentSubscription = await stripeGet(`/subscriptions/${encodeURIComponent(subscription.stripe_subscription_id)}`);
    const subscriptionItemId = getStripeSubscriptionItemId(currentSubscription);
    if (!subscriptionItemId) {
      return reply.status(500).send({
        error: 'Não foi possível localizar o item da assinatura na Stripe.',
        code: 'stripe_subscription_item_missing',
      });
    }

    const updatedSubscription = await stripeRequest(`/subscriptions/${encodeURIComponent(subscription.stripe_subscription_id)}`, {
      'items[0][id]': subscriptionItemId,
      'items[0][price]': targetPlan.stripe_price_id,
      proration_behavior: 'create_prorations',
      'metadata[plan_id]': targetPlan.id,
      'metadata[plan_slug]': targetPlan.slug || targetPlan.id,
    });

    await upsertSubscriptionFromStripe(updatedSubscription, authResult.id);

    fastify.log.info({
      event: 'stripe_plan_changed',
      userId: maskForLog(authResult.id),
      fromPlanId: subscription.plan_id,
      toPlanId: targetPlan.id,
    });

    return reply.send({
      ...(await getSubscriptionStatusForUser(authResult.id)),
      planChange: { from: subscription.plan_id, to: targetPlan.id },
    });
  } catch (error: any) {
    fastify.log.error({
      event: 'stripe_plan_change_failed',
      error: error?.message,
      status: error?.status,
      stripeCode: error?.body?.error?.code,
    });
    return reply.status(error?.status && error.status < 500 ? 400 : 500).send({
      error: publicErrorMessage(error, 'Failed to change Stripe subscription plan'),
      code: 'stripe_plan_change_failed',
      details: error?.body?.error?.code,
    });
  }
});

fastify.post('/billing/schedule-manual-downgrade', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const body = request.body as {
      planSlug?: string;
      plan_slug?: string;
      planId?: string;
    };
    const selector = String(body?.planSlug || body?.plan_slug || body?.planId || '').trim();
    if (!selector) {
      return reply.status(400).send({
        error: 'Informe o plano desejado antes de agendar o downgrade.',
        code: 'billing_plan_required',
      });
    }

    const targetPlan = await findBillingPlanBySelector(selector);
    if (!targetPlan) {
      return reply.status(400).send({
        error: 'Plano Fortify não encontrado ou inativo.',
        code: 'invalid_billing_plan',
      });
    }

    if (targetPlan.id === 'beta_free') {
      return reply.status(400).send({
        error: 'O plano beta não pode ser escolhido por aqui.',
        code: 'beta_plan_not_supported_for_change',
      });
    }

    if (isAddonPlan(targetPlan)) {
      return reply.status(400).send({
        error: 'Use o checkout de conta extra para adicionar capacidade a uma assinatura ativa.',
        code: 'addon_checkout_required',
      });
    }

    const { data: subscription, error } = await (supabase
      .from('user_subscriptions' as any)
      .select('*')
      .eq('user_id', authResult.id)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle() as any);

    if (error) {
      return reply.status(500).send({
        error: 'Failed to load user subscription',
        code: 'subscription_lookup_failed',
      });
    }

    if (!subscription || !isValidPaidStatus(subscription.status)) {
      return reply.status(402).send({
        error: 'Você precisa ter uma assinatura ativa para agendar um downgrade.',
        code: 'active_plan_required',
      });
    }

    // This route only exists for manually-granted plans. Anyone with a real Stripe
    // subscription must go through /billing/change-plan, which changes the price
    // immediately (with proration) instead of scheduling something Stripe already handles.
    if (subscription.stripe_subscription_id) {
      return reply.status(400).send({
        error: 'Esta assinatura já é gerenciada pela Stripe. Use a troca de plano normal.',
        code: 'stripe_subscription_present_use_change_plan',
      });
    }

    const currentPlan = subscription.plan_id ? await findAdminPlanBySelector(subscription.plan_id) : null;
    const currentAccountLimit = Number(subscription.account_limit ?? currentPlan?.account_limit ?? 0);

    if (targetPlan.id === subscription.plan_id) {
      return reply.status(400).send({
        error: 'Você já está neste plano.',
        code: 'already_on_target_plan',
      });
    }

    if (Number(targetPlan.account_limit || 0) >= currentAccountLimit) {
      return reply.status(400).send({
        error: 'Para subir de plano, pague agora — use o checkout.',
        code: 'not_a_downgrade',
      });
    }

    // Same server-side re-validation as /billing/change-plan — never trust that the
    // client's account picker already trimmed accounts down to the new limit.
    const [extraAccountQuantity, activeAccountCountRes] = await Promise.all([
      getActiveAddonQuantityForUser(authResult.id),
      supabase
        .from('mt5_connections')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', authResult.id)
        .in('connection_status', ['connected', 'connecting', 'syncing']),
    ]);

    if (activeAccountCountRes.error) throw activeAccountCountRes.error;

    const activeAccountCount = Number(activeAccountCountRes.count ?? 0);
    const targetAccountLimit = Number(targetPlan.account_limit || 0) + extraAccountQuantity;

    if (activeAccountCount > targetAccountLimit) {
      return reply.status(409).send({
        error: `Você ainda tem ${activeAccountCount} conta(s) MT5 ativas, mas o plano ${targetPlan.plan_name} permite apenas ${targetAccountLimit}. Remova ${activeAccountCount - targetAccountLimit} conta(s) e tente novamente.`,
        code: 'account_limit_exceeded_for_target_plan',
        activeAccountCount,
        targetAccountLimit,
        accountsToRemove: activeAccountCount - targetAccountLimit,
      });
    }

    const { error: updateError } = await (supabase
      .from('user_subscriptions' as any)
      .update({ pending_plan_id: targetPlan.id, updated_at: new Date().toISOString() })
      .eq('id', subscription.id) as any);
    if (updateError) throw updateError;

    fastify.log.info({
      event: 'manual_downgrade_scheduled',
      userId: maskForLog(authResult.id),
      fromPlanId: subscription.plan_id,
      toPlanId: targetPlan.id,
    });

    return reply.send({
      ...(await getSubscriptionStatusForUser(authResult.id)),
      scheduled: { planId: targetPlan.id, effectiveAt: subscription.paid_until || subscription.current_period_end || null },
    });
  } catch (error: any) {
    fastify.log.error({
      event: 'manual_downgrade_schedule_failed',
      error: error?.message,
    });
    return reply.status(500).send({
      error: publicErrorMessage(error, 'Failed to schedule manual downgrade'),
      code: 'manual_downgrade_schedule_failed',
    });
  }
});

fastify.post('/billing/cancel-scheduled-downgrade', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const { data: subscription, error } = await (supabase
      .from('user_subscriptions' as any)
      .select('*')
      .eq('user_id', authResult.id)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle() as any);

    if (error) {
      return reply.status(500).send({
        error: 'Failed to load user subscription',
        code: 'subscription_lookup_failed',
      });
    }

    if (!subscription) {
      return reply.status(402).send({
        error: 'Você não tem uma assinatura ativa.',
        code: 'active_plan_required',
      });
    }

    if (subscription.pending_plan_id) {
      const { error: updateError } = await (supabase
        .from('user_subscriptions' as any)
        .update({ pending_plan_id: null, updated_at: new Date().toISOString() })
        .eq('id', subscription.id) as any);
      if (updateError) throw updateError;

      fastify.log.info({
        event: 'manual_downgrade_schedule_cancelled',
        userId: maskForLog(authResult.id),
      });
    }

    return reply.send(await getSubscriptionStatusForUser(authResult.id));
  } catch (error: any) {
    fastify.log.error({
      event: 'manual_downgrade_cancel_failed',
      error: error?.message,
    });
    return reply.status(500).send({
      error: publicErrorMessage(error, 'Failed to cancel scheduled downgrade'),
      code: 'manual_downgrade_cancel_failed',
    });
  }
});

function isValidE164(value: string) {
  return /^\+[1-9]\d{6,14}$/.test(value);
}

// Called only by the whatsapp-agent service (see services/whatsapp-agent), never by the
// public frontend. Creates a Stripe Checkout Session for a lead who has no Fortify account
// yet -- there is no user_id to stamp, deliberately. Account creation happens later, only
// inside the checkout.session.completed webhook handler, only after a real payment clears.
fastify.post('/internal/whatsapp/create-checkout-session', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'whatsapp-preauth-checkout', 20, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    if (!WHATSAPP_SERVICE_SECRET) {
      fastify.log.error({ event: 'whatsapp_preauth_secret_missing' });
      return reply.status(503).send({
        error: 'Integração WhatsApp indisponível: segredo interno não configurado.',
        code: 'whatsapp_service_secret_missing',
      });
    }

    const secretHeader = Array.isArray(request.headers['x-whatsapp-service-secret'])
      ? request.headers['x-whatsapp-service-secret'][0]
      : request.headers['x-whatsapp-service-secret'];

    if (!secretHeader) {
      return reply.status(401).send({ error: 'Requisição não autorizada.', code: 'whatsapp_service_secret_required' });
    }
    if (!secureSecretEquals(secretHeader, WHATSAPP_SERVICE_SECRET)) {
      return reply.status(403).send({ error: 'Requisição não autorizada.', code: 'whatsapp_service_secret_invalid' });
    }

    const body = request.body as { planSlug?: string; phoneNumber?: string; leadEmail?: string };
    const selector = String(body?.planSlug || '').trim();
    const phoneNumber = String(body?.phoneNumber || '').trim();
    const leadEmail = String(body?.leadEmail || '').trim().toLowerCase() || null;

    if (!isValidE164(phoneNumber)) {
      return reply.status(400).send({ error: 'phoneNumber deve estar em formato E.164.', code: 'invalid_phone_number' });
    }
    if (!selector) {
      return reply.status(400).send({ error: 'Informe o plano desejado.', code: 'billing_plan_required' });
    }

    const validation = await validateBillingPlanForCheckout(selector);
    if (!validation.ok) return reply.status(validation.status).send(validation.error);
    const plan = validation.plan;

    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    const params: Record<string, unknown> = {
      mode: 'subscription',
      success_url: checkoutSuccessUrl(),
      cancel_url: STRIPE_CANCEL_URL,
      'line_items[0][price]': plan.stripe_price_id,
      'line_items[0][quantity]': 1,
      'metadata[source]': 'whatsapp_preauth',
      'metadata[phone_number]': phoneNumber,
      'metadata[plan_id]': plan.id,
      // No consent banner exists in the WhatsApp flow -- always denied, never assume consent nobody gave.
      'metadata[marketing_consent]': 'denied',
      'subscription_data[metadata][source]': 'whatsapp_preauth',
      'subscription_data[metadata][phone_number]': phoneNumber,
      'subscription_data[metadata][plan_id]': plan.id,
      allow_promotion_codes: true,
    };
    // Deliberately NOT set: metadata[user_id], subscription_data[metadata][user_id],
    // client_reference_id, customer -- there is no Fortify user yet. This absence is what
    // makes the checkout.session.completed handler take the whatsapp_preauth branch below
    // instead of the normal syncSubscriptionById(subscriptionId, null) no-op path.
    if (leadEmail) params.customer_email = leadEmail;

    const checkoutSession = await stripeRequest('/checkout/sessions', params);

    fastify.log.info({
      event: 'whatsapp_preauth_checkout_session_created',
      planId: plan.id,
      phoneNumber: maskForLog(phoneNumber),
      sessionId: maskForLog(checkoutSession.id),
    });

    return reply.send({ checkout_url: checkoutSession.url, session_id: checkoutSession.id });
  } catch (error: any) {
    fastify.log.error({
      event: 'whatsapp_preauth_checkout_session_failed',
      error: error?.message,
      status: error?.status,
    });
    return reply.status(error?.status && error.status < 500 ? 400 : 500).send({
      error: publicErrorMessage(error, 'Failed to create WhatsApp pre-auth checkout session'),
      code: 'whatsapp_preauth_checkout_failed',
    });
  }
});

// ---- Fortify Guard: EA do MetaTrader 5 ----
// O EA é a fonte de dados das contas (a MetaApi está escondida por enquanto).
// A chave do EA é UMA por trader e só serve para o EA: lê as regras e grava os
// dados das contas daquele trader. Guardamos só o hash; o texto aparece uma vez.
// O EA reconhece cada conta pelo login MT5: na primeira conexão de um login
// novo, ele se liga à conta mais antiga que o trader criou pela Biblioteca e que
// ainda está aguardando o EA.

function hashEaToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

const EA_FILE_PATH = process.env.EA_FILE_PATH || path.resolve(process.cwd(), 'ea', 'FortifyGuard.ex5');
const EA_EVALUATION_INTERVAL_MS = 5 * 60_000;
const eaLastEvaluation = new Map<string, { at: number; status: string }>();

fastify.post('/ea/token', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'ea-token', 10, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if ('error' in authResult) return reply.status(authResult.status).send(authResult.error);

    const entitlement = await getUserEntitlement(authResult.id);
    if (!entitlement.hasActivePaidPlan) {
      return reply.status(402).send({ error: 'O Fortify Guard faz parte dos planos pagos, a partir do Beginner.', code: 'plan_required' });
    }

    // Uma chave ativa por trader: gerar de novo invalida a anterior.
    await (supabase
      .from('ea_access_tokens' as any)
      .update({ revoked_at: new Date().toISOString() })
      .eq('user_id', authResult.id)
      .is('revoked_at', null) as any);

    const token = `ftf_${randomBytes(24).toString('base64url')}`;
    const { error } = await (supabase.from('ea_access_tokens' as any).insert({
      user_id: authResult.id,
      token_hash: hashEaToken(token),
      token_prefix: token.slice(0, 10),
    }) as any);
    if (error) throw error;

    fastify.log.info({ event: 'ea_token_created', userId: maskForLog(authResult.id) });
    return reply.send({ token, prefix: token.slice(0, 10) });
  } catch (error: any) {
    fastify.log.error({ event: 'ea_token_create_failed', error: error?.message });
    return reply.status(500).send({ error: 'Não foi possível gerar a chave do EA.', code: 'ea_token_failed' });
  }
});

// Download do EA só para quem tem plano pago (Beginner ou acima).
fastify.get('/ea/download', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'ea-download', 10, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if ('error' in authResult) return reply.status(authResult.status).send(authResult.error);

    const entitlement = await getUserEntitlement(authResult.id);
    if (!entitlement.hasActivePaidPlan) {
      return reply.status(402).send({ error: 'O download do Fortify Guard é liberado a partir do plano Beginner.', code: 'plan_required' });
    }
    if (!existsSync(EA_FILE_PATH)) {
      fastify.log.error({ event: 'ea_download_file_missing' });
      return reply.status(503).send({ error: 'O arquivo do EA não está disponível agora.', code: 'ea_file_missing' });
    }

    const file = await readFile(EA_FILE_PATH);
    fastify.log.info({ event: 'ea_downloaded', userId: maskForLog(authResult.id) });
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Disposition', 'attachment; filename="FortifyGuard.ex5"')
      .header('Cache-Control', 'no-store')
      .send(file);
  } catch (error: any) {
    fastify.log.error({ event: 'ea_download_failed', error: error?.message });
    return reply.status(500).send({ error: 'Não foi possível baixar o EA agora.', code: 'ea_download_failed' });
  }
});

type EaAccountResolution =
  | { kind: 'account'; account: JsonRecord }
  | { kind: 'none' }
  | { kind: 'ambiguous' }
  | { kind: 'removed' }
  | { kind: 'limit'; limit: number };

/** Ligar mais esta conta ao EA cabe no plano? Conta as outras já monitoradas. */
async function eaLinkFitsPlan(userId: string, accountId: string) {
  const entitlement = await getUserEntitlement(userId);
  const [accountsRes, connectionsRes] = await Promise.all([
    supabase.from('trading_accounts' as any).select('id, status, ea_status').eq('user_id', userId) as any,
    supabase
      .from('mt5_connections')
      .select('trading_account_id')
      .eq('user_id', userId)
      .in('connection_status', ['connected', 'connecting', 'syncing']) as any,
  ]);
  if (accountsRes.error) throw accountsRes.error;
  if (connectionsRes.error) throw connectionsRes.error;
  const connectionAccountIds = ((connectionsRes.data ?? []) as JsonRecord[])
    .map((row) => String(row.trading_account_id ?? ''))
    .filter(Boolean);
  const used = countAccountSlots((accountsRes.data ?? []) as SlotAccount[], connectionAccountIds, {
    includePending: false,
    excludeId: accountId,
  });
  return { fits: used < entitlement.accountLimit, limit: entitlement.accountLimit };
}

/** Confere, já com a conta ligada, se ela está entre as vagas do plano. */
async function eaLinkedWithinPlan(userId: string, accountId: string) {
  const entitlement = await getUserEntitlement(userId);
  const { data, error } = await (supabase
    .from('trading_accounts' as any)
    .select('id, status, ea_status, ea_linked_at')
    .eq('user_id', userId)
    .eq('ea_status', 'linked') as any);
  if (error) throw error;
  return {
    fits: isWithinPlanCapacity((data ?? []) as LinkedAccount[], accountId, entitlement.accountLimit),
    limit: entitlement.accountLimit,
  };
}

async function resolveEaAccount(
  userId: string,
  login: string,
  terminal: { server: string; broker: string; balance: number },
): Promise<EaAccountResolution> {
  const columns = 'id, user_id, nickname, mt5_login, start_balance, highest_equity, phase, ea_status, ea_linked_at, ea_tracking_started_at';
  const { data: loginRows, error: loginError } = await (supabase
    .from('trading_accounts' as any)
    .select(`${columns}, status`)
    .eq('user_id', userId)
    .eq('mt5_login', login)
    .order('created_at', { ascending: false }) as any);
  if (loginError) throw loginError;
  const byLogin = pickByLogin((loginRows ?? []) as JsonRecord[]);
  if (byLogin.kind === 'removed') return { kind: 'removed' };
  const linked = byLogin.kind === 'active' ? byLogin.account : null;
  // Conta de corretora nasce sem saldo inicial (o nível de proteção não tem valor):
  // o primeiro saldo que o terminal informa vira a base dos limites em %.
  const missingStart = (row: JsonRecord | null | undefined) => !(Number(row?.start_balance) > 0) && terminal.balance > 0;
  if (linked) {
    if (linked.ea_status === 'linked' && linked.ea_tracking_started_at) {
      const capacity = await eaLinkedWithinPlan(userId, linked.id);
      if (!capacity.fits) return { kind: 'limit', limit: capacity.limit };
      if (!missingStart(linked)) return { kind: 'account', account: linked };
      await (supabase.from('trading_accounts' as any).update({ start_balance: terminal.balance }).eq('id', linked.id) as any);
      return { kind: 'account', account: { ...linked, start_balance: terminal.balance } };
    }
    // Conta com este login ainda não ligada (o trader informou o login no site):
    // passa a ocupar vaga agora, então confere o plano.
    const check = await eaLinkFitsPlan(userId, linked.id);
    if (!check.fits) return { kind: 'limit', limit: check.limit };
    const now = new Date().toISOString();
    const patch: JsonRecord = {
      ea_status: 'linked',
      ea_linked_at: linked.ea_linked_at ?? now,
      ea_tracking_started_at: linked.ea_tracking_started_at ?? now,
    };
    if (terminal.server) patch.mt5_server = terminal.server;
    if (missingStart(linked)) patch.start_balance = terminal.balance;
    await (supabase.from('trading_accounts' as any).update(patch).eq('id', linked.id) as any);
    // Dois terminais ao mesmo tempo: confere de novo depois de ligar e desfaz o excedente.
    const capacity = await eaLinkedWithinPlan(userId, linked.id);
    if (!capacity.fits) {
      await (supabase.from('trading_accounts' as any).update({ ea_status: 'pending', ea_linked_at: null }).eq('id', linked.id) as any);
      return { kind: 'limit', limit: capacity.limit };
    }
    fastify.log.info({ event: 'ea_account_linked', tradingAccountId: maskForLog(linked.id), by: 'login' });
    return { kind: 'account', account: { ...linked, ...patch } };
  }

  const { data: pendingRows } = await (supabase
    .from('trading_accounts' as any)
    .select(`${columns}, prop_firm, created_at`)
    .eq('user_id', userId)
    .eq('ea_status', 'pending')
    .not('status', 'in', REMOVED_STATUS_FILTER)
    .order('created_at', { ascending: true }) as any);
  const pending = (pendingRows ?? []) as JsonRecord[];
  const pick = pickPendingAccount(pending as PendingCandidate[], terminal);
  if (pick.kind === 'none') return { kind: 'none' };
  if (pick.kind === 'ambiguous') {
    fastify.log.info({ event: 'ea_account_ambiguous', userId: maskForLog(userId), pending: pick.count });
    return { kind: 'ambiguous' };
  }

  const check = await eaLinkFitsPlan(userId, pick.id);
  if (!check.fits) {
    fastify.log.info({ event: 'ea_account_limit_reached', userId: maskForLog(userId), limit: check.limit });
    return { kind: 'limit', limit: check.limit };
  }

  const now = new Date().toISOString();
  const patch: JsonRecord = {
    mt5_login: login,
    mt5_server: terminal.server || null,
    ea_status: 'linked',
    ea_linked_at: now,
    ea_tracking_started_at: now,
  };
  if (missingStart(pending.find((row) => row.id === pick.id))) patch.start_balance = terminal.balance;
  // Só liga se ainda estiver aguardando (dois terminais ao mesmo tempo não pegam a mesma conta).
  const { data: claimed } = await (supabase
    .from('trading_accounts' as any)
    .update(patch)
    .eq('id', pick.id)
    .eq('ea_status', 'pending')
    .select(columns)
    .maybeSingle() as any);
  if (!claimed) return { kind: 'none' };
  const capacity = await eaLinkedWithinPlan(userId, pick.id);
  if (!capacity.fits) {
    await (supabase
      .from('trading_accounts' as any)
      .update({ ea_status: 'pending', mt5_login: '', ea_linked_at: null, ea_tracking_started_at: null })
      .eq('id', pick.id) as any);
    return { kind: 'limit', limit: capacity.limit };
  }
  fastify.log.info({ event: 'ea_account_linked', tradingAccountId: maskForLog(pick.id), by: 'match' });
  return { kind: 'account', account: claimed };
}

async function persistEaData(input: {
  userId: string;
  account: JsonRecord;
  login: string;
  server: string;
  broker: string;
  live: { balance: number; equity: number; days: ReturnType<typeof sanitizeEaDays>; now: Date; today: string };
  trades: ReturnType<typeof sanitizeEaTrades>;
  positions: ReturnType<typeof sanitizeEaPositions>;
  initialBalance: number | null;
}) {
  const { userId, account, login, server, broker, live } = input;
  const nowIso = live.now.toISOString();
  const trackingStart = new Date(account.ea_tracking_started_at || nowIso);

  // Uma conexão por conta. Conta que já tinha MetaApi reaproveita a mesma linha.
  const { data: existing } = await (supabase
    .from('mt5_connections' as any)
    .select('id')
    .eq('trading_account_id', account.id)
    .maybeSingle() as any);
  let connectionId = existing?.id as string | undefined;
  if (connectionId) {
    await (supabase
      .from('mt5_connections' as any)
      .update({ connection_status: 'connected', last_sync_at: nowIso, sync_error: null })
      .eq('id', connectionId) as any);
  } else {
    const { data: created, error } = await (supabase
      .from('mt5_connections' as any)
      .insert({
        user_id: userId,
        trading_account_id: account.id,
        account_name: String(account.nickname || `Conta MT5 ${login}`),
        mt5_login: login,
        mt5_server: server || 'MT5',
        broker_name: broker || server || 'MT5',
        provider: 'fortify_guard',
        provider_account_id: null,
        connection_status: 'connected',
        last_sync_at: nowIso,
      })
      .select('id')
      .single() as any);
    if (error) throw new Error(`conexão: ${error.message}`);
    connectionId = created.id;
  }

  const snapshots = snapshotRowsSince(live.days, live, trackingStart);
  if (snapshots.length > 0) {
    const { error } = await (supabase
      .from('mt5_account_snapshots' as any)
      .upsert(
        snapshots.map((row) => ({ connection_id: connectionId, ...row, created_at: nowIso })),
        { onConflict: 'connection_id,date' },
      ) as any);
    if (error) throw new Error(`snapshots: ${error.message}`);
  }

  await (supabase.from('mt5_positions' as any).delete().eq('connection_id', connectionId) as any);
  if (input.positions.length > 0) {
    const { error } = await (supabase
      .from('mt5_positions' as any)
      .insert(positionRows(input.positions, live.now).map((row) => ({ connection_id: connectionId, ...row }))) as any);
    if (error) throw new Error(`posições: ${error.message}`);
  }

  const tradeRows = tradeRowsSince(input.trades, trackingStart);
  if (tradeRows.length > 0) {
    const { data: known } = await (supabase
      .from('mt5_trades' as any)
      .select('ticket')
      .eq('connection_id', connectionId)
      .in('ticket', tradeRows.map((row) => row.ticket)) as any);
    const knownTickets = new Set((known ?? []).map((row: any) => Number(row.ticket)));
    const fresh = tradeRows.filter((row) => !knownTickets.has(row.ticket));
    if (fresh.length > 0) {
      const { error } = await (supabase
        .from('mt5_trades' as any)
        .insert(fresh.map((row) => ({ connection_id: connectionId, ...row }))) as any);
      if (error) throw new Error(`operações: ${error.message}`);
    }
  }

  const today = snapshots[snapshots.length - 1];
  const startBalance = toNumber(account.start_balance, 0) > 0 ? toNumber(account.start_balance, 0) : input.initialBalance ?? live.balance;
  const tradedDays = live.days.filter((day) => day.traded).map((day) => day.date).sort();
  if (today) {
    await (supabase.from('account_daily_snapshots' as any).upsert(
      {
        user_id: userId,
        trading_account_id: account.id,
        date: today.date,
        balance: today.balance,
        equity: today.equity,
        daily_pnl: today.daily_pnl,
        floating_pnl: today.floating_pnl,
        drawdown: today.drawdown,
        max_balance: today.max_balance,
        created_at: nowIso,
      },
      { onConflict: 'trading_account_id,date' },
    ) as any);
  }

  await (supabase
    .from('trading_accounts' as any)
    .update({
      start_balance: startBalance,
      current_balance: live.balance,
      current_equity: live.equity,
      highest_equity: Math.max(toNumber(account.highest_equity, 0), live.equity, today?.max_balance ?? 0),
      daily_loss_used: Math.max(0, -(today?.daily_pnl ?? 0) - Math.min(0, today?.floating_pnl ?? 0)),
      total_loss_used: Math.max(0, startBalance - live.equity),
      trading_days_count: tradedDays.length,
      last_trading_date: tradedDays.at(-1) ?? null,
      mt5_connection_status: 'connected',
      mt5_last_sync_at: nowIso,
      mt5_sync_error: null,
      ea_last_seen_at: nowIso,
    })
    .eq('id', account.id) as any);

  return connectionId as string;
}

// Chamado pelo EA a cada ~15s. Responde em texto (ver serializeEaFeed), sempre 200
// com linha ERR em caso de erro previsto: o EA mostra a mensagem no painel.
fastify.post('/ea/feed', async (request, reply) => {
  reply.header('Content-Type', 'text/plain; charset=utf-8');
  const fail = (code: string, message: string) => reply.send(serializeEaError(code, message));
  try {
    const limit = checkRateLimit(request, 'ea-feed', 60, 60_000);
    if (!limit.allowed) return fail('rate_limited', 'Muitas consultas seguidas. Aguarde alguns segundos.');

    const header = request.headers['x-fortify-ea-token'];
    const token = String(Array.isArray(header) ? header[0] : header || '').trim();
    if (!/^ftf_[A-Za-z0-9_-]{20,64}$/.test(token)) {
      return fail('token_missing', 'Cole no EA a chave gerada na página Fortify Guard.');
    }

    const { data: tokenRow } = await (supabase
      .from('ea_access_tokens' as any)
      .select('id, user_id, revoked_at, last_used_at')
      .eq('token_hash', hashEaToken(token))
      .maybeSingle() as any);
    if (!tokenRow || tokenRow.revoked_at) {
      return fail('token_invalid', 'Chave inválida ou substituída. Gere uma nova na página Fortify Guard.');
    }

    const body = (request.body ?? {}) as JsonRecord;
    const login = String(body.login ?? '').trim();
    const server = String(body.server ?? '').trim().slice(0, 120);
    const broker = String(body.company ?? '').trim().slice(0, 120);
    const balance = Number(body.balance);
    const equity = Number(body.equity);
    if (!/^\d{3,20}$/.test(login) || !Number.isFinite(balance) || !Number.isFinite(equity)) {
      return fail('bad_request', 'O EA enviou dados incompletos da conta.');
    }

    const entitlement = await getUserEntitlement(tokenRow.user_id);
    if (!entitlement.hasActivePaidPlan) {
      return fail('plan_inactive', 'Assinatura Fortify inativa. Renove para continuar vendo as regras no MT5.');
    }

    const resolution = await resolveEaAccount(tokenRow.user_id, login, { server, broker, balance });
    if (resolution.kind === 'limit') return fail('account_limit', accountLimitMessage(resolution.limit));
    if (resolution.kind === 'removed') return fail('no_account', removedAccountMessage(login));
    if (resolution.kind === 'ambiguous') return fail('choose_account', ambiguousAccountMessage(login));
    if (resolution.kind === 'none') {
      return fail(
        'no_account',
        `A conta MT5 ${login} ainda não está no Fortify. Na Biblioteca de Mesas, escolha a mesa ou a corretora da conta (ou "Outra corretora MT5"): o EA conecta sozinho.`,
      );
    }
    const account = resolution.account;

    const binding = await canonicalEvaluationStore.loadActiveBinding(account.id, tokenRow.user_id);
    if (!binding || binding.binding_status !== 'active') {
      return fail('no_binding', 'Escolha a mesa ou a corretora desta conta na Biblioteca de Mesas para o EA mostrar as regras.');
    }
    const integrity = verifyBindingSnapshot(binding);
    if (!integrity.ok) {
      return fail('snapshot_invalid', 'As regras desta conta precisam ser escolhidas de novo na Biblioteca de Mesas.');
    }

    const { data: prefRow } = await (supabase
      .from('ea_rule_preferences' as any)
      .select('rule_keys, warning_pct, critical_pct, account_stage')
      .eq('trading_account_id', account.id)
      .maybeSingle() as any);
    const preferences: EaPreferences = {
      ruleKeys: Array.isArray(prefRow?.rule_keys) ? prefRow.rule_keys.filter(isEaRuleKey) : null,
      stage: prefRow?.account_stage === 'funded' || prefRow?.account_stage === 'evaluation' ? prefRow.account_stage : null,
      warningPct: Number(prefRow?.warning_pct ?? 70),
      criticalPct: Number(prefRow?.critical_pct ?? 85),
    };

    // EA 1.60+: o trader ligou/desligou regras na aba Configurações do MT5.
    let eaNotice: string | undefined;
    const requestedKeys = sanitizeEaRuleKeys(body.setRuleKeys);
    if (requestedKeys) {
      const { error: saveError } = await (supabase.from('ea_rule_preferences' as any).upsert(
        {
          trading_account_id: account.id,
          user_id: tokenRow.user_id,
          rule_keys: requestedKeys,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'trading_account_id' },
      ) as any);
      if (saveError) {
        fastify.log.error({ event: 'ea_preferences_save_failed', tradingAccountId: maskForLog(account.id), error: saveError.message });
        eaNotice = 'Não foi possível salvar a escolha agora. Tente de novo ou mude pelo site.';
      } else {
        preferences.ruleKeys = requestedKeys;
      }
    }

    const peakEquity = Number(body.peakEquity);
    const live = {
      balance,
      equity,
      days: sanitizeEaDays(body.days),
      peakEquity: Number.isFinite(peakEquity) && peakEquity > 0 ? peakEquity : null,
      // EA 1.50+: maior trade fechado do histórico (consistência por trade).
      bestTrade: body.bestTrade === undefined || body.bestTrade === null || !Number.isFinite(Number(body.bestTrade)) ? null : Number(body.bestTrade),
      // EA 1.72+: calendário da mesa e saques lidos do histórico do terminal.
      ...sanitizeEaDayInfo(body),
      now: new Date(),
    };
    const eaToday = resolveEaDay(binding.rule_snapshot.propFirm?.slug, live).today;
    const accountContext = {
      startBalance: toNullableNumber(account.start_balance),
      highestEquity: toNullableNumber(account.highest_equity),
      phase: account.phase ?? null,
      stage: preferences.stage,
    };
    const evaluation = evaluateForEa(binding, accountContext, live);
    const feed = buildEaFeed({ binding, evaluation, live, account: accountContext, preferences });

    // Gravar os dados não pode atrasar nem derrubar o painel do trader.
    const initialBalance = parseInitialBalance(binding.rule_snapshot.accountSize.initialBalance);
    void persistEaData({
      userId: tokenRow.user_id,
      account,
      login,
      server,
      broker,
      live: { ...live, today: eaToday },
      trades: sanitizeEaTrades(body.trades),
      positions: sanitizeEaPositions(body.positions),
      initialBalance,
    })
      .then(async (connectionId) => {
        const last = eaLastEvaluation.get(account.id);
        const due = !last || Date.now() - last.at >= EA_EVALUATION_INTERVAL_MS || last.status !== evaluation.overallStatus;
        if (!due) return;
        eaLastEvaluation.set(account.id, { at: Date.now(), status: evaluation.overallStatus });
        await canonicalEvaluationStore.insertEvaluation(
          buildCanonicalEvaluationInsert({
            binding,
            userId: tokenRow.user_id,
            tradingAccountId: account.id,
            connectionId,
            evaluation,
            evaluatedAt: live.now,
            inputSummary: { source: 'fortify_guard', snapshotIntegrity: 'verified', dayCount: live.days.length },
          }),
        );
      })
      .catch((error: any) => {
        fastify.log.error({ event: 'ea_persist_failed', tradingAccountId: maskForLog(account.id), error: error?.message });
      });

    const lastUsed = tokenRow.last_used_at ? Date.parse(tokenRow.last_used_at) : 0;
    if (Date.now() - lastUsed > 60_000) {
      void (supabase.from('ea_access_tokens' as any).update({ last_used_at: new Date().toISOString() }).eq('id', tokenRow.id) as any);
    }

    return reply.send(serializeEaFeed(eaNotice ? { ...feed, notice: eaNotice } : feed));
  } catch (error: any) {
    fastify.log.error({ event: 'ea_feed_failed', error: error?.message });
    return fail('server_error', 'O Fortify não respondeu agora. O EA tenta de novo sozinho.');
  }
});

// ---- Checkout direto da pagina de planos, sem login ----
// O visitante clica em Assinar e vai direto para a Stripe. Nao existe usuario Fortify ainda:
// a conta so nasce depois que a Stripe confirma o pagamento (webhook assinado ou a consulta
// de status abaixo, que tambem confere o pagamento na Stripe), pelo e-mail coletado la.
const SITE_GUEST_SOURCE = 'site_guest';
// So o catalogo comercial pode ser comprado sem login: nada de Enterprise, anual ou legado.
/**
 * Com cupom, a sessão já nasce com o desconto do plano. Sem cupom, a página da Stripe mostra
 * o campo de código, onde valem os códigos de cada plano (FORTIFYBEGINNER, FORTIFYADVANCED,
 * FORTIFYPRO). A Stripe não aceita os dois juntos.
 */
function checkoutDiscountParams(coupon: ReturnType<typeof resolveCheckoutCoupon>): Record<string, unknown> {
  if (coupon?.ok) {
    return {
      'discounts[0][coupon]': coupon.stripeCouponId,
      'metadata[coupon_code]': coupon.code,
      'subscription_data[metadata][coupon_code]': coupon.code,
    };
  }
  return { allow_promotion_codes: true };
}

const SITE_GUEST_PLAN_IDS = new Set([
  'beginner_monthly',
  'advanced_monthly',
  'pro_monthly',
  'beginner_semiannual',
  'advanced_semiannual',
  'pro_semiannual',
]);

function publicSiteOrigin() {
  // STRIPE_SUCCESS_URL ja aponta para o app publicado; PUBLIC_APP_URL e o fallback.
  try {
    return new URL(STRIPE_SUCCESS_URL.replace('{CHECKOUT_SESSION_ID}', 'x')).origin;
  } catch {
    return PUBLIC_APP_URL.replace(/\/+$/, '');
  }
}

function maskEmail(email: string) {
  const [local, domain] = email.split('@');
  if (!local || !domain) return '';
  return `${local.slice(0, 2)}***@${domain}`;
}

fastify.post('/billing/guest-checkout-session', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'site-guest-checkout', 10, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const body = request.body as { planSlug?: string; marketingConsent?: boolean; coupon?: string };
    const selector = String(body?.planSlug || '').trim();
    if (!selector) {
      return reply.status(400).send({ error: 'Informe o plano desejado.', code: 'billing_plan_required' });
    }

    const validation = await validateBillingPlanForCheckout(selector);
    if (!validation.ok) return reply.status(validation.status).send(validation.error);
    const plan = validation.plan;

    if (!SITE_GUEST_PLAN_IDS.has(plan.id)) {
      return reply.status(400).send({ error: 'Plano indisponível para compra pelo site.', code: 'plan_not_for_sale' });
    }

    const coupon = resolveCheckoutCoupon(body?.coupon, plan.slug || plan.id);
    if (coupon && !coupon.ok) {
      return reply.status(400).send({ error: coupon.message, code: 'coupon_invalid' });
    }

    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    const origin = publicSiteOrigin();
    const marketingConsent = body?.marketingConsent === true ? 'granted' : 'denied';
    const checkoutSession = await stripeRequest('/checkout/sessions', {
      mode: 'subscription',
      success_url: `${origin}/checkout/sucesso?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/vendas/planos?checkout=cancel`,
      'line_items[0][price]': plan.stripe_price_id,
      'line_items[0][quantity]': 1,
      'metadata[source]': SITE_GUEST_SOURCE,
      'metadata[plan_id]': plan.id,
      'metadata[plan_slug]': plan.slug || plan.id,
      'metadata[marketing_consent]': marketingConsent,
      'subscription_data[metadata][source]': SITE_GUEST_SOURCE,
      'subscription_data[metadata][plan_id]': plan.id,
      'subscription_data[metadata][plan_slug]': plan.slug || plan.id,
      ...checkoutDiscountParams(coupon),
    });
    // Deliberadamente sem metadata[user_id], client_reference_id e customer: e essa ausencia
    // que leva o webhook ao ramo site_guest, que cria ou acha a conta pelo e-mail pago.

    fastify.log.info({
      event: 'site_guest_checkout_session_created',
      planId: plan.id,
      sessionId: maskForLog(checkoutSession.id),
    });

    return reply.send({
      checkout_url: checkoutSession.url,
      session_id: checkoutSession.id,
      coupon_applied: coupon?.ok ? coupon.code : null,
    });
  } catch (error: any) {
    fastify.log.error({ event: 'site_guest_checkout_session_failed', error: error?.message, status: error?.status });
    return reply.status(error?.status && error.status < 500 ? 400 : 500).send({
      error: publicErrorMessage(error, 'Falha ao criar checkout Stripe.'),
      code: 'site_guest_checkout_failed',
    });
  }
});

// Cria (ou acha) a conta do comprador pelo e-mail do pagamento. So e chamada com uma sessao
// de checkout ja paga, conferida na Stripe. Idempotente: webhook e pagina de sucesso podem
// chegar juntos, e quem perder a corrida acha a conta que o outro criou.
async function resolveSiteGuestUser(session: JsonRecord): Promise<{ userId: string; email: string } | null> {
  const email = String(session.customer_details?.email || '').trim().toLowerCase();
  if (!email) {
    fastify.log.error({ event: 'site_guest_missing_email', sessionId: maskForLog(session.id) });
    return null;
  }

  const existing = await findAuthUserByEmail(email);
  if (existing) return { userId: existing.id, email };

  const { data, error } = await supabase.auth.admin.createUser({
    email,
    email_confirm: true, // confiavel: acabou de pagar na Stripe com este e-mail
    user_metadata: { source: SITE_GUEST_SOURCE, checkout_session_id: String(session.id || '') },
  });
  if (error || !data.user) {
    const raced = await findAuthUserByEmail(email);
    if (raced) return { userId: raced.id, email };
    fastify.log.error({ event: 'site_guest_create_user_failed', error: error?.message, sessionId: maskForLog(session.id) });
    return null;
  }
  return { userId: data.user.id, email };
}

// A pagina /checkout/sucesso consulta aqui ate o pagamento estar confirmado. So devolve link
// de entrada para a conta que ESTA sessao criou e que nunca entrou: quem paga usando o e-mail
// de uma conta que ja existe nao ganha acesso a ela, precisa entrar com a propria senha.
fastify.get('/billing/guest-checkout-status', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'site-guest-status', 40, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const sessionId = getQueryParam(request, 'session_id');
    if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
      return reply.status(400).send({ error: 'Sessão de checkout inválida.', code: 'invalid_checkout_session' });
    }
    if (!STRIPE_SECRET_KEY) {
      return reply.status(503).send(stripeConfigError());
    }

    let session: JsonRecord;
    try {
      session = await stripeGet(`/checkout/sessions/${encodeURIComponent(sessionId)}`);
    } catch {
      return reply.status(404).send({ error: 'Sessão de checkout não encontrada.', code: 'checkout_session_not_found' });
    }
    if (String(session.metadata?.source || '') !== SITE_GUEST_SOURCE) {
      return reply.status(404).send({ error: 'Sessão de checkout não encontrada.', code: 'checkout_session_not_found' });
    }

    const paid = session.status === 'complete' && ['paid', 'no_payment_required'].includes(String(session.payment_status));
    if (!paid) return reply.send({ state: 'pending' });

    const resolved = await resolveSiteGuestUser(session);
    if (!resolved) return reply.send({ state: 'manual_review' });

    const { data: userData } = await supabase.auth.admin.getUserById(resolved.userId);
    const user = userData?.user;
    const createdBySession =
      user?.user_metadata?.source === SITE_GUEST_SOURCE &&
      user?.user_metadata?.checkout_session_id === session.id &&
      !user?.last_sign_in_at;
    if (!createdBySession) {
      return reply.send({ state: 'existing_account', email: maskEmail(resolved.email) });
    }

    const { data: linkData, error: linkError } = await supabase.auth.admin.generateLink({
      type: 'magiclink',
      email: resolved.email,
      options: { redirectTo: `${publicSiteOrigin()}/dashboard` },
    });
    const loginUrl = linkData?.properties?.action_link;
    if (linkError || !loginUrl) {
      fastify.log.error({ event: 'site_guest_magic_link_failed', error: linkError?.message });
      return reply.send({ state: 'existing_account', email: maskEmail(resolved.email) });
    }

    return reply.send({ state: 'ready', login_url: loginUrl });
  } catch (error: any) {
    fastify.log.error({ event: 'site_guest_status_failed', error: error?.message });
    return reply.status(500).send({ error: 'Não foi possível confirmar o pagamento agora.', code: 'site_guest_status_failed' });
  }
});

async function findAuthUserByEmail(email: string): Promise<{ id: string; email: string } | null> {
  const normalized = email.trim().toLowerCase();
  const perPage = 1000;
  for (let page = 1; page <= 20; page++) {
    // Cap: 20k users. supabase-js has no verified server-side email filter for
    // admin.listUsers in this SDK version -- revisit if the user base grows past this.
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const match = (data.users || []).find((u: any) => String(u.email || '').toLowerCase() === normalized);
    if (match) return { id: match.id, email: match.email as string };
    if ((data.users || []).length < perPage) break;
  }
  return null;
}

// Only reached from the checkout.session.completed webhook branch below, which only runs
// after Stripe's own signature verification confirms a real, completed payment. See the
// safety analysis in the plan file for why this is the one place in the app where an
// unauthenticated flow can result in a new Fortify account.
async function resolveWhatsAppPreauthUser(
  session: JsonRecord,
): Promise<{ userId: string; magicLink: string | null } | null> {
  const email = String(session.customer_details?.email || '').trim().toLowerCase();
  const phoneNumber = String(session.metadata?.phone_number || '').trim();

  if (!email) {
    fastify.log.error({
      event: 'whatsapp_preauth_missing_email',
      sessionId: maskForLog(session.id),
      phoneNumber: maskForLog(phoneNumber),
    });
    return null; // payment succeeded but we cannot link an account -- needs manual ops follow-up
  }

  let userId: string;
  const existing = await findAuthUserByEmail(email);
  if (existing) {
    userId = existing.id;
  } else {
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      email_confirm: true, // trusted: they just completed a real Stripe payment
      user_metadata: { source: 'whatsapp_preauth', phone_number: phoneNumber },
    });
    if (error || !data.user) {
      fastify.log.error({
        event: 'whatsapp_preauth_create_user_failed',
        error: error?.message,
        phoneNumber: maskForLog(phoneNumber),
      });
      return null;
    }
    userId = data.user.id;
  }

  if (phoneNumber) {
    const { data: existingProfile } = await (supabase
      .from('user_profiles' as any)
      .select('phone')
      .eq('user_id', userId)
      .maybeSingle() as any);
    if (!existingProfile?.phone) {
      await (supabase
        .from('user_profiles' as any)
        .upsert({ user_id: userId, phone: phoneNumber, updated_at: new Date().toISOString() }, { onConflict: 'user_id' }) as any);
    }

    await (supabase
      .from('whatsapp_conversations' as any)
      .update({ linked_user_id: userId, stage: 'converted_paid', updated_at: new Date().toISOString() })
      .eq('phone_number', phoneNumber) as any);
  }

  let magicLink: string | null = null;
  try {
    const { data: linkData, error: linkError } = await supabase.auth.admin.generateLink({
      type: 'magiclink',
      email,
      options: { redirectTo: `${PUBLIC_APP_URL}/dashboard` },
    });
    if (linkError) throw linkError;
    magicLink = linkData?.properties?.action_link || null;
  } catch (linkErr: any) {
    fastify.log.error({
      event: 'whatsapp_preauth_magic_link_failed',
      error: linkErr?.message,
      userId: maskForLog(userId),
    });
  }

  return { userId, magicLink };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value.trim().toLowerCase()).digest('hex');
}

// Server-side purchase signal for Meta Ads, fired alongside the client-side Pixel using the
// same eventId (the Stripe checkout session id) so Meta deduplicates the two into one
// conversion. No-ops if the Pixel isn't configured yet -- never throws, webhook must still 200.
async function sendMetaCapiPurchaseEvent(params: {
  eventId: string;
  email?: string | null;
  phone?: string | null;
  value: number;
  currency: string;
}): Promise<void> {
  if (!META_PIXEL_ID || !META_CAPI_ACCESS_TOKEN) return;
  const userData: Record<string, unknown> = {};
  if (params.email) userData.em = [sha256Hex(params.email)];
  if (params.phone) userData.ph = [sha256Hex(params.phone.replace(/[^\d]/g, ''))];

  const response = await fetchWithTimeout(
    `https://graph.facebook.com/v19.0/${encodeURIComponent(META_PIXEL_ID)}/events?access_token=${encodeURIComponent(META_CAPI_ACCESS_TOKEN)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: [
          {
            event_name: 'Purchase',
            event_time: Math.floor(Date.now() / 1000),
            event_id: params.eventId,
            action_source: 'website',
            user_data: userData,
            custom_data: { value: params.value, currency: params.currency },
          },
        ],
      }),
    },
  );
  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new Error(`meta_capi_${response.status}: ${errorBody.slice(0, 200)}`);
  }
}

// Espelho server-side do `purchase` que o cliente também envia.
//
// ATENCAO -- o comentario anterior dizia "same transactionId for dedup", e isso
// NAO e verdade: o GA4 nao deduplica cliente-vs-servidor por transaction_id
// como o Meta faz por event_id. O Meta deduplica de fato (mesmo event_id); o
// GA4 nao, e ainda por cima este envio usa um client_id sintetico
// (`server.<sessionId>`), que nao corresponde ao client_id real do navegador --
// entao a sessao de origem tambem se perde na atribuicao.
//
// Consequencia pratica: se GA4_MEASUREMENT_ID e GA4_API_SECRET forem
// preenchidos ENQUANTO a tag de purchase do GA4 estiver ativa no GTM, a
// receita conta em dobro no GA4 e na importacao de conversao do Google Ads.
//
// Decisao: manter o client-side como fonte unica do purchase no GA4 (ele tem o
// client_id de verdade, logo atribuicao correta) e deixar estas duas variaveis
// VAZIAS. Isto aqui fica como recurso de contingencia -- se um dia for ligado,
// desligar antes a tag de purchase do GA4 no GTM.
//
// O Meta CAPI acima e caso diferente: la o envio server-side vale a pena, e
// deduplica certo pelo event_id.
//
// Nao faz nada se o GA4 nao estiver configurado -- e nunca lanca, o webhook
// precisa responder 200 de qualquer forma.
async function sendGa4MeasurementProtocolPurchaseEvent(params: {
  transactionId: string;
  value: number;
  currency: string;
}): Promise<void> {
  if (!GA4_MEASUREMENT_ID || !GA4_API_SECRET) return;

  const response = await fetchWithTimeout(
    `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(GA4_MEASUREMENT_ID)}&api_secret=${encodeURIComponent(GA4_API_SECRET)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // GA4 Measurement Protocol requires a client_id -- server-side purchases have no
        // browser client_id, so a stable pseudo-id derived from the transaction keeps this
        // valid without needing to thread the real GA client_id through Stripe metadata.
        client_id: `server.${params.transactionId}`,
        events: [
          {
            name: 'purchase',
            params: {
              transaction_id: params.transactionId,
              value: params.value,
              currency: params.currency,
            },
          },
        ],
      }),
    },
  );
  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new Error(`ga4_mp_${response.status}: ${errorBody.slice(0, 200)}`);
  }
}

fastify.post('/billing/webhook', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'billing-webhook', 180, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    if (!STRIPE_WEBHOOK_SECRET) {
      return reply.status(503).send(stripeWebhookConfigError());
    }

    const rawBody = (request as any).rawBody as Buffer | undefined;
    const signatureHeader = Array.isArray(request.headers['stripe-signature'])
      ? request.headers['stripe-signature'][0]
      : request.headers['stripe-signature'];

    if (!rawBody || !verifyStripeWebhookSignature(rawBody, signatureHeader)) {
      return reply.status(400).send({
        error: 'Invalid Stripe webhook signature',
        code: 'stripe_signature_invalid',
      });
    }

    const event = JSON.parse(rawBody.toString('utf8')) as JsonRecord;
    const eventType = String(event.type || '');
    const object = event.data?.object || {};

    fastify.log.info({
      event: 'stripe_webhook_received',
      stripeEventId: maskForLog(event.id),
      type: eventType,
    });

    if (eventType === 'checkout.session.completed') {
      const subscriptionId = getStripeId(object.subscription);
      let fallbackUserId = object.metadata?.user_id || object.client_reference_id || null;

      if (String(object.metadata?.source || '') === 'whatsapp_preauth' && !object.metadata?.user_id) {
        const resolved = await resolveWhatsAppPreauthUser(object);
        if (resolved) {
          fallbackUserId = resolved.userId;

          // Backfill the REAL Stripe subscription's metadata -- without this, every future
          // push webhook (customer.subscription.updated, invoice.payment_succeeded) has no
          // subscription.metadata.user_id, and this handler only ever passes a
          // fallbackUserId explicitly on THIS event. This backfill makes all later syncs
          // behave identically to the authenticated checkout path.
          if (subscriptionId && STRIPE_SECRET_KEY) {
            try {
              await stripeRequest(`/subscriptions/${encodeURIComponent(subscriptionId)}`, {
                'metadata[user_id]': resolved.userId,
                'metadata[source]': 'whatsapp_preauth',
              });
            } catch (backfillError: any) {
              fastify.log.error({
                event: 'whatsapp_preauth_metadata_backfill_failed',
                error: backfillError?.message,
              });
            }
          }

          // Queue the confirmation (+ magic link, if it succeeded) for the whatsapp-agent
          // service to deliver -- the gateway never talks to WhatsApp/Baileys directly.
          const phoneNumber = String(object.metadata?.phone_number || '').trim();
          if (phoneNumber) {
            const { data: conversation } = await (supabase
              .from('whatsapp_conversations' as any)
              .select('id')
              .eq('phone_number', phoneNumber)
              .maybeSingle() as any);
            const conversationId =
              conversation?.id ||
              (
                await (supabase
                  .from('whatsapp_conversations' as any)
                  .insert({ phone_number: phoneNumber, linked_user_id: resolved.userId, stage: 'converted_paid' })
                  .select('id')
                  .single() as any)
              ).data?.id;

            if (conversationId) {
              const confirmationText = resolved.magicLink
                ? `Pagamento confirmado! Seu acesso Fortify está pronto. Entre com um toque: ${resolved.magicLink}`
                : 'Pagamento confirmado! Seu acesso Fortify está pronto -- acesse pelo app com seu e-mail.';
              await (supabase.from('whatsapp_messages' as any).insert({
                conversation_id: conversationId,
                role: 'assistant',
                content: confirmationText,
                delivery_status: 'pending',
              }) as any);
            }
          }
        }
      }

      if (String(object.metadata?.source || '') === SITE_GUEST_SOURCE && !object.metadata?.user_id) {
        const resolved = await resolveSiteGuestUser(object);
        if (resolved) {
          fallbackUserId = resolved.userId;
          // Mesmo motivo do ramo whatsapp_preauth: os proximos webhooks da assinatura so
          // acham o usuario pelo subscription.metadata.user_id.
          if (subscriptionId && STRIPE_SECRET_KEY) {
            try {
              await stripeRequest(`/subscriptions/${encodeURIComponent(subscriptionId)}`, {
                'metadata[user_id]': resolved.userId,
                'metadata[source]': SITE_GUEST_SOURCE,
              });
            } catch (backfillError: any) {
              fastify.log.error({ event: 'site_guest_metadata_backfill_failed', error: backfillError?.message });
            }
          }
        }
      }

      if (subscriptionId && STRIPE_SECRET_KEY) {
        await syncSubscriptionById(subscriptionId, fallbackUserId);
      }

      // Server-side conversion signal, mirroring whatever the client Pixel/GA4 already fired
      // on the /dashboard success redirect -- covers ad blockers, Safari ITP, and tabs closed
      // before the client-side event has a chance to send. Gated on marketing_consent so this
      // never fires for a lead who didn't opt in. Never throws: a tracking failure must not
      // fail the webhook itself (Stripe would retry a real payment confirmation otherwise).
      if (String(object.metadata?.marketing_consent || '') === 'granted') {
        const sessionId = String(object.id || '');
        const value = Number(object.amount_total ?? 0) / 100;
        const currency = String(object.currency || 'brl').toUpperCase();
        const email = object.customer_details?.email ? String(object.customer_details.email) : null;
        const phone = object.customer_details?.phone ? String(object.customer_details.phone) : null;

        const [metaResult, ga4Result] = await Promise.allSettled([
          sendMetaCapiPurchaseEvent({ eventId: sessionId, email, phone, value, currency }),
          sendGa4MeasurementProtocolPurchaseEvent({ transactionId: sessionId, value, currency }),
        ]);
        if (metaResult.status === 'fulfilled') {
          fastify.log.info({ event: 'meta_capi_purchase_sent', sessionId: maskForLog(sessionId) });
        } else {
          fastify.log.error({ event: 'meta_capi_purchase_failed', sessionId: maskForLog(sessionId), error: metaResult.reason?.message });
        }
        if (ga4Result.status === 'fulfilled') {
          fastify.log.info({ event: 'ga4_mp_purchase_sent', sessionId: maskForLog(sessionId) });
        } else {
          fastify.log.error({ event: 'ga4_mp_purchase_failed', sessionId: maskForLog(sessionId), error: ga4Result.reason?.message });
        }
      }
    } else if (
      eventType === 'customer.subscription.created' ||
      eventType === 'customer.subscription.updated' ||
      eventType === 'customer.subscription.deleted'
    ) {
      await upsertSubscriptionFromStripe(object);
    } else if (eventType === 'invoice.payment_succeeded') {
      await handleInvoicePaymentSucceeded(object);
    } else if (eventType === 'invoice.payment_failed' || eventType === 'invoice.payment_action_required') {
      await handleInvoicePaymentFailed(object);
    }

    return reply.send({ received: true });
  } catch (error: any) {
    fastify.log.error({
      event: 'stripe_webhook_failed',
      ...safeErrorMetadata(error),
    });
    return reply.status(500).send({
      error: 'Failed to process Stripe webhook',
      code: 'stripe_webhook_failed',
    });
  }
});

fastify.post('/metaapi/connect', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'metaapi-connect', 20, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const body = request.body as {
      accountName?: string;
      mt5Login?: string;
      mt5Server?: string;
      brokerName?: string;
      mt5Password?: string;
      tradingAccountId?: string | null;
      userId?: string;
    };

    const accountName = String(body?.accountName ?? '').trim();
    const mt5Login = String(body?.mt5Login ?? '').trim();
    const mt5Server = String(body?.mt5Server ?? '').trim();
    const brokerName = String(body?.brokerName ?? '').trim() || 'Unknown';
    const mt5Password = String(body?.mt5Password ?? '');
    const tradingAccountId =
      typeof body?.tradingAccountId === 'string' && body.tradingAccountId.trim().length > 0
        ? body.tradingAccountId.trim()
        : null;
    const userId = String(body?.userId ?? '').trim();

    if (
      !isBoundedText(body?.accountName, 100) ||
      typeof body?.mt5Login !== 'string' ||
      !/^\d{1,32}$/.test(mt5Login) ||
      !isBoundedText(body?.mt5Server, 128) ||
      (body?.brokerName !== undefined && !isBoundedText(body.brokerName, 100, true)) ||
      !isBoundedText(body?.mt5Password, 256) ||
      !isUuid(userId) ||
      (tradingAccountId !== null && !isUuid(tradingAccountId))
    ) {
      return reply.status(400).send({
        error: 'Os dados da conta MT5 são inválidos ou excedem o tamanho permitido.',
        code: 'invalid_metaapi_connect_payload',
      });
    }

    const authResult = await verifyRequestUser(request, userId);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const entitlement = await getUserEntitlement(userId);
    if (!entitlement.canUseMetaApi) {
      await suspendUserMetaApiAccounts(userId, entitlement.reason);
      return reply.status(402).send(metaApiBlockedError(entitlement));
    }

    let otherUserConnection: JsonRecord | null = null;
    try {
      otherUserConnection = await findOtherUserMt5Connection(userId, mt5Login, mt5Server);
    } catch (lookupError: any) {
      fastify.log.error({
        event: 'metaapi_connect_duplicate_lookup_failed',
        userId: maskForLog(userId),
        mt5Login: maskForLog(mt5Login),
        mt5Server,
        error: lookupError?.message,
      });
      return reply.status(500).send({
        error: 'Supabase lookup failed while checking duplicate MT5 ownership',
        code: 'supabase_lookup_failed',
      });
    }

    if (otherUserConnection) {
      fastify.log.warn({
        event: 'metaapi_connect_duplicate_mt5_blocked',
        requestingUserId: maskForLog(userId),
        existingUserId: maskForLog(otherUserConnection.user_id),
        existingConnectionId: maskForLog(otherUserConnection.id),
        mt5Login: maskForLog(mt5Login),
        mt5Server,
      });
      return reply.status(409).send({
        error: 'This MT5 login/server is already connected to another Fortify user',
        code: 'duplicate_mt5_account',
      });
    }

    const accountLimitCheck = await enforceAccountLimitForConnect({
      userId,
      mt5Login,
      mt5Server,
      tradingAccountId,
    });

    if (!accountLimitCheck.allowed) {
      fastify.log.warn({
        event: 'metaapi_connect_plan_blocked',
        userId: maskForLog(userId),
        status: accountLimitCheck.status,
        planName: accountLimitCheck.planName,
        accountLimit: accountLimitCheck.accountLimit,
        activeAccountCount: accountLimitCheck.activeAccountCount,
      });
      return reply.status(accountLimitCheck.httpStatus ?? 402).send({
        error: accountLimitCheck.error || 'Active Fortify plan required before connecting MT5',
        code: accountLimitCheck.code || accountLimitCheck.status,
        planName: accountLimitCheck.planName,
        accountLimit: accountLimitCheck.accountLimit,
        activeAccountCount: accountLimitCheck.activeAccountCount,
        remainingAccounts: accountLimitCheck.remainingAccounts,
      });
    }

    const url = `${provisioningBaseUrl}/users/current/accounts`;
    const detection = detectAccountSource(mt5Server, brokerName);

    fastify.log.info({
      event: 'metaapi_connect_request',
      url,
      tokenPresent: !!METAAPI_TOKEN,
      accountName,
      mt5Login: maskForLog(mt5Login),
      mt5Server,
      brokerName,
      detectedBroker: detection.detected_broker,
      detectedPropFirm: detection.detected_prop_firm,
      detectionConfidence: detection.detection_confidence,
      tradingAccountId: maskForLog(tradingAccountId),
      userId: maskForLog(userId),
      planName: accountLimitCheck.planName,
      activeAccountCount: accountLimitCheck.activeAccountCount,
      accountLimit: accountLimitCheck.accountLimit,
    });

    let existingMetaApiAccount: MetaApiProvisioningAccount | null = null;
    let provisioning: Awaited<ReturnType<typeof postProvisioningAccount>> | null = null;
    let providerAccountId: string | null = null;

    try {
      const listed = await listProvisioningAccounts(url);
      if (!listed.res.ok) {
        const failure = classifyProvisioningFailure(listed.res.status, listed.body);
        fastify.log.error({
          event: 'metaapi_accounts_list_failed',
          url,
          status: listed.res.status,
          code: failure.code,
        });
        return reply.status(failure.httpStatus).send({
          error: failure.error,
          code: failure.code,
          providerStatus: listed.res.status,
        });
      }

      existingMetaApiAccount = findMatchingProvisioningAccount(listed.accounts, mt5Login, mt5Server);
      providerAccountId = existingMetaApiAccount ? getMetaApiAccountId(existingMetaApiAccount) : null;

      const existingOwnership = providerAccountId
        ? await checkProviderAccountOwnership(providerAccountId, userId)
        : null;
      if (existingOwnership?.status === 'check_failed') {
        fastify.log.warn({
          event: 'metaapi_connect_existing_account_ownership_check_failed',
          providerAccountId: maskForLog(providerAccountId),
          userId: maskForLog(userId),
          kind: existingOwnership.kind,
        });
        const state = syncFailureState(existingOwnership.kind);
        return reply.status(state.httpStatus).send({
          error: 'Não foi possível confirmar a posse desta conta na MetaApi agora. Tente novamente.',
          code: 'provider_account_ownership_check_failed',
          retryable: state.retryable,
        });
      }
      if (providerAccountId && existingOwnership?.status === 'denied') {
        fastify.log.warn({
          event: 'metaapi_connect_existing_account_ownership_mismatch',
          providerAccountId: maskForLog(providerAccountId),
          userId: maskForLog(userId),
        });
        return reply.status(409).send({
          error: 'Esta conta MT5 já está vinculada a outro usuário Fortify.',
          code: 'provider_account_ownership_mismatch',
        });
      }

      fastify.log.info({
        event: 'metaapi_existing_account_lookup',
        found: !!existingMetaApiAccount,
        providerAccountId: maskForLog(providerAccountId),
        state: existingMetaApiAccount?.state,
        connectionStatus: existingMetaApiAccount?.connectionStatus,
        region: existingMetaApiAccount?.region,
      });

      if (!providerAccountId) {
        // Password is transient: sent only to MetaApi provisioning, never logged, never persisted.
        provisioning = await postProvisioningAccount(url, {
          name: accountName,
          type: 'cloud',
          login: mt5Login,
          password: mt5Password,
          server: mt5Server,
          platform: 'mt5',
          application: 'MetaApi',
          magic: 0,
          tags: ['fortify', `user:${userId}`],
        });
      } else {
        // An account for this login+server already exists in MetaApi (created by
        // whoever connected it first). Re-submit the caller's claimed password to
        // it before letting this user adopt it, instead of silently reusing
        // whatever credentials the original owner set. A wrong password here
        // surfaces as a MetaApi connection/auth error on next sync, same as it
        // would for a brand-new account.
        const credentialCheck = await putProvisioningAccountCredentials(providerAccountId, {
          name: accountName,
          login: mt5Login,
          password: mt5Password,
          server: mt5Server,
          platform: 'mt5',
        });

        if (!credentialCheck.res.ok) {
          fastify.log.warn({
            event: 'metaapi_connect_credential_reverify_failed',
            providerAccountId: maskForLog(providerAccountId),
            status: credentialCheck.res.status,
            userId: maskForLog(userId),
          });
          return reply.status(credentialCheck.res.status === 401 || credentialCheck.res.status === 403 ? 403 : 502).send({
            error: 'Could not verify MT5 credentials for this account',
            code: 'metaapi_credential_reverify_failed',
            providerStatus: credentialCheck.res.status,
          });
        }
      }
    } catch (fetchError: any) {
      fastify.log.error({
        event: 'metaapi_connect_fetch_error',
        ...safeErrorMetadata(fetchError),
      });
      return reply.status(502).send({
        error: 'Failed to reach MetaApi provisioning API',
        code: 'metaapi_provisioning_fetch_failed',
      });
    }

    if (provisioning?.pending) {
      fastify.log.error({
        event: 'metaapi_connect_provisioning_pending_timeout',
        url,
        status: provisioning.res.status,
        transactionId: maskForLog(provisioning.transactionId),
        attempts: provisioning.attempts,
      });
      return reply.status(202).send({
        error: 'MetaApi provisioning is still pending',
        code: 'metaapi_provisioning_pending',
        transactionId: provisioning.transactionId,
        attempts: provisioning.attempts,
      });
    }

    if (provisioning && !provisioning.res.ok) {
      const failure = classifyProvisioningFailure(provisioning.res.status, provisioning.body);

      fastify.log.error({
        event: 'metaapi_connect_provisioning_failed',
        url,
        status: provisioning.res.status,
        code: failure.code,
        transactionId: maskForLog(provisioning.transactionId),
      });

      if (failure.code !== 'invalid_metaapi_token') {
        const { error: failureInsertError } = await supabase.from('mt5_connections').insert({
          user_id: userId,
          trading_account_id: tradingAccountId,
          account_name: accountName,
          mt5_login: mt5Login,
          mt5_server: mt5Server,
          broker_name: brokerName,
          provider: 'metaapi',
          provider_account_id: null,
          api_mode: 'cloud',
          connection_status: 'auth_error',
          sync_status: 'error',
          sync_error: clampSyncError(failure.error),
          last_sync_at: null,
        });

        if (failureInsertError) {
          fastify.log.error({
            event: 'metaapi_connect_failure_insert_failed',
            error: failureInsertError.message,
          });
          return reply.status(500).send({
            error: 'Supabase insert failed while recording MetaApi failure',
            code: 'supabase_insert_failed',
          });
        }
      }

      return reply.status(failure.httpStatus).send({
        error: failure.error,
        code: failure.code,
        providerStatus: provisioning.res.status,
      });
    }

    if (!providerAccountId && provisioning) {
      providerAccountId = getProviderAccountId(provisioning.body);
    }

    if (!providerAccountId) {
      fastify.log.error({
        event: 'metaapi_connect_missing_provider_account_id',
        status: provisioning?.res.status,
        transactionId: maskForLog(provisioning?.transactionId),
      });
      return reply.status(502).send({
        error: 'MetaApi provisioning response did not include an account id',
        code: 'metaapi_provisioning_failed',
      });
    }

    // Implanta a conta na MetaApi (idempotente — é ignorado se já estiver
    // implantada). Sem isso o sync sempre bate em 504 numa conta nova.
    // Não bloqueia a conexão: MetaApi leva minutos para terminar de implantar
    // de qualquer forma, e o próprio sync volta a tentar depois.
    try {
      const deployResult = await deployMetaApiAccount(providerAccountId);
      fastify.log.info({
        event: 'metaapi_connect_deploy_result',
        providerAccountId: maskForLog(providerAccountId),
        status: deployResult.status,
      });
    } catch (deployError: any) {
      fastify.log.warn({
        event: 'metaapi_connect_deploy_failed',
        providerAccountId: maskForLog(providerAccountId),
        ...safeErrorMetadata(deployError),
      });
    }

    const connectionStatus = existingMetaApiAccount?.connectionStatus === 'CONNECTED' ? 'connected' : 'connecting';
    let effectiveTradingAccountId = tradingAccountId;
    let existingRuleSetId: string | null = null;
    let existingRuleSelectionStatus: string | null = null;

    if (!effectiveTradingAccountId) {
      const { data: existingTradingAccount, error: existingTradingAccountError } = await supabase
        .from('trading_accounts')
        .select('id,rule_set_id,rule_selection_status')
        .eq('user_id', userId)
        .eq('mt5_login', mt5Login)
        .eq('mt5_server', mt5Server)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existingTradingAccountError) {
        fastify.log.error({
          event: 'metaapi_connect_trading_account_lookup_failed',
          userId: maskForLog(userId),
          error: existingTradingAccountError.message,
        });
        return reply.status(500).send({
          error: 'Supabase lookup failed while finding trading account',
          code: 'supabase_lookup_failed',
        });
      }

      effectiveTradingAccountId = existingTradingAccount?.id ?? null;
      existingRuleSetId = existingTradingAccount?.rule_set_id ?? null;
      existingRuleSelectionStatus = existingTradingAccount?.rule_selection_status ?? null;

      if (!effectiveTradingAccountId) {
        const { data: createdTradingAccount, error: createTradingAccountError } = await supabase
          .from('trading_accounts')
          .insert({
            user_id: userId,
            nickname: accountName,
            broker: brokerName,
            mt5_login: mt5Login,
            mt5_server: mt5Server,
            mt5_connection_status: connectionStatus,
            mt5_sync_error: null,
            detected_broker: detection.detected_broker,
            detected_server: detection.detected_server,
            detected_platform: detection.detected_platform,
            detected_prop_firm: detection.detected_prop_firm,
            detection_confidence: detection.detection_confidence,
            detection_notes: detection.detection_notes,
            rule_selection_status: 'unconfigured',
            account_size: 10000,
            base_currency: 'USD',
            start_balance: 0,
            current_balance: 0,
            current_equity: 0,
            highest_equity: 0,
            status: 'active',
          })
          .select('id')
          .single();

        if (createTradingAccountError) {
          fastify.log.error({
            event: 'metaapi_connect_trading_account_insert_failed',
            userId: maskForLog(userId),
            error: createTradingAccountError.message,
          });
          return reply.status(500).send({
            error: 'Supabase insert failed while creating trading account',
            code: 'supabase_insert_failed',
          });
        }

        effectiveTradingAccountId = createdTradingAccount.id;
        existingRuleSetId = null;
        existingRuleSelectionStatus = 'unconfigured';
      }
    } else {
      const { data: selectedTradingAccount, error: selectedTradingAccountError } = await supabase
        .from('trading_accounts')
        .select('id,rule_set_id,rule_selection_status')
        .eq('id', effectiveTradingAccountId)
        .eq('user_id', userId)
        .maybeSingle();

      if (selectedTradingAccountError) {
        fastify.log.error({
          event: 'metaapi_connect_selected_trading_account_lookup_failed',
          tradingAccountId: maskForLog(effectiveTradingAccountId),
          error: selectedTradingAccountError.message,
        });
        return reply.status(500).send({
          error: 'Supabase lookup failed while checking selected trading account',
          code: 'supabase_lookup_failed',
        });
      }

      if (!selectedTradingAccount) {
        fastify.log.warn({
          event: 'metaapi_connect_trading_account_ownership_mismatch',
          tradingAccountId: maskForLog(effectiveTradingAccountId),
          userId: maskForLog(userId),
        });
        return reply.status(403).send({
          error: 'Trading account does not belong to the authenticated user',
          code: 'ownership_mismatch',
        });
      }

      existingRuleSetId = selectedTradingAccount?.rule_set_id ?? null;
      existingRuleSelectionStatus = selectedTradingAccount?.rule_selection_status ?? null;
    }

    const requiresRuleConfiguration =
      !isUuid(existingRuleSetId) ||
      !existingRuleSelectionStatus ||
      existingRuleSelectionStatus === 'unconfigured' ||
      existingRuleSelectionStatus === 'auto_generic';

    const connectionPayload = {
      user_id: userId,
      trading_account_id: effectiveTradingAccountId,
      account_name: accountName,
      mt5_login: mt5Login,
      mt5_server: mt5Server,
      broker_name: brokerName,
      provider: 'metaapi',
      provider_account_id: providerAccountId,
      api_mode: 'cloud',
      connection_status: connectionStatus,
      sync_status: 'queued',
      sync_error: null,
      last_sync_at: null,
      idle_undeployed_at: null,
    };

    let existingConnection: JsonRecord | null = null;

    const { data: providerConnection, error: providerConnectionError } = await supabase
      .from('mt5_connections')
      .select('*')
      .eq('user_id', userId)
      .eq('provider', 'metaapi')
      .eq('provider_account_id', providerAccountId)
      .maybeSingle();

    if (providerConnectionError) {
      fastify.log.error({
        event: 'metaapi_connect_existing_connection_lookup_failed',
        error: providerConnectionError.message,
      });
      return reply.status(500).send({
        error: 'Supabase lookup failed while finding existing MT5 connection',
        code: 'supabase_lookup_failed',
      });
    }

    existingConnection = providerConnection;

    if (!existingConnection && effectiveTradingAccountId) {
      const { data: accountConnection, error: accountConnectionError } = await supabase
        .from('mt5_connections')
        .select('*')
        .eq('user_id', userId)
        .eq('provider', 'metaapi')
        .eq('trading_account_id', effectiveTradingAccountId)
        .maybeSingle();

      if (accountConnectionError) {
        fastify.log.error({
          event: 'metaapi_connect_account_connection_lookup_failed',
          error: accountConnectionError.message,
        });
        return reply.status(500).send({
          error: 'Supabase lookup failed while finding account MT5 connection',
          code: 'supabase_lookup_failed',
        });
      }

      existingConnection = accountConnection;
    }

    const { data, error } = existingConnection
      ? await supabase.from('mt5_connections').update(connectionPayload).eq('id', existingConnection.id).select('*').single()
      : await supabase.from('mt5_connections').insert(connectionPayload).select('*').single();

    if (error) {
      fastify.log.error({
        event: existingConnection ? 'metaapi_connect_update_failed' : 'metaapi_connect_insert_failed',
        error: error.message,
      });
      return reply.status(500).send({
        error: existingConnection
          ? 'Supabase update failed while saving MT5 connection'
          : 'Supabase insert failed while saving MT5 connection',
        code: existingConnection ? 'supabase_update_failed' : 'supabase_insert_failed',
      });
    }

    const accountUpdatePayload: JsonRecord = {
      mt5_connection_status: connectionStatus,
      mt5_login: mt5Login,
      mt5_server: mt5Server,
      mt5_sync_error: null,
      detected_broker: detection.detected_broker,
      detected_server: detection.detected_server,
      detected_platform: detection.detected_platform,
      detected_prop_firm: detection.detected_prop_firm,
      detection_confidence: detection.detection_confidence,
      detection_notes: detection.detection_notes,
    };

    if (!isUuid(existingRuleSetId) && existingRuleSelectionStatus !== 'configured') {
      accountUpdatePayload.rule_selection_status = 'unconfigured';
      accountUpdatePayload.account_size = 10000;
    }

    const { error: accountUpdateError } = await supabase
      .from('trading_accounts')
      .update(accountUpdatePayload)
      .eq('id', effectiveTradingAccountId)
      .eq('user_id', userId);

    if (accountUpdateError) {
      fastify.log.error({
        event: 'metaapi_connect_trading_account_update_failed',
        tradingAccountId: maskForLog(effectiveTradingAccountId),
        error: accountUpdateError.message,
      });
    }

    return {
      success: true,
      connection: data,
      providerAccountId,
      tradingAccountId: effectiveTradingAccountId,
      detection,
      requiresRuleConfiguration,
      reusedExistingMetaApiAccount: !!existingMetaApiAccount,
      transactionId: provisioning?.transactionId ?? null,
    };
  } catch (error) {
    fastify.log.error({ event: 'metaapi_connect_unhandled_error', ...safeErrorMetadata(error) });
    return reply.status(500).send({
      error: 'Não foi possível conectar a conta MT5.',
      code: 'metaapi_connect_failed',
    });
  }
});

// Heartbeat do frontend enquanto o usuário está ativo. Não chama a MetaApi,
// exceto para reimplantar contas que foram pausadas por inatividade.
fastify.post('/metaapi/presence', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'metaapi-presence', 30, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) return reply.status(authResult.status).send(authResult.error);

    await touchUserPresence(authResult.id);
    const entitlement = await getUserEntitlement(authResult.id);
    const wake = entitlement.canUseMetaApi ? await wakeUserMetaApiAccounts(authResult.id) : { redeployed: 0, failed: 0 };
    return reply.send({ ok: true, redeployed: wake.redeployed, idleTimeoutMinutes: IDLE_TIMEOUT_MS / 60_000 });
  } catch (error: any) {
    fastify.log.error({ event: 'metaapi_presence_failed', ...safeErrorMetadata(error) });
    return reply.status(500).send({ error: 'Não foi possível registrar a presença.', code: 'metaapi_presence_failed' });
  }
});

// Chamado no logout (manual ou por inatividade): pausa as contas na hora em
// vez de esperar a varredura.
fastify.post('/metaapi/offline', async (request, reply) => {
  try {
    const limit = checkRateLimit(request, 'metaapi-offline', 10, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const authResult = await verifyBearerUser(request);
    if (isAuthError(authResult)) return reply.status(authResult.status).send(authResult.error);

    await markUserOffline(authResult.id);
    const result = await sweepIdleMetaApiAccounts(authResult.id);
    return reply.send({ ok: true, undeployed: result.undeployed });
  } catch (error: any) {
    fastify.log.error({ event: 'metaapi_offline_failed', ...safeErrorMetadata(error) });
    return reply.status(500).send({ error: 'Não foi possível pausar as contas.', code: 'metaapi_offline_failed' });
  }
});

fastify.post('/metaapi/sync', async (request, reply) => {
  // Preenchido quando a conexão é marcada "running"; zerado ao registrar
  // sucesso ou falha. Se ainda estiver preenchido no finally, alguma saída
  // (erro de banco, exceção) não restaurou o estado — o finally restaura.
  let syncInFlight: { connectionId: string; tradingAccountId: string | null; userId: string } | null = null;
  try {
    const limit = checkRateLimit(request, 'metaapi-sync', 60, 60_000);
    if (!limit.allowed) return reply.status(429).send(rateLimitError(limit.retryAfterSeconds));

    const body = request.body as {
      connectionId?: string;
      userId?: string;
    };

    const connectionId = String(body?.connectionId ?? '').trim();
    const userId = String(body?.userId ?? '').trim();

    fastify.log.info({
      event: 'metaapi_sync_request',
      connectionId: maskForLog(connectionId),
      userId: maskForLog(userId),
    });

    if (!isUuid(connectionId) || !isUuid(userId)) {
      return reply.status(400).send({
        error: 'connectionId e userId devem ser UUIDs válidos.',
        code: 'invalid_metaapi_sync_payload',
      });
    }

    const authResult = await verifyRequestUserOrAdmin(request, userId);
    if (isAuthError(authResult)) {
      return reply.status(authResult.status).send(authResult.error);
    }

    const entitlement = await getUserEntitlement(userId);
    if (!entitlement.canUseMetaApi) {
      await suspendUserMetaApiAccounts(userId, entitlement.reason);
      return reply.status(402).send(metaApiBlockedError(entitlement));
    }

    const { data: conn, error: connErr } = await supabase
      .from('mt5_connections')
      .select('*')
      .eq('id', connectionId)
      .eq('user_id', userId)
      .single();

    if (connErr || !conn) {
      fastify.log.error({
        event: 'metaapi_sync_connection_not_found',
        connectionId: maskForLog(connectionId),
        userId: maskForLog(userId),
        error: connErr?.message,
      });
      return reply.status(403).send({
        error: 'Connection does not belong to the authenticated user',
        code: 'ownership_mismatch',
      });
    }

    if (!conn.provider_account_id) {
      fastify.log.error({
        event: 'metaapi_sync_missing_provider_account_id',
        connectionId: maskForLog(connectionId),
      });
      return reply.status(409).send({ error: 'Missing provider_account_id' });
    }

    const ownership = await checkProviderAccountOwnership(conn.provider_account_id, userId);
    if (ownership.status === 'check_failed') {
      // Uma falha temporária aqui (ex.: timeout logo após criar a conta na
      // MetaApi) não prova que a conta é de outro usuário — tratar como 403
      // fazia a conexão parecer travada em "sincronizando" para sempre, porque
      // a linha nunca era atualizada. Registra a falha e deixa a tela clara.
      fastify.log.warn({
        event: 'metaapi_sync_provider_account_ownership_check_failed',
        connectionId: maskForLog(connectionId),
        providerAccountId: maskForLog(conn.provider_account_id),
        userId: maskForLog(userId),
        kind: ownership.kind,
      });
      const state = syncFailureState(ownership.kind);
      await supabase
        .from('mt5_connections')
        .update({
          connection_status: state.connectionStatus,
          sync_status: state.syncStatus,
          sync_error: 'Não foi possível confirmar a conexão com a MetaApi agora. Tente sincronizar novamente.',
        })
        .eq('id', connectionId);
      return reply.status(state.httpStatus).send({
        error: 'Não foi possível confirmar a conexão com a MetaApi agora. Tente sincronizar novamente.',
        code: 'provider_account_ownership_check_failed',
        retryable: state.retryable,
      });
    }
    if (ownership.status !== 'owned') {
      fastify.log.warn({
        event: 'metaapi_sync_provider_account_ownership_mismatch',
        connectionId: maskForLog(connectionId),
        providerAccountId: maskForLog(conn.provider_account_id),
        userId: maskForLog(userId),
      });
      return reply.status(403).send({
        error: 'MetaApi account does not belong to the authenticated user',
        code: 'provider_account_ownership_mismatch',
      });
    }

    if (authResult.id === userId) await touchUserPresence(userId);

    // Conta desimplantada por inatividade: as rotas de dados da MetaApi
    // falhariam até a conta reconectar à corretora. Reimplanta e devolve uma
    // mensagem clara em vez de gastar três chamadas que dariam timeout.
    if ((conn as JsonRecord).idle_undeployed_at) {
      await wakeUserMetaApiAccounts(userId);
      return reply.status(409).send({
        error: 'Sua conta estava pausada por inatividade e está reconectando à corretora. Sincronize de novo em cerca de 1 minuto.',
        code: 'metaapi_account_waking',
        retryable: true,
      });
    }

    const { data: tradingAccount, error: tradingAccountErr } = conn.trading_account_id
      ? await supabase
          .from('trading_accounts')
          .select('*')
          .eq('id', conn.trading_account_id)
          .eq('user_id', userId)
          .maybeSingle()
      : { data: null, error: null };

    if (tradingAccountErr) {
      fastify.log.error({
        event: 'metaapi_sync_trading_account_read_failed',
        connectionId: maskForLog(connectionId),
        tradingAccountId: maskForLog(conn.trading_account_id),
        error: tradingAccountErr.message,
      });
      return reply.status(500).send({
        error: 'Supabase read failed while loading trading account',
        code: 'supabase_read_failed',
      });
    }

    if (conn.trading_account_id && !tradingAccount) {
      fastify.log.warn({
        event: 'metaapi_sync_trading_account_ownership_mismatch',
        connectionId: maskForLog(connectionId),
        tradingAccountId: maskForLog(conn.trading_account_id),
        userId: maskForLog(userId),
      });
      return reply.status(403).send({
        error: 'Trading account does not belong to the authenticated user',
        code: 'ownership_mismatch',
      });
    }

    fastify.log.info({
      event: 'metaapi_sync_connection_found',
      connectionId: maskForLog(connectionId),
      providerAccountId: maskForLog(conn.provider_account_id),
      mt5Login: maskForLog(conn.mt5_login),
      mt5_server: conn.mt5_server,
      tradingAccountId: maskForLog(conn.trading_account_id),
    });

    const { error: markRunningErr } = await supabase
      .from('mt5_connections')
      // last_sync_at só muda quando a sincronização termina com sucesso: é a
      // referência de frescor do dado exibido. updated_at (trigger) marca o
      // início, e é o que revela um sync travado.
      .update({
        connection_status: 'syncing',
        sync_status: 'running',
        sync_error: null,
      })
      .eq('id', connectionId);

    if (markRunningErr) {
      fastify.log.error({
        event: 'metaapi_sync_status_update_failed',
        connectionId: maskForLog(connectionId),
        error: markRunningErr.message,
      });
      return reply.status(500).send({
        error: 'Supabase update failed while marking sync as running',
        code: 'supabase_update_failed',
      });
    }

    const headers = {
      'auth-token': METAAPI_TOKEN,
      'Content-Type': 'application/json',
    };

    const encodedProviderAccountId = encodeURIComponent(String(conn.provider_account_id));
    const accountInfoUrl = `${clientBaseUrl}/users/current/accounts/${encodedProviderAccountId}/account-information`;
    const positionsUrl = `${clientBaseUrl}/users/current/accounts/${encodedProviderAccountId}/positions`;

    const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const until = new Date().toISOString();
    const dealsUrl =
      `${clientBaseUrl}/users/current/accounts/${encodedProviderAccountId}/history-deals/time/` +
      `${encodeURIComponent(since)}/${encodeURIComponent(until)}`;

    fastify.log.info({
      event: 'metaapi_sync_fetching_data',
      connectionId: maskForLog(connectionId),
      providerAccountId: maskForLog(conn.provider_account_id),
    });

    // A partir daqui a conexão está marcada como "running": qualquer saída sem
    // sucesso precisa restaurar um estado de falha, nunca deixá-la presa.
    syncInFlight = { connectionId, tradingAccountId: conn.trading_account_id, userId };

    const recordSyncFailure = async (kind: UpstreamFailureKind) => {
      const state = syncFailureState(kind);
      syncInFlight = null;
      const { error: markErrorErr } = await supabase
        .from('mt5_connections')
        .update({
          connection_status: state.connectionStatus,
          sync_status: state.syncStatus,
          sync_error: state.userMessage,
        })
        .eq('id', connectionId);
      if (markErrorErr) {
        fastify.log.error({
          event: 'metaapi_sync_error_status_update_failed',
          connectionId: maskForLog(connectionId),
          error: markErrorErr.message,
        });
      }
      if (conn.trading_account_id) {
        await supabase
          .from('trading_accounts')
          .update({
            mt5_connection_status: state.connectionStatus,
            mt5_sync_error: state.userMessage,
          })
          .eq('id', conn.trading_account_id)
          .eq('user_id', userId);
      }
      return reply.status(state.httpStatus).send({
        error: state.userMessage,
        code: `metaapi_sync_${kind}`,
        retryable: state.retryable,
      });
    };

    let accountInfoRes: Response;
    let positionsRes: Response;
    let dealsRes: Response;
    try {
      [accountInfoRes, positionsRes, dealsRes] = await Promise.all([
        fetchWithTimeout(accountInfoUrl, { headers }),
        fetchWithTimeout(positionsUrl, { headers }),
        fetchWithTimeout(dealsUrl, { headers }),
      ]);
    } catch (fetchError) {
      const kind = classifyFetchError(fetchError);
      fastify.log.error({
        event: 'metaapi_sync_fetch_error',
        connectionId: maskForLog(connectionId),
        kind,
        ...safeErrorMetadata(fetchError),
      });
      return recordSyncFailure(kind);
    }

    const accountInfoText = await accountInfoRes.text();
    const positionsText = await positionsRes.text();
    const dealsText = await dealsRes.text();

    fastify.log.info({
      event: 'metaapi_sync_fetch_response',
      accountInfoStatus: accountInfoRes.status,
      positionsStatus: positionsRes.status,
      dealsStatus: dealsRes.status,
      accountInfoBodyLength: accountInfoText.length,
      positionsBodyLength: positionsText.length,
      dealsBodyLength: dealsText.length,
    });

    const accountInfo = parseJsonText(accountInfoText);
    const positionsJson = parseJsonText(positionsText);
    const dealsJson = parseJsonText(dealsText);
    const positionsRaw = Array.isArray(positionsJson) ? positionsJson : Array.isArray(positionsJson?.positions) ? positionsJson.positions : [];
    const dealsRaw = Array.isArray(dealsJson) ? dealsJson : Array.isArray(dealsJson?.deals) ? dealsJson.deals : [];

    const failureKind = worstFailureKind([
      classifyHttpStatus(accountInfoRes.status),
      classifyHttpStatus(positionsRes.status),
      classifyHttpStatus(dealsRes.status),
    ]);
    if (failureKind) {
      fastify.log.error({
        event: 'metaapi_sync_fetch_failed',
        connectionId: maskForLog(connectionId),
        kind: failureKind,
        accountInfoStatus: accountInfoRes.status,
        positionsStatus: positionsRes.status,
        dealsStatus: dealsRes.status,
      });
      return recordSyncFailure(failureKind);
    }

    const mappedPositions = mapPositions(positionsRaw);
    const mappedDeals = mapDeals(dealsRaw);

    const { data: existingSnapshots, error: existingSnapshotsErr } = await supabase
      .from('mt5_account_snapshots')
      .select('balance,equity,max_balance,date')
      .eq('connection_id', connectionId);

    if (existingSnapshotsErr) {
      fastify.log.error({
        event: 'metaapi_sync_existing_snapshots_read_failed',
        connectionId,
        error: existingSnapshotsErr.message,
      });
      return reply.status(500).send({
        error: 'Supabase read failed while checking existing MT5 snapshots',
        code: 'supabase_read_failed',
      });
    }

    const snapshot = buildSnapshot(
      accountInfo,
      mappedDeals,
      mappedPositions,
      existingSnapshots ?? [],
      tradingAccount as TradingAccount | null,
    );

    fastify.log.info({
      event: 'metaapi_sync_writing_snapshot',
      connectionId,
      balance: snapshot.balance,
      equity: snapshot.equity,
      date: snapshot.date,
    });

    const { error: snapshotErr } = await supabase
      .from('mt5_account_snapshots')
      .upsert(
        {
          connection_id: connectionId,
          date: snapshot.date,
          balance: snapshot.balance,
          equity: snapshot.equity,
          daily_pnl: snapshot.daily_pnl,
          floating_pnl: snapshot.floating_pnl,
          drawdown: snapshot.drawdown,
          max_balance: snapshot.max_balance,
          created_at: new Date().toISOString(),
        },
        {
          onConflict: 'connection_id,date',
        },
      );

    if (snapshotErr) {
      fastify.log.error({
        event: 'metaapi_sync_snapshot_write_failed',
        connectionId,
        error: snapshotErr.message,
      });
      return reply.status(500).send({
        error: 'Supabase upsert failed while writing MT5 snapshot',
        code: 'supabase_upsert_failed',
      });
    }

    const { error: deletePositionsErr } = await supabase
      .from('mt5_positions')
      .delete()
      .eq('connection_id', connectionId);

    if (deletePositionsErr) {
      fastify.log.error({
        event: 'metaapi_sync_positions_delete_failed',
        connectionId,
        error: deletePositionsErr.message,
      });
      return reply.status(500).send({
        error: 'Supabase delete failed while clearing MT5 positions',
        code: 'supabase_delete_failed',
      });
    }

    if (mappedPositions.length > 0) {
      const { error: posErr } = await supabase.from('mt5_positions').insert(
        mappedPositions.map((position) => ({
          connection_id: connectionId,
          ...position,
        })),
      );

      if (posErr) {
        fastify.log.error({
          event: 'metaapi_sync_positions_write_failed',
          connectionId,
          error: posErr.message,
        });
        return reply.status(500).send({
          error: 'Supabase insert failed while writing MT5 positions',
          code: 'supabase_insert_failed',
        });
      }
    }

    const { data: existingTrades, error: existingTradesErr } = await supabase
      .from('mt5_trades')
      .select('ticket')
      .eq('connection_id', connectionId);

    if (existingTradesErr) {
      fastify.log.error({
        event: 'metaapi_sync_existing_trades_read_failed',
        connectionId,
        error: existingTradesErr.message,
      });
      return reply.status(500).send({
        error: 'Supabase read failed while checking existing MT5 trades',
        code: 'supabase_read_failed',
      });
    }

    const existingTickets = new Set((existingTrades ?? []).map((r: any) => Number(r.ticket)).filter(Number.isFinite));
    const newTrades = mappedDeals.filter((trade) => !existingTickets.has(trade.ticket));

    if (newTrades.length > 0) {
      const { error: tradeErr } = await supabase.from('mt5_trades').insert(
        newTrades.map((trade) => ({
          connection_id: connectionId,
          ...trade,
        })),
      );

      if (tradeErr) {
        fastify.log.error({
          event: 'metaapi_sync_trades_write_failed',
          connectionId,
          error: tradeErr.message,
        });
        return reply.status(500).send({
          error: 'Supabase insert failed while writing MT5 trades',
          code: 'supabase_insert_failed',
        });
      }
    }

    const allTradeDates = new Set(mappedDeals.map((deal) => toDateKey(deal.created_at)));
    const lastTradingDate = mappedDeals.reduce<string | null>((latest, deal) => {
      const date = toDateKey(deal.created_at);
      return latest === null || date > latest ? date : latest;
    }, null);

    if (conn.trading_account_id && tradingAccount) {
      const existingStartBalance = toNumber((tradingAccount as any).start_balance, 0);
      const startBalance = existingStartBalance > 0 ? existingStartBalance : snapshot.balance;
      const totalLossUsed = Math.max(0, startBalance - snapshot.equity);
      const dailyLossUsed = Math.max(0, -snapshot.daily_pnl);
      const totalLossPct = startBalance > 0 ? (totalLossUsed / startBalance) * 100 : null;
      const dailyLossLimit = toNumber((tradingAccount as any).daily_loss_limit);
      const dailyLossPct = dailyLossLimit > 0 ? (dailyLossUsed / dailyLossLimit) * 100 : null;
      const syncDetection = detectAccountSource(conn.mt5_server, conn.broker_name);

      const { error: accountSnapshotErr } = await supabase
        .from('account_daily_snapshots')
        .upsert(
          {
            user_id: userId,
            trading_account_id: conn.trading_account_id,
            date: snapshot.date,
            balance: snapshot.balance,
            equity: snapshot.equity,
            daily_pnl: snapshot.daily_pnl,
            floating_pnl: snapshot.floating_pnl,
            drawdown: snapshot.drawdown,
            max_balance: snapshot.max_balance,
            used_daily_loss_pct: dailyLossPct,
            used_total_loss_pct: totalLossPct,
            created_at: new Date().toISOString(),
          },
          {
            onConflict: 'trading_account_id,date',
          },
        );

      if (accountSnapshotErr) {
        fastify.log.error({
          event: 'metaapi_sync_account_snapshot_write_failed',
          connectionId,
          tradingAccountId: conn.trading_account_id,
          error: accountSnapshotErr.message,
        });
        return reply.status(500).send({
          error: 'Supabase upsert failed while writing account daily snapshot',
          code: 'supabase_upsert_failed',
        });
      }

      const { error: accountUpdateErr } = await supabase
        .from('trading_accounts')
        .update({
          start_balance: startBalance,
          current_balance: snapshot.balance,
          current_equity: snapshot.equity,
          highest_equity: Math.max(toNumber((tradingAccount as any).highest_equity), snapshot.max_balance),
          daily_loss_used: dailyLossUsed,
          total_loss_used: totalLossUsed,
          trading_days_count: allTradeDates.size,
          last_trading_date: lastTradingDate,
          mt5_connection_status: 'connected',
          mt5_last_sync_at: new Date().toISOString(),
          mt5_login: conn.mt5_login,
          mt5_server: conn.mt5_server,
          mt5_sync_error: null,
          detected_broker: syncDetection.detected_broker,
          detected_server: syncDetection.detected_server,
          detected_platform: syncDetection.detected_platform,
          detected_prop_firm: syncDetection.detected_prop_firm,
          detection_confidence: syncDetection.detection_confidence,
          detection_notes: syncDetection.detection_notes,
          // Same guard POST /metaapi/connect applies. An account bound through
          // account_rule_bindings gets rule_selection_status = 'configured' from
          // the account_rule_bindings_sync_account_status trigger while its
          // legacy rule_set_id stays unusable — that is expected for a
          // binding-based account, not a missing configuration. Without the
          // 'configured' check every sync would flip such an account back to
          // 'unconfigured' and overwrite account_size, which makes
          // getRulesStatusMeta render "Regras ausentes" for a correctly bound
          // account.
          ...(!isUuid((tradingAccount as any).rule_set_id) &&
          (tradingAccount as any).rule_selection_status !== 'configured'
            ? {
                rule_selection_status: 'unconfigured',
                account_size: startBalance,
              }
            : {}),
        })
        .eq('id', conn.trading_account_id)
        .eq('user_id', userId);

      if (accountUpdateErr) {
        fastify.log.error({
          event: 'metaapi_sync_trading_account_update_failed',
          connectionId,
          tradingAccountId: conn.trading_account_id,
          error: accountUpdateErr.message,
        });
        return reply.status(500).send({
          error: 'Supabase update failed while updating trading account',
          code: 'supabase_update_failed',
        });
      }
    }

    let evaluation:
      | { evaluated: number; violated: string[]; warning: string[]; skipped: string[]; warningMessage: string | null }
      | null = null;
    let canonicalEvaluation: CanonicalEvaluationOutcome | null = null;

    try {
      // Fonte canônica: o snapshot ativo de account_rule_bindings avaliado pelo
      // mesmo motor do frontend. O catálogo antigo (rule_set_id) só roda como
      // fallback explícito para contas que não têm vínculo versionado.
      if (conn.trading_account_id) {
        try {
          canonicalEvaluation = await runCanonicalEvaluation(canonicalEvaluationStore, {
            userId,
            tradingAccountId: conn.trading_account_id,
            connectionId,
            account: {
              startBalance: toNullableNumber((tradingAccount as any)?.start_balance),
              currentBalance: snapshot.balance,
              currentEquity: snapshot.equity,
              highestEquity: toNullableNumber((tradingAccount as any)?.highest_equity),
              phase: (tradingAccount as any)?.phase ?? null,
            },
            positions: mappedPositions.map((position) => ({ floatingPnl: position.floating_pnl })),
          });
        } catch (canonicalError) {
          // Migração account_rule_evaluations ainda não aplicada: mantém o
          // comportamento anterior (catálogo antigo) em vez de falhar o sync.
          if (!(canonicalError instanceof CanonicalStoreUnavailableError)) throw canonicalError;
          fastify.log.warn({ event: 'canonical_evaluation_store_unavailable', connectionId: maskForLog(connectionId) });
          canonicalEvaluation = null;
        }
      }
      if (!canonicalEvaluation || canonicalEvaluation.kind === 'no_binding') {
        evaluation = await evaluateRulesForConnection(connectionId, conn.trading_account_id, snapshot, mappedPositions);
      }
    } catch (evaluationError: any) {
      fastify.log.error({
        event: 'metaapi_sync_rule_evaluation_failed',
        connectionId,
        tradingAccountId: conn.trading_account_id,
        ...safeErrorMetadata(evaluationError),
      });
      // Os dados MT5 foram gravados, mas sem avaliação atual a conta não pode
      // aparecer como monitorada: marca a sincronização como falha.
      syncInFlight = null;
      await supabase
        .from('mt5_connections')
        .update({
          sync_status: 'error',
          connection_status: 'connected',
          sync_error: 'Dados sincronizados, mas a avaliação das regras falhou.',
        })
        .eq('id', connectionId);
      return reply.status(500).send({
        error: 'Os dados foram sincronizados, mas a avaliação das regras falhou. Tente sincronizar novamente.',
        code: 'rule_evaluation_failed',
      });
    }

    const { error: markCompletedErr } = await supabase
      .from('mt5_connections')
      .update({
        connection_status: 'connected',
        sync_status: 'success',
        sync_error: null,
        last_sync_at: new Date().toISOString(),
      })
      .eq('id', connectionId);

    if (markCompletedErr) {
      fastify.log.error({
        event: 'metaapi_sync_completed_status_update_failed',
        connectionId,
        error: markCompletedErr.message,
      });
      return reply.status(500).send({
        error: 'Supabase update failed while marking sync as completed',
        code: 'supabase_update_failed',
      });
    }
    syncInFlight = null;

    fastify.log.info({
      event: 'metaapi_sync_success',
      connectionId,
      positionsCount: mappedPositions.length,
      newTradesCount: newTrades.length,
      evaluatedRules: evaluation?.evaluated ?? 0,
      canonicalEvaluation: canonicalEvaluation?.kind ?? 'skipped',
    });

    return {
      success: true,
      positionsCount: mappedPositions.length,
      newTradesCount: newTrades.length,
      snapshot,
      evaluation,
      canonicalEvaluation,
    };
  } catch (error) {
    fastify.log.error({ event: 'metaapi_sync_unhandled_error', ...safeErrorMetadata(error) });
    return reply.status(500).send({
      error: 'Não foi possível sincronizar a conta MT5.',
      code: 'metaapi_sync_failed',
    });
  } finally {
    if (syncInFlight) {
      const pending = syncInFlight;
      syncInFlight = null;
      try {
        await supabase
          .from('mt5_connections')
          .update({
            connection_status: 'connected',
            sync_status: 'error',
            sync_error: 'A sincronização foi interrompida. Tente novamente.',
          })
          .eq('id', pending.connectionId)
          .eq('user_id', pending.userId);
      } catch (restoreError) {
        fastify.log.error({
          event: 'metaapi_sync_restore_status_failed',
          connectionId: maskForLog(pending.connectionId),
          ...safeErrorMetadata(restoreError),
        });
      }
    }
  }
});

fastify
  .listen({ port: PORT, host: '0.0.0.0' })
  .then(async () => {
    fastify.log.info(`MetaApi gateway running on port ${PORT}`);
    fastify.log.info({ event: 'metaapi_wake_mode', metaApiEnabled: METAAPI_ENABLED });
    await validateLoadedMetaApiToken();
    if (IDLE_UNDEPLOY_ENABLED) {
      const runSweep = () =>
        sweepIdleMetaApiAccounts()
          .then((result) => {
            if (result.planned) fastify.log.info({ event: 'metaapi_idle_sweep_done', ...result });
          })
          .catch((error) => fastify.log.error({ event: 'metaapi_idle_sweep_failed', ...safeErrorMetadata(error) }));
      setInterval(runSweep, IDLE_SWEEP_INTERVAL_MS).unref();
      void runSweep();
    }
  })
  .catch((err) => {
    fastify.log.error({ event: 'metaapi_gateway_start_failed', ...safeErrorMetadata(err) });
    process.exit(1);
  });
