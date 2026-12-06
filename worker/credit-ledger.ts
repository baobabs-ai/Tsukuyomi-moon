import type { MoneyWallet } from '../shared/admin-money';
import { DurableObject } from 'cloudflare:workers';
import type { DurableObjectState } from 'cloudflare:workers';
import { parseJsonObject } from './http';
import { computeBilledMicro, resolveCostMultiplier } from './managed-models';
import type {
  ClawbackCreditsInput,
  ClawbackCreditsResult,
  CreditLedgerRpc,
  DoStorageAdapter,
  GrantCreditsInput,
  GrantCreditsResult,
  LedgerEntryDto,
  LedgerListResult,
  ReserveHoldInput,
  ReserveHoldResult,
  SettleHoldInput,
  SettleHoldResult,
  WalletSnapshot,
  WorkerEnv,
} from './types';

export const STARTER_TRIAL_GRANT_MICRO = 100_000; // 100 credits = $0.10 Fast Mode starter trial
const DEFAULT_HOLD_TTL_MS = 180_000; // 3 minutes
const GENERATION_DEFER_MS = 30_000; // 30 seconds retry on OpenRouter 404 propagation lag
const GENERATION_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes max defer age before releasing as 0

interface WalletRow extends Record<string, unknown> {
  starter_balance: number;
  sub_balance: number;
  sub_expires_at: number;
  topup_balance: number;
  frozen: number;
}

interface HoldRow extends Record<string, unknown> {
  hold_id: string;
  reserved: number;
  starter_eligible: number;
  generation_id: string | null;
  model: string;
  expires_at: number;
  created_at: number;
}

interface LedgerRow extends Record<string, unknown> {
  tx_id: string;
  kind: string;
  starter_delta: number;
  sub_delta: number;
  topup_delta: number;
  metadata_json: string | null;
  created_at: number;
}

/**
 * Pure SQLite ledger core shared by the real `CreditLedger` Durable Object (`this.ctx.storage`)
 * and the Node test harness (`node:sqlite`). All multi-statement mutations run synchronously inside
 * `storage.transactionSync()`; alarms are always scheduled outside transactions.
 */
export class CreditLedgerCore implements CreditLedgerRpc {
  constructor(
    private readonly storage: DoStorageAdapter,
    private readonly env: Pick<
      WorkerEnv,
      'OPENROUTER_API_KEY' | 'OPENROUTER_BASE_URL' | 'OPENROUTER_COST_MULTIPLIER'
    >,
  ) {}

