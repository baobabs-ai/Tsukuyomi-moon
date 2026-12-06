import type { MoneyWallet } from '../shared/admin-money';

/**
 * Minimal Cloudflare Workers runtime bindings + shared API DTOs.
 * Kept dependency-free so type-checking and Vitest run cleanly without extra packages.
 */

export interface D1ResultMeta {
  changes?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: D1ResultMeta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(columnName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface DoSqlCursor<T extends Record<string, unknown> = Record<string, unknown>> {
  toArray(): T[];
  one(): T;
}

export interface DoSqlStorage {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): DoSqlCursor<T>;
}

export interface DoStorageAdapter {
  sql: DoSqlStorage;
  transactionSync<T>(closure: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface R2ObjectHead {
  key: string;
  size: number;
}

export interface R2ObjectBody extends R2ObjectHead {
  text(): Promise<string>;
}

export interface R2ListResult {
  objects: R2ObjectHead[];
  truncated: boolean;
  cursor?: string;
}

export interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  head(key: string): Promise<R2ObjectHead | null>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2ObjectHead | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<R2ListResult>;
}

export interface AssetsFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface WalletSnapshot {
  subBalanceMicro: number;
  subExpiresAt: number;
  topupBalanceMicro: number;
  starterBalanceMicro: number;
  activeHoldsMicro: number;
  availableForStandardMicro: number;
  availableForStarterModelsMicro: number;
  frozen: boolean;
}

export interface ReserveHoldInput {
  holdId: string;
  estimatedMicro: number;
  minimumMicro?: number;
  model: string;
  starterEligible: boolean;
  ttlMs?: number;
  now?: number;
}

export type ReserveHoldResult =
  | {
      ok: true;
      holdId: string;
      reservedMicro: number;
      expiresAt: number;
      balance: WalletSnapshot;
    }
  | {
      ok: false;
      reason: 'frozen' | 'insufficient_credits' | 'already_settled' | 'invalid_amount';
      requiredMicro: number;
      balance: WalletSnapshot;
    };

export interface SettleHoldInput {
  holdId: string;
  actualMicro: number;
  metadata?: Record<string, unknown>;
  now?: number;
}

export interface SettleHoldResult {
  ok: boolean;
  alreadySettled: boolean;
  chargedMicro: number;
  balance: WalletSnapshot;
}

export interface GrantCreditsInput {
  txId: string;
  kind: string;
  starterDeltaMicro?: number;
  subDeltaMicro?: number;
  subSetMicro?: number;
  subExpiresAt?: number;
  topupDeltaMicro?: number;
  metadata?: Record<string, unknown>;
  now?: number;
}

export interface GrantCreditsResult {
  ok: boolean;
  alreadyApplied: boolean;
  balance: WalletSnapshot;
}

export interface ClawbackCreditsInput {
  txId: string;
  kind?: string;
  amountMicro: number;
  targetBucket?: 'topup' | 'sub' | 'starter' | 'auto';
  freezeAccount?: boolean;
  metadata?: Record<string, unknown>;
  now?: number;
}

export interface ClawbackCreditsResult {
  ok: boolean;
  alreadyApplied: boolean;
  balance: WalletSnapshot;
}

export interface LedgerEntryDto {
  txId: string;
  kind: string;
  starterDeltaMicro: number;
  subDeltaMicro: number;
  topupDeltaMicro: number;
  totalDeltaMicro: number;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface LedgerListResult {
  entries: LedgerEntryDto[];
  total: number;
  limit: number;
  offset: number;
}

export interface CreditLedgerRpc {
  getMoneyTotals(): Promise<MoneyWallet>;
  reserveHold(input: ReserveHoldInput): Promise<ReserveHoldResult>;
  attachGenerationId(holdId: string, generationId: string): Promise<boolean>;
  settleHold(input: SettleHoldInput): Promise<SettleHoldResult>;
  grantCredits(input: GrantCreditsInput): Promise<GrantCreditsResult>;
  clawbackCredits(input: ClawbackCreditsInput): Promise<ClawbackCreditsResult>;
  setFrozen(frozen: boolean, now?: number): Promise<WalletSnapshot>;
  getBalance(now?: number): Promise<WalletSnapshot>;
  listEntries(limit?: number, offset?: number): Promise<LedgerListResult>;
}

export interface CreditLedgerNamespace {
  getByName(name: string): CreditLedgerRpc;
}

export type ManagedModelTier = 'starter' | 'standard' | 'premium';
export type ManagedModelRecommendation = 'fast' | 'deep';

export interface ManagedModelDto {
  id: string;
  object: 'model';
  owned_by: string;
  name: string;
  tier: ManagedModelTier;
  supportsReasoning: boolean;
  starterEligible: boolean;
  maxInputMicroPerM: number;
  maxOutputMicroPerM: number;
  defaultMaxTokens: number;
  recommendedFor: ManagedModelRecommendation;
}

export type BillingPlanId = 'reader' | 'pro';
export type BillingTopUpId = 'topup_5' | 'topup_15' | 'topup_30';

export interface BillingPlanDto {
  id: BillingPlanId;
  name: string;
  priceCents: number;
  currency: 'usd';
  interval: 'month';
  monthlyCreditsMicro: number;
  storageQuotaBytes: number;
  configured: boolean;
}

export interface BillingTopUpDto {
  id: BillingTopUpId;
  name: string;
  priceCents: number;
  currency: 'usd';
  creditsMicro: number;
  bonusPercent: number;
  configured: boolean;
}

export interface BillingSubscriptionDto {
  stripeSubscriptionId: string;
  plan: string;
  status: string;
  currentPeriodStart: number;
  currentPeriodEnd: number;
  cancelAtPeriodEnd: boolean;
}

export type ReferralStatus =
  | 'signed_up'
  | 'pending_vesting'
  | 'granted'
  | 'cancelled'
  | 'rejected';

export interface ReferralItemDto {
  id: string;
  maskedEmail: string;
  status: ReferralStatus;
  referrerRewardMicro: number;
  refereeRewardMicro: number;
  vestsAt: number | null;
  grantedAt: number | null;
  createdAt: number;
}

export interface ReferralSummaryDto {
  code: string;
  shareUrl: string;
  referrerRewardMicro: number;
  refereeRewardMicro: number;
  vestingDays: number;
  minQualifyingPaymentCents: number;
  counts: {
    signedUp: number;
    pendingVesting: number;
    granted: number;
  };
  totalEarnedMicro: number;
  referrals: ReferralItemDto[];
}

export interface BillingSummaryResponse {
  balance: WalletSnapshot & {
    trialClaimedAt: number | null;
    referralCode: string | null;
  };
  plan: string;
  stripeConfigured: boolean;
  hasCustomer: boolean;
  subscription: BillingSubscriptionDto | null;
  catalog: {
    plans: BillingPlanDto[];
    topUps: BillingTopUpDto[];
  };
  referrals: ReferralSummaryDto;
}

interface StripeFeeTransaction {
  currency: string;
  fee: number;
}

export interface StripeFeeCharge {
  id: string;
  currency: string;
  amount: number;
  amount_refunded: number;
  disputed: boolean;
  balance_transaction: StripeFeeTransaction | string | null;
}

/** Narrow structural interface satisfied by Stripe v23 SDK and lightweight test fakes. */
export interface StripeBillingClient {
  disputes: {
    list(params: Record<string, unknown>): Promise<{
      data: { id: string; status: string; balance_transactions: (StripeFeeTransaction & { amount: number })[] }[];
      has_more: boolean;
    }>;
  };
  charges: {
    retrieve(id: string, params: Record<string, unknown>): Promise<StripeFeeCharge>;
  };
  paymentIntents: {
    retrieve(id: string, params: Record<string, unknown>): Promise<{ latest_charge: StripeFeeCharge | string | null }>;
  };
  refunds: {
    list(params: Record<string, unknown>): Promise<{
      data: { id: string; status: string | null; amount: number; balance_transaction: StripeFeeCharge['balance_transaction'] }[];
      has_more: boolean;
    }>;
  };
  customers: {
    create(params: Record<string, unknown>): Promise<{ id: string }>;
  };
  checkout: {
    sessions: {
      create(params: Record<string, unknown>): Promise<{ id: string; url: string | null }>;
      retrieve(
        id: string,
        params?: Record<string, unknown>,
      ): Promise<Record<string, unknown>>;
    };
  };
  billingPortal: {
    sessions: {
      create(params: Record<string, unknown>): Promise<{ url: string }>;
    };
  };
  subscriptions: {
    retrieve(id: string): Promise<Record<string, unknown>>;
  };
  invoicePayments: {
    list(params: Record<string, unknown>): Promise<{ data: Array<Record<string, unknown>> }>;
  };
}

export interface PublishedNovelRecordDto {
  bookId: string;
  slug: string;
  repo: string;
  coverPath: string | null;
  lastPrNumber: number | null;
  lastPrUrl: string | null;
  publishedChapterIds: string[];
  lastPublishedAt: number;
  updatedAt: number;
}

export interface PublishStatusResponse {
  configured: boolean;
  targetRepo: string;
  baseBranch: string;
  record: PublishedNovelRecordDto | null;
}

export interface PublishNovelResponse {
  ok: true;
  slug: string;
  prNumber: number;
  prUrl: string;
  branchName: string;
  filesCreated: string[];
  publishedChapterIds: string[];
}

export type ManagedQueueDecision =
  | { status: 'waiting' }
  | { status: 'busy'; retryAfter: number }
  | { status: 'ready'; expires: number };

export interface ManagedQueueRpc {
  enter(reader: string, ticket: string, model: string): Promise<ManagedQueueDecision>;
  claim(ticket: string): Promise<ManagedQueueDecision>;
  renew(ticket: string): Promise<number | null>;
  leave(ticket: string, cooldownUntil?: number): Promise<void>;
}

export interface WorkerEnv {
  DB: D1Database;
  LIBRARY_BUCKET: R2Bucket;
  CREDIT_LEDGER?: CreditLedgerNamespace;
  MANAGED_QUEUE?: { getByName(account: string): ManagedQueueRpc };
  MANAGED_AI_MAX_CONCURRENT?: string;
  MANAGED_AI_MAX_PER_READER?: string;
  ASSETS?: AssetsFetcher;
  /** Optional 32-byte base64 key for per-user AES-256-GCM encryption at rest in R2 */
  SYNC_ENCRYPTION_KEY?: string;
  /** Optional Google OAuth 2.0 credentials (auto-enables Google sign-in when both are set) */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Optional storage quota override in bytes (applies across plans when set; used in tests) */
  MAX_USER_STORAGE_BYTES?: string;
  /** Optional free-tier storage quota override in bytes (defaults to 50 MiB) */
  FREE_STORAGE_QUOTA_BYTES?: string;
  /** Comma-separated allowlist of verified admin emails (Cloudflare Worker secret; never commit to Git) */
  ADMIN_EMAILS?: string;
  /** Comma-separated allowlist of immutable admin user IDs (Cloudflare Worker secret; never commit to Git) */
  ADMIN_USER_IDS?: string;
  /** Optional Cloudflare Turnstile site key exposed to the frontend */
  TURNSTILE_SITE_KEY?: string;
  /** Optional Cloudflare Turnstile secret key for server-side siteverify */
  TURNSTILE_SECRET_KEY?: string;
  /** Optional comma-separated expected hostnames for Turnstile verification */
  TURNSTILE_EXPECTED_HOSTNAMES?: string;
  /** Optional Turnstile siteverify URL override for testing */
  TURNSTILE_VERIFY_ENDPOINT?: string;
  /** OpenRouter API key for Salted Fish Managed AI proxy */
  OPENROUTER_API_KEY?: string;
  /** Optional OpenRouter API base URL override (defaults to https://openrouter.ai/api/v1) */
  OPENROUTER_BASE_URL?: string;
  /** Optional billing markup multiplier over OpenRouter USD cost (defaults to 1.35) */
  OPENROUTER_COST_MULTIPLIER?: string;
  /** Stripe secret key and webhook signing secret */
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** Stripe Price IDs mapped strictly server-side to plans and top-up packs */
  STRIPE_PRICE_READER_MONTHLY?: string;
  STRIPE_PRICE_PRO_MONTHLY?: string;
  STRIPE_PRICE_TOPUP_5?: string;
  STRIPE_PRICE_TOPUP_15?: string;
  STRIPE_PRICE_TOPUP_30?: string;
  /** Optional test-only Stripe client injection */
  STRIPE_CLIENT_OVERRIDE?: StripeBillingClient;
  /** Fine-grained GitHub PAT for Admin "Publish to Salted Fish Stories" PR pipeline */
  GITHUB_PUBLISH_TOKEN?: string;
  /** Target GitHub repo (`owner/repo`, defaults to `baobabs-ai/saltstories`) */
  GITHUB_PUBLISH_REPO?: string;
  /** Target base branch for publish PRs (defaults to `main`) */
  GITHUB_PUBLISH_BASE_BRANCH?: string;
  /** Optional GitHub REST API base URL override for testing */
  GITHUB_API_BASE_URL?: string;
  /** Optional Google OAuth endpoints override for testing */
  GOOGLE_TOKEN_ENDPOINT?: string;
  GOOGLE_USERINFO_ENDPOINT?: string;
}

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  plan: string;
  createdAt: number;
  isAdmin: boolean;
}

export interface AuthProviders {
  google: boolean;
  turnstileSiteKey: string | null;
}
