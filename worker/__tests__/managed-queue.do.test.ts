import { env } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { ManagedQueue } from '../managed-queue';
import type { ManagedQueueDecision } from '../types';

const pool = () => env.MANAGED_QUEUE!.getByName(crypto.randomUUID());

describe('Managed OpenRouter account scheduler (real workerd)', () => {
  it('keeps capacity for other readers, rotates turns and preserves FIFO across a restart', async () => {
    const q = pool();
    const starts: ManagedQueueDecision[] = await Promise.all(
      ['a1', 'a2', 'a3', 'a4'].map((id) => q.enter('book', id, 'fast')),
    );
    expect(starts.map((x) => x.status)).toEqual(['ready', 'ready', 'waiting', 'waiting']);
    expect((await q.enter('second', 'b1', 'fast')).status).toBe('ready');
    expect((await q.enter('second', 'b2', 'deep')).status).toBe('ready');
    for (const [reader, id] of [
      ['third', 'c1'],
      ['third', 'c2'],
      ['fourth', 'd1'],
    ] as const)
      expect((await q.enter(reader, id, 'fast')).status).toBe('waiting');
    await evictDurableObject(q);
    expect((await q.claim('a1')).status).toBe('ready');
    await q.leave('a1');
    expect((await q.claim('a3')).status).toBe('waiting');
    expect((await q.claim('c1')).status).toBe('ready');
    expect((await q.claim('c2')).status).toBe('waiting');
    await q.leave('b1');
    expect((await q.claim('d1')).status).toBe('ready');
    await q.leave('d1');
    expect((await q.claim('a3')).status).toBe('ready');
    expect((await q.claim('a4')).status).toBe('waiting');
  });

  it('bounds both backlogs and clears abandoned or expired permits without reviving them', async () => {
    const q = pool();
    for (let i = 0; i < 8; i++) await q.enter('a', 'a' + i, 'fast');
    expect(await q.enter('a', 'a8', 'fast')).toMatchObject({ status: 'busy' });
    for (let i = 0; i < 44; i++) await q.enter('r' + i, 'r' + i, 'fast');
    expect(await q.enter('extra', 'extra', 'fast')).toMatchObject({ status: 'busy' });
    expect(await q.renew('a0')).toEqual(expect.any(Number));
    await runInDurableObject<ManagedQueue, void>(q, (_instance, state) => {
      state.storage.sql.exec("UPDATE tickets SET expires=0 WHERE ticket IN ('a0','a2','r0')");
    });
    expect(await q.renew('a0')).toBeNull();
    expect(await q.claim('a0')).toMatchObject({ status: 'busy' });
    expect(await q.claim('a2')).toMatchObject({ status: 'busy' });
    expect(await q.claim('r2')).toMatchObject({ status: 'ready' });
    await q.leave('a0');
    const deadline = Date.now() + 3000;
    await runInDurableObject<ManagedQueue, void>(q, (_instance, state) => {
      state.storage.sql.exec("UPDATE tickets SET deadline = ? WHERE ticket = 'r2'", deadline);
    });
    expect(await q.renew('r2')).toBe(deadline);
  });

  it('honors provider cooldown for one model, including unclaimed slots, and resumes after expiry', async () => {
    const q = pool();
    for (const id of ['a1', 'a2']) await q.enter('a', id, 'fast');
    await q.enter('a', 'a3', 'fast');
    await q.leave('a1');
    await q.leave('a2', Date.now() + 120000);
    expect(await q.claim('a3')).toMatchObject({ status: 'busy', retryAfter: expect.any(Number) });
    expect(await q.enter('b', 'b1', 'fast')).toMatchObject({ status: 'busy' });
    expect(await q.enter('b', 'b2', 'deep')).toMatchObject({ status: 'ready' });
    await runInDurableObject<ManagedQueue, void>(q, (_instance, state) => {
      state.storage.sql.exec('UPDATE cooldowns SET until_ms=0');
    });
    expect(await q.enter('b', 'b3', 'fast')).toMatchObject({ status: 'ready' });
  });
});