  initSchema(): void {
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('version', '1');

      CREATE TABLE IF NOT EXISTS wallet (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        starter_balance INTEGER NOT NULL DEFAULT 0,
        sub_balance INTEGER NOT NULL DEFAULT 0,
        sub_expires_at INTEGER NOT NULL DEFAULT 0,
        topup_balance INTEGER NOT NULL DEFAULT 0,
        frozen INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO wallet (
        id, starter_balance, sub_balance, sub_expires_at, topup_balance, frozen, updated_at
      ) VALUES (1, 0, 0, 0, 0, 0, 0);

      CREATE TABLE IF NOT EXISTS holds (
        hold_id TEXT PRIMARY KEY,
        reserved INTEGER NOT NULL,
        starter_eligible INTEGER NOT NULL DEFAULT 0,
        generation_id TEXT,
        model TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_holds_expires_at ON holds(expires_at);

      CREATE TABLE IF NOT EXISTS ledger_entries (
        tx_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        starter_delta INTEGER NOT NULL DEFAULT 0,
        sub_delta INTEGER NOT NULL DEFAULT 0,
        topup_delta INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_entries_created_at ON ledger_entries(created_at DESC);
    `);
  }

  private loadWalletExpiringSub(now: number): WalletRow {
    const row = this.storage.sql
      .exec<WalletRow>(
        'SELECT starter_balance, sub_balance, sub_expires_at, topup_balance, frozen FROM wallet WHERE id = 1',
      )
      .one();
    let subBalance = Number(row.sub_balance);
    const subExpiresAt = Number(row.sub_expires_at);
    if (subBalance > 0 && subExpiresAt > 0 && now >= subExpiresAt) {
      subBalance = 0;
      this.storage.sql.exec('UPDATE wallet SET sub_balance = 0, updated_at = ? WHERE id = 1', now);
    }
    return {
      starter_balance: Number(row.starter_balance),
      sub_balance: subBalance,
      sub_expires_at: subExpiresAt,
      topup_balance: Number(row.topup_balance),
      frozen: Number(row.frozen),
    };
  }

  private computeSnapshot(wallet: WalletRow, now: number): WalletSnapshot {
    const holdSums = this.storage.sql
      .exec<{ starter_holds: number | null; standard_holds: number | null }>(
        `SELECT
           COALESCE(SUM(CASE WHEN starter_eligible = 1 THEN reserved ELSE 0 END), 0) AS starter_holds,
           COALESCE(SUM(CASE WHEN starter_eligible = 0 THEN reserved ELSE 0 END), 0) AS standard_holds
         FROM holds
         WHERE expires_at > ?`,
        now,
      )
      .one();
    const starterHolds = Number(holdSums.starter_holds ?? 0);
    const standardHolds = Number(holdSums.standard_holds ?? 0);
    const activeHoldsMicro = starterHolds + standardHolds;
    const starterOverflow = Math.max(0, starterHolds - wallet.starter_balance);
    const availableForStandardMicro = Math.max(
      0,
      wallet.sub_balance + wallet.topup_balance - standardHolds - starterOverflow,
    );
    const availableForStarterModelsMicro = Math.max(
      0,
      wallet.starter_balance + wallet.sub_balance + wallet.topup_balance - activeHoldsMicro,
    );

    return {
      subBalanceMicro: wallet.sub_balance,
      subExpiresAt: wallet.sub_expires_at,
      topupBalanceMicro: wallet.topup_balance,
      starterBalanceMicro: wallet.starter_balance,
      activeHoldsMicro,
      availableForStandardMicro,
      availableForStarterModelsMicro,
      frozen: wallet.frozen === 1,
    };
  }

  private async syncAlarm(): Promise<void> {
    const rows = this.storage.sql
      .exec<{ next_expires_at: number | null }>('SELECT MIN(expires_at) AS next_expires_at FROM holds')
      .toArray();
    const next = rows[0]?.next_expires_at ?? null;
    const current = await this.storage.getAlarm();
    if (next === null) {
      if (current !== null) await this.storage.deleteAlarm();
      return;
    }
    if (current === null || next !== current) {
      await this.storage.setAlarm(next);
    }
  }

  getBalance(now = Date.now()): Promise<WalletSnapshot> {
    const snapshot = this.storage.transactionSync(() => {
      const wallet = this.loadWalletExpiringSub(now);
      return this.computeSnapshot(wallet, now);
    });
    return Promise.resolve(snapshot);
  }

  async reserveHold(input: ReserveHoldInput): Promise<ReserveHoldResult> {
    const now = input.now ?? Date.now();
    if (!Number.isFinite(input.estimatedMicro) || input.estimatedMicro <= 0) {
      return {
        ok: false,
        reason: 'invalid_amount',
        requiredMicro: 0,
        balance: await this.getBalance(now),
      };
    }
    const ttlMs = input.ttlMs ?? DEFAULT_HOLD_TTL_MS;
    const requestedMicro = Math.max(1, Math.ceil(input.estimatedMicro));
    const requiredMicro =
      input.minimumMicro && Number.isFinite(input.minimumMicro)
        ? Math.min(requestedMicro, Math.max(1, Math.ceil(input.minimumMicro)))
        : requestedMicro;

    const result = this.storage.transactionSync<ReserveHoldResult>(() => {
      const wallet = this.loadWalletExpiringSub(now);
      const snapshot = this.computeSnapshot(wallet, now);
      if (wallet.frozen === 1) {
        return { ok: false, reason: 'frozen', requiredMicro, balance: snapshot };
      }

      const existingHold = this.storage.sql
        .exec<HoldRow>(
          'SELECT hold_id, reserved, starter_eligible, generation_id, model, expires_at, created_at FROM holds WHERE hold_id = ?',
          input.holdId,
        )
        .toArray()[0];
      if (existingHold) {
        return {
          ok: true,
          holdId: existingHold.hold_id,
          reservedMicro: Number(existingHold.reserved),
          expiresAt: Number(existingHold.expires_at),
          balance: snapshot,
        };
      }

      const settledRow = this.storage.sql
        .exec<{ tx_id: string }>('SELECT tx_id FROM ledger_entries WHERE tx_id = ?', `hold:${input.holdId}`)
        .toArray()[0];
      if (settledRow) {
        return { ok: false, reason: 'already_settled', requiredMicro, balance: snapshot };
      }

      const available = input.starterEligible
        ? snapshot.availableForStarterModelsMicro
        : snapshot.availableForStandardMicro;
      if (available < requiredMicro) {
        return { ok: false, reason: 'insufficient_credits', requiredMicro, balance: snapshot };
      }

      const reservedMicro = Math.min(available, requestedMicro);
      const expiresAt = now + ttlMs;
      this.storage.sql.exec(
        `INSERT INTO holds (hold_id, reserved, starter_eligible, generation_id, model, expires_at, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?)`,
        input.holdId,
        reservedMicro,
        input.starterEligible ? 1 : 0,
        input.model,
        expiresAt,
        now,
      );
      return {
        ok: true,
        holdId: input.holdId,
        reservedMicro,
        expiresAt,
        balance: this.computeSnapshot(wallet, now),
      };
    });

    if (result.ok) {
      await this.syncAlarm();
    }
    return result;
  }

  attachGenerationId(holdId: string, generationId: string): Promise<boolean> {
    const trimmed = generationId.trim();
    if (!trimmed) return Promise.resolve(false);
    const updated = this.storage.transactionSync(() => {
      const existing = this.storage.sql
        .exec<{ hold_id: string }>('SELECT hold_id FROM holds WHERE hold_id = ?', holdId)
        .toArray()[0];
      if (!existing) return false;
      this.storage.sql.exec('UPDATE holds SET generation_id = ? WHERE hold_id = ?', trimmed, holdId);
      return true;
    });
    return Promise.resolve(updated);
  }

  async settleHold(input: SettleHoldInput): Promise<SettleHoldResult> {
    const now = input.now ?? Date.now();
    if (!Number.isFinite(input.actualMicro) || input.actualMicro < 0) {
      return {
        ok: false,
        alreadySettled: false,
        chargedMicro: 0,
        balance: await this.getBalance(now),
      };
    }
    const txId = `hold:${input.holdId}`;
    const charge = Math.max(0, Math.ceil(input.actualMicro));

    const result = this.storage.transactionSync<SettleHoldResult>(() => {
      const wallet = this.loadWalletExpiringSub(now);
      const existing = this.storage.sql
        .exec<LedgerRow>(
          'SELECT tx_id, kind, starter_delta, sub_delta, topup_delta, metadata_json, created_at FROM ledger_entries WHERE tx_id = ?',
          txId,
        )
        .toArray()[0];
      if (existing) {
        const prevCharged = Math.abs(
          Number(existing.starter_delta) + Number(existing.sub_delta) + Number(existing.topup_delta),
        );
        return {
          ok: true,
          alreadySettled: true,
          chargedMicro: prevCharged,
          balance: this.computeSnapshot(wallet, now),
        };
      }

      const hold = this.storage.sql
        .exec<HoldRow>(
          'SELECT hold_id, reserved, starter_eligible, generation_id, model, expires_at, created_at FROM holds WHERE hold_id = ?',
          input.holdId,
        )
        .toArray()[0];
      this.storage.sql.exec('DELETE FROM holds WHERE hold_id = ?', input.holdId);

      const starterEligible = hold ? Number(hold.starter_eligible) === 1 : false;
      let remaining = charge;
      let starterDrain = 0;
      if (starterEligible && wallet.starter_balance > 0 && remaining > 0) {
        starterDrain = Math.min(wallet.starter_balance, remaining);
        remaining -= starterDrain;
      }
      let subDrain = 0;
      if (wallet.sub_balance > 0 && remaining > 0) {
        subDrain = Math.min(wallet.sub_balance, remaining);
        remaining -= subDrain;
      }
      const topupDrain = remaining;

      const nextWallet: WalletRow = {
        ...wallet,
        starter_balance: wallet.starter_balance - starterDrain,
        sub_balance: wallet.sub_balance - subDrain,
        topup_balance: wallet.topup_balance - topupDrain,
      };
      this.storage.sql.exec(
        `UPDATE wallet
         SET starter_balance = ?, sub_balance = ?, topup_balance = ?, updated_at = ?
         WHERE id = 1`,
        nextWallet.starter_balance,
        nextWallet.sub_balance,
        nextWallet.topup_balance,
        now,
      );

      const mergedMeta: Record<string, unknown> = {
        ...(hold?.model ? { model: hold.model } : {}),
        ...(hold?.generation_id ? { generationId: hold.generation_id } : {}),
        ...input.metadata,
      };
      this.storage.sql.exec(
        `INSERT INTO ledger_entries (tx_id, kind, starter_delta, sub_delta, topup_delta, metadata_json, created_at)
         VALUES (?, 'usage', ?, ?, ?, ?, ?)`,
        txId,
        -starterDrain,
        -subDrain,
        -topupDrain,
        JSON.stringify(mergedMeta),
        now,
      );

      return {
        ok: true,
        alreadySettled: false,
        chargedMicro: charge,
        balance: this.computeSnapshot(nextWallet, now),
      };
    });

    await this.syncAlarm();
    return result;
  }

  private runIdempotentMutation(
    txId: string,
    now: number,
    apply: (wallet: WalletRow) => {
      nextWallet: WalletRow;
      kind: string;
      starterDelta: number;
      subDelta: number;
      topupDelta: number;
      metadata: Record<string, unknown>;
    },
  ): GrantCreditsResult {
    return this.storage.transactionSync<GrantCreditsResult>(() => {
      const wallet = this.loadWalletExpiringSub(now);
      const exists =
        this.storage.sql
          .exec<{ tx_id: string }>('SELECT tx_id FROM ledger_entries WHERE tx_id = ?', txId)
          .toArray().length > 0;
      if (exists) {
        return { ok: true, alreadyApplied: true, balance: this.computeSnapshot(wallet, now) };
      }

      const { nextWallet, kind, starterDelta, subDelta, topupDelta, metadata } = apply(wallet);
      this.storage.sql.exec(
        `UPDATE wallet
         SET starter_balance = ?, sub_balance = ?, sub_expires_at = ?, topup_balance = ?, frozen = ?, updated_at = ?
         WHERE id = 1`,
        nextWallet.starter_balance,
        nextWallet.sub_balance,
        nextWallet.sub_expires_at,
        nextWallet.topup_balance,
        nextWallet.frozen,
        now,
      );
      this.storage.sql.exec(
        `INSERT INTO ledger_entries (tx_id, kind, starter_delta, sub_delta, topup_delta, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        txId,
        kind,
        starterDelta,
        subDelta,
        topupDelta,
        JSON.stringify(metadata),
        now,
      );
      return { ok: true, alreadyApplied: false, balance: this.computeSnapshot(nextWallet, now) };
    });
  }

  async grantCredits(input: GrantCreditsInput): Promise<GrantCreditsResult> {
    const now = input.now ?? Date.now();
    const rawStarter = input.starterDeltaMicro ?? 0;
    const rawTopup = input.topupDeltaMicro ?? 0;
    const rawSubDelta = input.subDeltaMicro ?? 0;
    if (
      !Number.isFinite(rawStarter) ||
      !Number.isFinite(rawTopup) ||
      !Number.isFinite(rawSubDelta) ||
      (input.subSetMicro !== undefined && !Number.isFinite(input.subSetMicro)) ||
      (input.subExpiresAt !== undefined && !Number.isFinite(input.subExpiresAt))
    ) {
      return { ok: false, alreadyApplied: false, balance: await this.getBalance(now) };
    }
    return this.runIdempotentMutation(input.txId, now, (wallet) => {
      const nextStarter = Math.max(0, wallet.starter_balance + Math.trunc(rawStarter));
      const nextTopup = wallet.topup_balance + Math.trunc(rawTopup);
      const nextSub =
        input.subSetMicro !== undefined
          ? Math.max(0, Math.trunc(input.subSetMicro))
          : Math.max(0, wallet.sub_balance + Math.trunc(rawSubDelta));
      const nextSubExpiresAt =
        input.subExpiresAt !== undefined
          ? Math.max(0, Math.trunc(input.subExpiresAt))
          : wallet.sub_expires_at;
      return {
        nextWallet: {
          ...wallet,
          starter_balance: nextStarter,
          sub_balance: nextSub,
          sub_expires_at: nextSubExpiresAt,
          topup_balance: nextTopup,
        },
        kind: input.kind,
        // Record actual clamped deltas (`next - prev`) so double-entry ledger sum matches wallet state.
        starterDelta: nextStarter - wallet.starter_balance,
        subDelta: nextSub - wallet.sub_balance,
        topupDelta: nextTopup - wallet.topup_balance,
        metadata: input.metadata ?? {},
      };
    });
  }

  async clawbackCredits(input: ClawbackCreditsInput): Promise<ClawbackCreditsResult> {
    const now = input.now ?? Date.now();
    if (!Number.isFinite(input.amountMicro) || input.amountMicro < 0) {
      return { ok: false, alreadyApplied: false, balance: await this.getBalance(now) };
    }
    const amount = Math.max(0, Math.ceil(input.amountMicro));
    const bucket = input.targetBucket ?? 'auto';
    return this.runIdempotentMutation(input.txId, now, (wallet) => {
      let starterDrain = 0;
      let subDrain = 0;
      let topupDrain = 0;
      if (bucket === 'topup') {
        topupDrain = amount;
      } else if (bucket === 'starter') {
        starterDrain = Math.min(wallet.starter_balance, amount);
        topupDrain = amount - starterDrain;
      } else {
        subDrain = Math.min(wallet.sub_balance, amount);
        topupDrain = amount - subDrain;
      }
      return {
        nextWallet: {
          ...wallet,
          starter_balance: wallet.starter_balance - starterDrain,
          sub_balance: wallet.sub_balance - subDrain,
          topup_balance: wallet.topup_balance - topupDrain,
          frozen: input.freezeAccount ? 1 : wallet.frozen,
        },
        kind: input.kind ?? 'refund_clawback',
        starterDelta: -starterDrain,
        subDelta: -subDrain,
        topupDelta: -topupDrain,
        metadata: input.metadata ?? {},
      };
    });
  }

  setFrozen(frozen: boolean, now = Date.now()): Promise<WalletSnapshot> {
    const snapshot = this.storage.transactionSync(() => {
      const wallet = this.loadWalletExpiringSub(now);
      const nextFrozen = frozen ? 1 : 0;
      this.storage.sql.exec(
        'UPDATE wallet SET frozen = ?, updated_at = ? WHERE id = 1',
        nextFrozen,
        now,
      );
      return this.computeSnapshot({ ...wallet, frozen: nextFrozen }, now);
    });
    return Promise.resolve(snapshot);
  }

  getMoneyTotals(): Promise<MoneyWallet> {
    const wallet = this.loadWalletExpiringSub(Date.now());
    const usage = this.storage.sql.exec<{ aiNanoUsd: number; unpricedRequests: number }>(
      `SELECT COALESCE(SUM(ROUND(json_extract(metadata_json, '$.openrouterCostUsd') * 1000000000)), 0) AS aiNanoUsd,
              COUNT(CASE WHEN json_extract(metadata_json, '$.openrouterCostUsd') IS NULL
                AND COALESCE(json_extract(metadata_json, '$.reason'), '') != 'upstream_http_error'
                THEN 1 END) AS unpricedRequests
       FROM ledger_entries WHERE kind = 'usage'`,
    ).one();
    return Promise.resolve({
      ...usage,
      starterMicro: Math.max(0, wallet.starter_balance),
      subscriptionMicro: Math.max(0, wallet.sub_balance),
      topupMicro: Math.max(0, wallet.topup_balance),
    });
  }

  listEntries(rawLimit = 50, rawOffset = 0): Promise<LedgerListResult> {
    const limit = Math.min(100, Math.max(1, Math.floor(rawLimit) || 50));
    const offset = Math.max(0, Math.floor(rawOffset) || 0);
    const result = this.storage.transactionSync<LedgerListResult>(() => {
      const totalRow = this.storage.sql
        .exec<{ total: number }>('SELECT COUNT(*) AS total FROM ledger_entries')
        .one();
      const rows = this.storage.sql
        .exec<LedgerRow>(
          `SELECT tx_id, kind, starter_delta, sub_delta, topup_delta, metadata_json, created_at
           FROM ledger_entries
           ORDER BY created_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
          limit,
          offset,
        )
        .toArray();
      const entries: LedgerEntryDto[] = rows.map((row) => {
        const starterDeltaMicro = Number(row.starter_delta);
        const subDeltaMicro = Number(row.sub_delta);
        const topupDeltaMicro = Number(row.topup_delta);
        return {
          txId: row.tx_id,
          kind: row.kind,
          starterDeltaMicro,
          subDeltaMicro,
          topupDeltaMicro,
          totalDeltaMicro: starterDeltaMicro + subDeltaMicro + topupDeltaMicro,
          metadata: parseJsonObject(row.metadata_json),
          createdAt: Number(row.created_at),
        };
      });
      return { entries, total: Number(totalRow.total), limit, offset };
    });
    return Promise.resolve(result);
  }

  private async lookupGenerationCostUsd(
    generationId: string,
  ): Promise<{ ok: true; costUsd: number } | { ok: false; retryable: boolean }> {
    const apiKey = this.env.OPENROUTER_API_KEY?.trim();
    if (!apiKey) return { ok: false, retryable: false };
    const baseUrl = (this.env.OPENROUTER_BASE_URL?.trim() || 'https://openrouter.ai/api/v1').replace(
      /\/+$/,
      '',
    );
    try {
      const response = await fetch(
        `${baseUrl}/generation?id=${encodeURIComponent(generationId)}`,
        {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!response.ok) {
        const retryable = response.status === 404 || response.status === 429 || response.status >= 500;
        return { ok: false, retryable };
      }
      const body = (await response.json()) as { data?: { total_cost?: unknown } };
      const rawCost = body.data?.total_cost;
      return typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0
        ? { ok: true, costUsd: rawCost }
        : { ok: false, retryable: true };
    } catch {
      return { ok: false, retryable: true };
    }
  }

  async reconcileExpiredHolds(
    now = Date.now(),
  ): Promise<{ settled: number; deferred: number; released: number }> {
    const expiredHolds = this.storage.transactionSync(() =>
      this.storage.sql
        .exec<HoldRow>(
          `SELECT hold_id, reserved, starter_eligible, generation_id, model, expires_at, created_at
           FROM holds
           WHERE expires_at <= ?
           ORDER BY expires_at ASC`,
          now,
        )
        .toArray(),
    );

    const multiplier = resolveCostMultiplier(this.env);
    let settled = 0;
    let deferred = 0;
    let released = 0;

    for (const hold of expiredHolds) {
      if (!hold.generation_id) {
        await this.settleHold({
          holdId: hold.hold_id,
          actualMicro: 0,
          metadata: { reason: 'expired_unattached' },
          now,
        });
        released++;
        continue;
      }

      const lookup = await this.lookupGenerationCostUsd(hold.generation_id);
      if (lookup.ok) {
        const actualMicro = computeBilledMicro(lookup.costUsd, multiplier);
        await this.settleHold({
          holdId: hold.hold_id,
          actualMicro,
          metadata: {
            reason: 'alarm_generation_reconciled',
            openrouterCostUsd: lookup.costUsd,
          },
          now,
        });
        settled++;
      } else if (lookup.retryable && now - Number(hold.created_at) < GENERATION_MAX_AGE_MS) {
        this.storage.transactionSync(() => {
          this.storage.sql.exec(
            'UPDATE holds SET expires_at = ? WHERE hold_id = ?',
            now + GENERATION_DEFER_MS,
            hold.hold_id,
          );
        });
        deferred++;
      } else {
        await this.settleHold({
          holdId: hold.hold_id,
          actualMicro: 0,
          metadata: { reason: 'alarm_generation_unavailable' },
          now,
        });
        released++;
      }
    }

    await this.syncAlarm();
    return { settled, deferred, released };
  }
}

/**
 * Per-user SQLite-backed Durable Object managing Managed AI credit balances, atomic holds,
 * idempotent ledger entries, and alarm-driven crash/disconnect cost reconciliation.
 */
export class CreditLedger extends DurableObject<WorkerEnv> implements CreditLedgerRpc {
  private readonly core: CreditLedgerCore;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.core = new CreditLedgerCore(ctx.storage, env);
    void ctx.blockConcurrencyWhile(() => {
      this.core.initSchema();
      return Promise.resolve();
    });
  }

  reserveHold(input: ReserveHoldInput): Promise<ReserveHoldResult> {
    return this.core.reserveHold(input);
  }

  attachGenerationId(holdId: string, generationId: string): Promise<boolean> {
    return this.core.attachGenerationId(holdId, generationId);
  }

  settleHold(input: SettleHoldInput): Promise<SettleHoldResult> {
    return this.core.settleHold(input);
  }

  grantCredits(input: GrantCreditsInput): Promise<GrantCreditsResult> {
    return this.core.grantCredits(input);
  }

  clawbackCredits(input: ClawbackCreditsInput): Promise<ClawbackCreditsResult> {
    return this.core.clawbackCredits(input);
  }

  setFrozen(frozen: boolean, now?: number): Promise<WalletSnapshot> {
    return this.core.setFrozen(frozen, now);
  }

  getBalance(now?: number): Promise<WalletSnapshot> {
    return this.core.getBalance(now);
  }

  getMoneyTotals(): Promise<MoneyWallet> {
    return this.core.getMoneyTotals();
  }

  listEntries(limit?: number, offset?: number): Promise<LedgerListResult> {
    return this.core.listEntries(limit, offset);
  }

  // fallow-ignore-next-line unused-class-member
  reconcileExpiredHolds(
    now = Date.now(),
  ): Promise<{ settled: number; deferred: number; released: number }> {
    return this.core.reconcileExpiredHolds(now);
  }

  // fallow-ignore-next-line unused-class-member
  async alarm(): Promise<void> {
    await this.core.reconcileExpiredHolds(Date.now());
  }
}
