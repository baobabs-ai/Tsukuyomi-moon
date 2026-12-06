import { parseJsonResponseSafe } from 'src/utils/http-json';

const MICROCREDITS_PER_CREDIT = 1_000;
const CREDITS_PER_CHAPTER_ESTIMATE = 15;

export interface WalletSnapshot {
  subBalanceMicro: number;
  subExpiresAt: number;
  topupBalanceMicro: number;
  starterBalanceMicro: number;
  activeHoldsMicro: number;
  availableForStandardMicro: number;
  availableForStarterModelsMicro: number;
  frozen: boolean;
  trialClaimedAt: number | null;
  referralCode: string | null;
}

export interface LedgerEntry {
  txId: string;
  kind: string;
  starterDeltaMicro: number;
  subDeltaMicro: number;
  topupDeltaMicro: number;
  totalDeltaMicro: number;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface LedgerPage {
  entries: LedgerEntry[];
  total: number;
  limit: number;
  offset: number;
}

export interface ManagedModelInfo {
  id: string;
  object: string;
  owned_by: string;
  name: string;
  tier: 'starter' | 'standard' | 'premium';
  starterEligible: boolean;
  maxInputMicroPerM: number;
  maxOutputMicroPerM: number;
  defaultMaxTokens: number;
  recommendedFor: 'fast' | 'deep';
}

export type BillingPlanId = 'reader' | 'pro';
export type BillingTopUpPackId = 'topup_5' | 'topup_15' | 'topup_30';

type CatalogPriceFields = {
  readonly name: string;
  readonly priceCents: number;
  readonly currency: 'usd';
  readonly configured: boolean;
};

export type BillingPlanCatalogItem = CatalogPriceFields & {
  readonly id: BillingPlanId;
  readonly interval: 'month';
  readonly monthlyCreditsMicro: number;
  readonly storageQuotaBytes: number;
};

export type BillingTopUpCatalogItem = CatalogPriceFields & {
  readonly id: BillingTopUpPackId;
  readonly creditsMicro: number;
  readonly bonusPercent: number;
};

type BillingSubscriptionDto = {
  readonly stripeSubscriptionId: string;
  readonly plan: string;
  readonly status: string;
  readonly currentPeriodStart: number;
  readonly currentPeriodEnd: number;
  readonly cancelAtPeriodEnd: boolean;
};

type ReferralStatus = 'signed_up' | 'pending_vesting' | 'granted' | 'cancelled' | 'rejected';

export type ReferralItemDto = {
  readonly id: string;
  readonly maskedEmail: string;
  readonly status: ReferralStatus;
  readonly referrerRewardMicro: number;
  readonly refereeRewardMicro: number;
  readonly vestsAt: number | null;
  readonly grantedAt: number | null;
  readonly createdAt: number;
};

export type ReferralSummaryDto = {
  readonly code: string;
  readonly shareUrl: string;
  readonly referrerRewardMicro: number;
  readonly refereeRewardMicro: number;
  readonly vestingDays: number;
  readonly minQualifyingPaymentCents: number;
  readonly counts: Readonly<{ signedUp: number; pendingVesting: number; granted: number }>;
  readonly totalEarnedMicro: number;
  readonly referrals: readonly ReferralItemDto[];
};

export type BillingSummaryDto = {
  readonly balance: WalletSnapshot;
  readonly plan: string;
  readonly stripeConfigured: boolean;
  readonly hasCustomer: boolean;
  readonly subscription: BillingSubscriptionDto | null;
  readonly catalog: Readonly<{
    plans: readonly BillingPlanCatalogItem[];
    topUps: readonly BillingTopUpCatalogItem[];
  }>;
  readonly referrals: ReferralSummaryDto;
};

export type CheckoutRedirectResult = {
  readonly url: string;
  readonly portal?: boolean;
};

export function microToCredits(micro: number): number {
  if (!Number.isFinite(micro) || micro <= 0) return 0;
  return Math.floor(micro / MICROCREDITS_PER_CREDIT);
}

export function formatCredits(micro: number, locale?: string, fractional = false): string {
  const amount = fractional ? micro / MICROCREDITS_PER_CREDIT : microToCredits(micro);
  return amount.toLocaleString(locale);
}

export function formatSignedCredits(deltaMicro: number, locale?: string): string {
  if (!Number.isFinite(deltaMicro) || deltaMicro === 0) return '0';
  const sign = deltaMicro > 0 ? '+' : '-';
  const absCredits = Math.round(Math.abs(deltaMicro) / MICROCREDITS_PER_CREDIT);
  if (absCredits === 0) {
    return `${sign}<1`;
  }
  return `${sign}${absCredits.toLocaleString(locale)}`;
}

export function estimateChaptersFromMicro(micro: number): number {
  return Math.floor(microToCredits(micro) / CREDITS_PER_CHAPTER_ESTIMATE);
}

export function formatUsdFromCents(cents: number): string {
  if (!Number.isFinite(cents)) return '$0';
  if (cents % 100 === 0) return `$${cents / 100}`;
  return `$${(cents / 100).toFixed(2)}`;
}

async function fetchBillingJson<T>(
  url: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; data: T | null; errorMessage?: string }> {
  const response = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const data = await parseJsonResponseSafe<T & { error?: string; message?: string }>(response);
  const errorMessage =
    !response.ok && data
      ? typeof data.message === 'string'
        ? data.message
        : typeof data.error === 'string'
          ? data.error
          : undefined
      : undefined;
  return {
    ok: response.ok,
    status: response.status,
    data: response.ok ? data : null,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

async function postBillingRedirect(
  url: string,
  body?: Record<string, unknown>,
): Promise<CheckoutRedirectResult> {
  const { ok, status, data, errorMessage } = await fetchBillingJson<CheckoutRedirectResult>(url, {
    method: 'POST',
    ...(body
      ? {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (!ok || !data?.url) {
    throw new Error(errorMessage || `Billing request failed (${status})`);
  }
  return data;
}

export class BillingService {
  static async getBalance(): Promise<WalletSnapshot | null> {
    try {
      const { ok, data } = await fetchBillingJson<WalletSnapshot>('/api/billing/balance');
      if (!ok || !data || typeof data.availableForStarterModelsMicro !== 'number') return null;
      return data;
    } catch {
      return null;
    }
  }

  static async getSummary(): Promise<BillingSummaryDto> {
    const { ok, status, data, errorMessage } =
      await fetchBillingJson<BillingSummaryDto>('/api/billing/summary');
    if (!ok || !data) {
      throw new Error(errorMessage || `Failed to load billing summary (${status})`);
    }
    return data;
  }

  static async getLedger(limit = 50, offset = 0): Promise<LedgerPage> {
    const params = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
    });
    const { ok, status, data, errorMessage } = await fetchBillingJson<LedgerPage>(
      `/api/billing/ledger?${params.toString()}`,
    );
    if (!ok) {
      throw new Error(errorMessage || `Failed to load credit ledger (${status})`);
    }
    return data ?? { entries: [], total: 0, limit, offset };
  }

  static async getManagedModels(): Promise<ManagedModelInfo[]> {
    try {
      const { ok, data } = await fetchBillingJson<{ data?: ManagedModelInfo[] }>(
        '/api/managed-ai/v1/models',
      );
      return ok && Array.isArray(data?.data) ? data.data : [];
    } catch {
      return [];
    }
  }

  static createSubscriptionCheckout(planId: BillingPlanId): Promise<CheckoutRedirectResult> {
    return postBillingRedirect('/api/billing/checkout/subscription', { planId });
  }

  static createTopUpCheckout(packId: BillingTopUpPackId): Promise<CheckoutRedirectResult> {
    return postBillingRedirect('/api/billing/checkout/topup', { packId });
  }

  static createPortalSession(): Promise<CheckoutRedirectResult> {
    return postBillingRedirect('/api/billing/portal');
  }
}
