import { env } from 'cloudflare:workers';
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { CreditLedger } from '../credit-ledger';
import type { ReserveHoldResult } from '../types';

describe('CreditLedger Durable Object (real workerd SQLite runtime)', () => {
  it('prevents concurrent double-spend across parallel reserveHold calls and drains starter -> sub -> topup', async () => {
    const stub = env.CREDIT_LEDGER!.getByName(`user-concurrency-${crypto.randomUUID()}`);

    // Grant 100k starter, 50k expiring sub, and 80k non-expiring topup (total 230k starter-eligible, 130k standard)
    const now = Date.now();
    const g1 = await stub.grantCredits({
      txId: 'starter:u1',
      kind: 'starter_grant',
      starterDeltaMicro: 100_000,
      now,
    });
    expect(g1.alreadyApplied).toBe(false);

    // Idempotent duplicate grant must not double-credit
    const g1Dup = await stub.grantCredits({
      txId: 'starter:u1',
      kind: 'starter_grant',
      starterDeltaMicro: 100_000,
      now,
    });
    expect(g1Dup.alreadyApplied).toBe(true);
    expect(g1Dup.balance.starterBalanceMicro).toBe(100_000);

    await stub.grantCredits({
      txId: 'sub:inv1',
      kind: 'subscription_grant',
      subSetMicro: 50_000,
      subExpiresAt: now + 30 * 24 * 60 * 60 * 1000,
      now,
    });
    await stub.grantCredits({
      txId: 'topup:cs1',
      kind: 'topup_grant',
      topupDeltaMicro: 80_000,
      now,
    });

    // Fire 5 concurrent holds of 60k each on starter-eligible model (total 300k > 230k available):
    // exactly 3 must succeed (180k reserved) and 2 must fail with insufficient_credits!
    const results: ReserveHoldResult[] = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        stub.reserveHold({
          holdId: `conc-${i}`,
          estimatedMicro: 60_000,
          model: 'google/gemini-2.5-flash',
          starterEligible: true,
          now,
        }),
      ),
    );
    const succeeded = results.filter((r) => r.ok);
    const rejected = results.filter((r) => !r.ok);
    expect(succeeded).toHaveLength(3);
    expect(rejected).toHaveLength(2);
    expect(rejected.every((r) => !r.ok && r.reason === 'insufficient_credits')).toBe(true);

    // Two flexible requests race for the remaining 50k. Exactly one can reserve it.
    const flexible: ReserveHoldResult[] = await Promise.all(
      ['fit-a', 'fit-b'].map((holdId) =>
        stub.reserveHold({
          holdId,
          estimatedMicro: 60_000,
          minimumMicro: 1_000,
          model: 'openai/gpt-4.1-mini',
          starterEligible: true,
          now,
        }),
      ),
    );
    expect(flexible.filter((r) => r.ok)).toHaveLength(1);
    expect(flexible.find((r) => r.ok)).toMatchObject({ reservedMicro: 50_000 });
    expect(flexible.find((r) => !r.ok)).toMatchObject({
      reason: 'insufficient_credits',
      requiredMicro: 1_000,
    });
    for (const r of flexible)
      if (r.ok) await stub.settleHold({ holdId: r.holdId, actualMicro: 0, now });

    // Release the 3 holds, then test exact tri-bucket drain order on a 170k starter-eligible charge:
    // 100k starter -> 50k sub -> 20k topup (leaving 0 starter, 0 sub, 60k topup)
    for (const r of succeeded) {
      if (r.ok) {
        await stub.settleHold({ holdId: r.holdId, actualMicro: 0, now });
      }
    }

    const drainHold = await stub.reserveHold({
      holdId: 'drain-1',
      estimatedMicro: 170_000,
      model: 'google/gemini-2.5-flash',
      starterEligible: true,
      now,
    });
    expect(drainHold.ok).toBe(true);

    const settled = await stub.settleHold({
      holdId: 'drain-1',
      actualMicro: 170_000,
      metadata: { model: 'google/gemini-2.5-flash' },
      now,
    });
    expect(settled.alreadySettled).toBe(false);
    expect(settled.chargedMicro).toBe(170_000);
    expect(settled.balance.starterBalanceMicro).toBe(0);
    expect(settled.balance.subBalanceMicro).toBe(0);
    expect(settled.balance.topupBalanceMicro).toBe(60_000);

    // Idempotent duplicate settleHold does not deduct again
    const settledAgain = await stub.settleHold({ holdId: 'drain-1', actualMicro: 170_000, now });
    expect(settledAgain.alreadySettled).toBe(true);
    expect(settledAgain.balance.topupBalanceMicro).toBe(60_000);
  });

  it('enforces starter-only bucket separation, subscription expiry, freeze, clawback, and persistence across DO eviction', async () => {
    const name = `user-evict-${crypto.randomUUID()}`;
    const stub = env.CREDIT_LEDGER!.getByName(name);
    const now = Date.now();

    await stub.grantCredits({
      txId: 'starter:u2',
      kind: 'starter_grant',
      starterDeltaMicro: 100_000,
      now,
    });

    // Standard (non-starter) model MUST be rejected when user only holds starter credits
    const blockedStandard = await stub.reserveHold({
      holdId: 'std-blocked',
      estimatedMicro: 10_000,
      model: 'google/gemini-2.5-pro',
      starterEligible: false,
      now,
    });
    expect(blockedStandard.ok).toBe(false);
    if (!blockedStandard.ok) {
      expect(blockedStandard.reason).toBe('insufficient_credits');
      expect(blockedStandard.balance.availableForStandardMicro).toBe(0);
      expect(blockedStandard.balance.availableForStarterModelsMicro).toBe(100_000);
    }

    // Grant expiring sub (40k, expires in 1s) + non-expiring topup (30k)
    await stub.grantCredits({
      txId: 'sub:exp',
      kind: 'subscription_grant',
      subSetMicro: 40_000,
      subExpiresAt: now + 1000,
      now,
    });
    await stub.grantCredits({
      txId: 'topup:keep',
      kind: 'topup_grant',
      topupDeltaMicro: 30_000,
      now,
    });

    // After sub expires, sub_balance becomes 0 while topup_balance persists untouched!
    const afterExpiry = await stub.getBalance(now + 2000);
    expect(afterExpiry.subBalanceMicro).toBe(0);
    expect(afterExpiry.topupBalanceMicro).toBe(30_000);
    expect(afterExpiry.starterBalanceMicro).toBe(100_000);

    // Clawback 10k from topup + freeze account
    const clawed = await stub.clawbackCredits({
      txId: 'refund:ch1:1000',
      amountMicro: 10_000,
      targetBucket: 'topup',
      freezeAccount: true,
      now: now + 2000,
    });
    expect(clawed.alreadyApplied).toBe(false);
    expect(clawed.balance.topupBalanceMicro).toBe(20_000);
    expect(clawed.balance.frozen).toBe(true);

    // Frozen account blocks even starter-eligible holds
    const frozenHold = await stub.reserveHold({
      holdId: 'frozen-1',
      estimatedMicro: 1_000,
      model: 'google/gemini-2.5-flash',
      starterEligible: true,
      now: now + 2000,
    });
    expect(frozenHold.ok).toBe(false);
    if (!frozenHold.ok) expect(frozenHold.reason).toBe('frozen');

    // Evict Durable Object completely and verify SQLite state survives intact!
    await evictDurableObject(stub);
    const freshStub = env.CREDIT_LEDGER!.getByName(name);
    const persisted = await freshStub.getBalance(now + 2000);
    expect(persisted.starterBalanceMicro).toBe(100_000);
    expect(persisted.topupBalanceMicro).toBe(20_000);
    expect(persisted.frozen).toBe(true);

    const history = await freshStub.listEntries(10, 0);
    expect(history.total).toBe(4);
    expect(history.entries[0]?.txId).toBe('refund:ch1:1000');

    // Finding #7: NaN/Infinity inputs return structured `ok: false` without crashing the DO isolate
    // or bypassing `available < NaN`, and clamped negative starterDeltaMicro records `next - prev`.
    const nanHold = await freshStub.reserveHold({
      holdId: 'bad-nan',
      estimatedMicro: Number.NaN,
      model: 'google/gemini-2.5-flash',
      starterEligible: true,
      now: now + 2000,
    });
    expect(nanHold.ok).toBe(false);
    if (!nanHold.ok) expect(nanHold.reason).toBe('invalid_amount');

    const infSettle = await freshStub.settleHold({
      holdId: 'bad-inf',
      actualMicro: Number.POSITIVE_INFINITY,
    });
    expect(infSettle.ok).toBe(false);

    const nanClaw = await freshStub.clawbackCredits({ txId: 'bad-cb', amountMicro: Number.NaN });
    expect(nanClaw.ok).toBe(false);

    const nanGrant = await freshStub.grantCredits({
      txId: 'bad-grant',
      kind: 'admin_adjust',
      topupDeltaMicro: Number.POSITIVE_INFINITY,
    });
    expect(nanGrant.ok).toBe(false);

    await freshStub.grantCredits({
      txId: 'clamp-starter-test',
      kind: 'admin_adjust',
      starterDeltaMicro: -500_000, // exceeds 100_000 starter balance -> clamps to 0
      now: now + 2001,
    });
    const clampedHistory = await freshStub.listEntries(1, 0);
    expect(clampedHistory.entries[0]?.starterDeltaMicro).toBe(-100_000);
    expect((await freshStub.getBalance(now + 2001)).starterBalanceMicro).toBe(0);

    // Verify schema_meta persisted in DO SQLite directly
    const schemaVersion = await runInDurableObject<CreditLedger, string>(
      freshStub,
      (_instance, state) => {
        const row = state.storage.sql
          .exec<{ value: string }>("SELECT value FROM schema_meta WHERE key = 'version'")
          .one();
        return row.value;
      },
    );
    expect(schemaVersion).toBe('1');
  });

  it('reconciles expired holds via DO alarm (unattached release, 200 generation settle, 404 defer < 5m, 404 release >= 5m)', async () => {
    const stub = env.CREDIT_LEDGER!.getByName(`user-alarm-${crypto.randomUUID()}`);
    const now = Date.now();

    await stub.grantCredits({
      txId: 'topup:alarm',
      kind: 'topup_grant',
      topupDeltaMicro: 200_000,
      now,
    });

    // Reserve an unattached hold with future TTL so workerd schedules (not auto-fires) the alarm,
    // then backdate expires_at in SQLite to simulate wall-clock expiration.
    const unattached = await stub.reserveHold({
      holdId: 'hold-unattached',
      estimatedMicro: 50_000,
      model: 'google/gemini-2.5-flash',
      starterEligible: true,
      ttlMs: 60_000,
      now,
    });
    expect(unattached.ok).toBe(true);
    await runInDurableObject<CreditLedger, void>(stub, (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE holds SET expires_at = ? WHERE hold_id = ?',
        now - 1_000,
        'hold-unattached',
      );
    });

    // Run DO alarm synchronously via cloudflare:test helper
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    // Unattached expired hold must be released with 0 cost and alarm cleared
    const afterRelease = await stub.getBalance(now);
    expect(afterRelease.activeHoldsMicro).toBe(0);
    expect(afterRelease.topupBalanceMicro).toBe(200_000);
    expect(await runDurableObjectAlarm(stub)).toBe(false);

    // 2) Attached generation_id: 404 when hold age < 5 min defers +30s (does not drop hold)
    const deferredHold = await stub.reserveHold({
      holdId: 'hold-defer',
      estimatedMicro: 40_000,
      model: 'google/gemini-2.5-flash',
      starterEligible: true,
      ttlMs: 60_000,
      now,
    });
    expect(deferredHold.ok).toBe(true);
    expect(await stub.attachGenerationId('hold-defer', 'gen-lag-404')).toBe(true);
    await runInDurableObject<CreditLedger, void>(stub, (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE holds SET expires_at = ? WHERE hold_id = ?',
        now - 1_000,
        'hold-defer',
      );
    });

    const deferRes = await runInDurableObject<
      CreditLedger,
      { result: { settled: number; deferred: number; released: number }; calledUrl: string }
    >(stub, async (instance) => {
      const origFetch = globalThis.fetch;
      let calledUrl = '';
      globalThis.fetch = ((input: RequestInfo | URL) => {
        calledUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return Promise.resolve(new Response('not ready yet', { status: 404 }));
      }) as unknown as typeof fetch;
      try {
        const result = await instance.reconcileExpiredHolds(now + 1_000);
        return { result, calledUrl };
      } finally {
        globalThis.fetch = origFetch;
      }
    });
    expect(deferRes.calledUrl).toBe('https://openrouter.test/api/v1/generation?id=gen-lag-404');
    expect(deferRes.result).toEqual({ settled: 0, deferred: 1, released: 0 });
    expect((await stub.getBalance(now + 1_000)).activeHoldsMicro).toBe(40_000);

    // Next alarm pass after +35s gets 200 OK with total_cost = $0.01 -> charges 13_500 microcredits
    const settleRes = await runInDurableObject<
      CreditLedger,
      { settled: number; deferred: number; released: number }
    >(stub, async (instance) => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (() =>
        Promise.resolve(
          new Response(JSON.stringify({ data: { id: 'gen-lag-404', total_cost: 0.01 } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )) as unknown as typeof fetch;
      try {
        return await instance.reconcileExpiredHolds(now + 35_000);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
    expect(settleRes).toEqual({ settled: 1, deferred: 0, released: 0 });

    const afterReconcile = await stub.getBalance(now + 35_000);
    expect(afterReconcile.activeHoldsMicro).toBe(0);
    expect(afterReconcile.topupBalanceMicro).toBe(200_000 - 13_500);

    // 3) Attached generation_id still returning 404 past 5-minute max age is permanently released as 0
    const oldHold = await stub.reserveHold({
      holdId: 'hold-old-404',
      estimatedMicro: 30_000,
      model: 'google/gemini-2.5-flash',
      starterEligible: true,
      ttlMs: 60_000,
      now: now + 35_000,
    });
    expect(oldHold.ok).toBe(true);
    expect(await stub.attachGenerationId('hold-old-404', 'gen-gone-404')).toBe(true);

    const releaseOld = await runInDurableObject<
      CreditLedger,
      { settled: number; deferred: number; released: number }
    >(stub, async (instance) => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (() =>
        Promise.resolve(new Response('not found', { status: 404 }))) as unknown as typeof fetch;
      try {
        return await instance.reconcileExpiredHolds(now + 35_000 + 6 * 60 * 1000);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
    expect(releaseOld).toEqual({ settled: 0, deferred: 0, released: 1 });
    expect((await stub.getBalance(now + 35_000 + 6 * 60 * 1000)).activeHoldsMicro).toBe(0);
    expect((await stub.getBalance(now + 35_000 + 6 * 60 * 1000)).topupBalanceMicro).toBe(
      200_000 - 13_500,
    );
  });
});
