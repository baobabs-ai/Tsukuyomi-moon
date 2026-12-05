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

export function microToCredits(micro: number): number {
  if (!Number.isFinite(micro) || micro <= 0) return 0;
  return Math.floor(micro / MICROCREDITS_PER_CREDIT);
}

export function formatCredits(micro: number, locale?: string): string {
  return microToCredits(micro).toLocaleString(locale);
}

export function estimateChaptersFromMicro(micro: number): number {
  return Math.floor(microToCredits(micro) / CREDITS_PER_CHAPTER_ESTIMATE);
}

async function fetchBillingJson<T>(
  url: string,
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  const data = response.ok ? await parseJsonResponseSafe<T>(response) : null;
  return { ok: response.ok, status: response.status, data };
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

  static async getLedger(limit = 50, offset = 0): Promise<LedgerPage> {
    const params = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
    });
    const { ok, status, data } = await fetchBillingJson<LedgerPage>(
      `/api/billing/ledger?${params.toString()}`,
    );
    if (!ok) {
      throw new Error(`Failed to load credit ledger (${status})`);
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
}
