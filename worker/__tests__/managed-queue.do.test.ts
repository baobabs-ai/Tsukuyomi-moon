import { env } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { ManagedQueue } from '../managed-queue';
import type { ManagedQueueDecision } from '../types';

const pool = () => env.MANAGED_QUEUE!.getByName(crypto.randomUUID());

describe('Managed OpenRouter account scheduler (real workerd)', () => {
  it('serves 100 readers fairly across a restart and keeps a whole book to two slots', async () => {
    const q = pool();
    const book: ManagedQueueDecision[] = await Promise.all(
      ['a1', 'a2', 'a3', 'a4'].map((id) => q.enter('book', id, 'fast')),
    );
    expect(book.map((turn) => turn.status)).toEqual(['ready', 'ready', 'waiting', 'waiting']);
    await q.enter('second', 'b1', 'fast');
    await q.enter('second', 'b2', 'deep');
    const readers = Array.from({ length: 98 }, (_, i) => 'reader-' + i);
    const turns: ManagedQueueDecision[] = await Promise.all(
      readers.map((id) => q.enter(id, id, 'fast')),
    );
    const running = readers.filter((_, i) => turns[i]?.status === 'ready');
    const waiting = readers.filter((_, i) => turns[i]?.status === 'waiting');
    expect(running).toHaveLength(60);
    expect(waiting).toHaveLength(38);

    await evictDurableObject(q);
    await q.leave('a1');
    for (const [i, reader] of waiting.entries()) {
      expect((await q.claim('a3')).status).toBe('waiting');
      expect((await q.claim(reader)).status).toBe('ready');
      await q.leave(running[i]!);
    }
    expect((await q.claim('a3')).status).toBe('ready');
    expect((await q.claim('a4')).status).toBe('waiting');
  });

  it('bounds the 512-request backlog and clears abandoned permits without reviving them', async () => {
    const q = pool();
    for (let i = 0; i < 8; i++) await q.enter('a', 'a' + i, 'fast');
    expect(await q.enter('a', 'a8', 'fast')).toMatchObject({ status: 'busy' });
    for (let i = 0; i < 62; i++) await q.enter('r' + i, 'r' + i, 'fast');
    expect((await q.enter('next', 'next', 'fast')).status).toBe('waiting');
    await runInDurableObject<ManagedQueue, void>(q, (_instance, state) => {
      const expiry = Date.now() + 60_000;
      state.storage.sql.exec(
        `WITH RECURSIVE sequence(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 504
      ) INSERT INTO tickets SELECT 'w'||n, 'w'||n, 'fast', 1000+n, 'waiting', ?, ? FROM sequence`,
        expiry,
        expiry,
      );
    });
    expect((await q.enter('last', 'last', 'fast')).status).toBe('waiting');
    expect((await q.enter('extra', 'extra', 'fast')).status).toBe('busy');
    expect(await q.renew('a0')).toEqual(expect.any(Number));
    await runInDurableObject<ManagedQueue, void>(q, (_instance, state) => {
      state.storage.sql.exec("UPDATE tickets SET expires=0 WHERE ticket IN ('a0','a2','r0')");
    });
    expect(await q.renew('a0')).toBeNull();
    expect((await q.claim('a0')).status).toBe('busy');
    expect((await q.claim('a2')).status).toBe('busy');
    expect((await q.claim('next')).status).toBe('ready');
    await q.leave('a0');
    const deadline = Date.now() + 3000;
    await runInDurableObject<ManagedQueue, void>(q, (_instance, state) => {
      state.storage.sql.exec("UPDATE tickets SET deadline = ? WHERE ticket = 'next'", deadline);
    });
    expect(await q.renew('next')).toBe(deadline);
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
