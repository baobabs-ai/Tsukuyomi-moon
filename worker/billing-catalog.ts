import type {
  BillingPlanDto,
  BillingPlanId,
  BillingTopUpDto,
  BillingTopUpId,
  WorkerEnv,
} from './types';

interface PlanConfig extends Omit<BillingPlanDto, 'configured'> {
  envKey: 'STRIPE_PRICE_READER_MONTHLY' | 'STRIPE_PRICE_PRO_MONTHLY';
}

interface TopUpConfig extends Omit<BillingTopUpDto, 'configured'> {
  envKey: 'STRIPE_PRICE_TOPUP_5' | 'STRIPE_PRICE_TOPUP_15' | 'STRIPE_PRICE_TOPUP_30';
}

const PLAN_CONFIGS: readonly PlanConfig[] = [
  {
    id: 'reader',
    name: 'Reader',
    priceCents: 999,
    currency: 'usd',
    interval: 'month',
    monthlyCreditsMicro: 6_000_000, // 6,000 credits / month
    storageQuotaBytes: 250 * 1024 * 1024, // 250 MiB
    envKey: 'STRIPE_PRICE_READER_MONTHLY',
  },
  {
    id: 'pro',
    name: 'Pro',
    priceCents: 1999,
    currency: 'usd',
    interval: 'month',
    monthlyCreditsMicro: 13_000_000, // 13,000 credits / month
    storageQuotaBytes: 1024 * 1024 * 1024, // 1 GiB
    envKey: 'STRIPE_PRICE_PRO_MONTHLY',
  },
];

const TOPUP_CONFIGS: readonly TopUpConfig[] = [
  {
    id: 'topup_5',
    name: 'Starter Top-Up',
    priceCents: 500,
    currency: 'usd',
    creditsMicro: 3_200_000, // 3,200 non-expiring credits
    bonusPercent: 0,
    envKey: 'STRIPE_PRICE_TOPUP_5',
  },
  {
    id: 'topup_15',
    name: 'Value Top-Up',
    priceCents: 1500,
    currency: 'usd',
    creditsMicro: 10_000_000, // 10,000 non-expiring credits (+4%)
    bonusPercent: 4,
    envKey: 'STRIPE_PRICE_TOPUP_15',
  },
  {
    id: 'topup_30',
    name: 'Power Top-Up',
    priceCents: 3000,
    currency: 'usd',
    creditsMicro: 21_000_000, // 21,000 non-expiring credits (+9%)
    bonusPercent: 9,
    envKey: 'STRIPE_PRICE_TOPUP_30',
  },
];

const PLANS_BY_ID = new Map<string, PlanConfig>(PLAN_CONFIGS.map((plan) => [plan.id, plan]));
const TOPUPS_BY_ID = new Map<string, TopUpConfig>(TOPUP_CONFIGS.map((pack) => [pack.id, pack]));

export function isStripeConfigured(env: WorkerEnv): boolean {
  return Boolean(env.STRIPE_CLIENT_OVERRIDE || env.STRIPE_SECRET_KEY?.trim());
}

export function getPlanById(id: string | null | undefined): PlanConfig | null {
  return id ? (PLANS_BY_ID.get(id.trim().toLowerCase()) ?? null) : null;
}

export function getTopUpById(id: string | null | undefined): TopUpConfig | null {
  return id ? (TOPUPS_BY_ID.get(id.trim().toLowerCase()) ?? null) : null;
}

export function getPlanPriceId(env: WorkerEnv, planId: BillingPlanId): string | null {
  const plan = PLANS_BY_ID.get(planId);
  if (!plan) return null;
  return env[plan.envKey]?.trim() || null;
}

export function getTopUpPriceId(env: WorkerEnv, packId: BillingTopUpId): string | null {
  const pack = TOPUPS_BY_ID.get(packId);
  if (!pack) return null;
  return env[pack.envKey]?.trim() || null;
}

export function resolvePlanByPriceId(
  env: WorkerEnv,
  priceId: string | null | undefined,
): PlanConfig | null {
  const trimmed = priceId?.trim();
  if (!trimmed) return null;
  for (const plan of PLAN_CONFIGS) {
    if (env[plan.envKey]?.trim() === trimmed) return plan;
  }
  return null;
}

export function resolveTopUpByPriceId(
  env: WorkerEnv,
  priceId: string | null | undefined,
): TopUpConfig | null {
  const trimmed = priceId?.trim();
  if (!trimmed) return null;
  for (const pack of TOPUP_CONFIGS) {
    if (env[pack.envKey]?.trim() === trimmed) return pack;
  }
  return null;
}

export function buildPublicCatalog(env: WorkerEnv): {
  plans: BillingPlanDto[];
  topUps: BillingTopUpDto[];
} {
  const stripeReady = isStripeConfigured(env);
  return {
    plans: PLAN_CONFIGS.map(({ envKey, ...plan }) => ({
      ...plan,
      configured: stripeReady && Boolean(env[envKey]?.trim()),
    })),
    topUps: TOPUP_CONFIGS.map(({ envKey, ...pack }) => ({
      ...pack,
      configured: stripeReady && Boolean(env[envKey]?.trim()),
    })),
  };
}
