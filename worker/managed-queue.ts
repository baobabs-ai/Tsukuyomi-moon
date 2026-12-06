import { DurableObject, type DurableObjectState } from 'cloudflare:workers';
import type { ManagedQueueDecision, WorkerEnv } from './types';

const MAX_WAIT_MS = 60_000;
const OFFER_MS = 10_000;
const MAX_RUN_MS = 15 * 60_000;
const MANAGED_LEASE_MS = 90_000;
const WAITING_PER_SLOT = 8;
const MAX_WAITING_PER_READER = 6;

function concurrency(raw: string | undefined, fallback: number, maximum: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= maximum ? n : fallback;
}

/** One coordinator per Managed provider account. Only tickets pass through this object. */
export class ManagedQueue extends DurableObject<WorkerEnv> {
  private readonly slots: number;
  private readonly readerSlots: number;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.slots = concurrency(env.MANAGED_AI_MAX_CONCURRENT, 64, 256);
    this.readerSlots = Math.min(this.slots, concurrency(env.MANAGED_AI_MAX_PER_READER, 2, 32));
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS tickets (
      ticket TEXT PRIMARY KEY, reader TEXT NOT NULL, model TEXT NOT NULL, turn INTEGER NOT NULL,
      state TEXT NOT NULL, deadline INTEGER NOT NULL, expires INTEGER NOT NULL
    )`);
    ctx.storage.sql.exec(
      'CREATE INDEX IF NOT EXISTS tickets_reader_state_turn ON tickets(reader, state, turn)',
    );
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cooldowns (model TEXT PRIMARY KEY, until_ms INTEGER NOT NULL)',
    );
  }

  private prune(now: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM tickets WHERE expires <= ?', now);
    sql.exec('DELETE FROM cooldowns WHERE until_ms <= ?', now);
  }

  private dispatch(now: number): void {
    const sql = this.ctx.storage.sql;
    const used = sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tickets WHERE state != 'waiting'")
      .one().n;
    for (let slot = used; slot < this.slots; slot++) {
      const next = sql
        .exec<{ ticket: string; reader: string }>(
          `WITH active AS (
          SELECT reader, COUNT(*) AS n FROM tickets WHERE state != 'waiting' GROUP BY reader
        )
        SELECT t.ticket, t.reader FROM tickets t LEFT JOIN active a ON a.reader = t.reader
        WHERE t.state = 'waiting' AND COALESCE(a.n, 0) < ?
          AND NOT EXISTS (SELECT 1 FROM cooldowns c WHERE c.model = t.model)
        ORDER BY COALESCE(a.n, 0), t.turn, t.rowid LIMIT 1`,
          this.readerSlots,
        )
        .toArray()[0];
      if (!next) return;
      sql.exec(
        "UPDATE tickets SET state = 'offered', expires = MIN(expires, ?) WHERE ticket = ?",
        now + OFFER_MS,
        next.ticket,
      );
      // FIFO within a reader. Move their remaining requests behind the other waiting readers.
      sql.exec(
        `UPDATE tickets SET turn = (SELECT MAX(turn) + 1 FROM tickets)
        WHERE reader = ? AND state = 'waiting'`,
        next.reader,
      );
    }
  }

  private decision(ticket: string, now: number): ManagedQueueDecision {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{ state: string; expires: number; cooldown: number | null }>(
        `SELECT t.state, t.expires, c.until_ms AS cooldown
      FROM tickets t LEFT JOIN cooldowns c ON c.model = t.model WHERE t.ticket = ?`,
        ticket,
      )
      .toArray()[0];
    if (!row) return { status: 'busy', retryAfter: 3 };
    if (row.state === 'running') return { status: 'ready', expires: row.expires };
    if (row.cooldown && row.cooldown >= row.expires) {
      sql.exec('DELETE FROM tickets WHERE ticket = ?', ticket);
      return { status: 'busy', retryAfter: Math.ceil((row.cooldown - now) / 1000) };
    }
    if (row.state === 'waiting') return { status: 'waiting' };
    const expires = now + MANAGED_LEASE_MS;
    sql.exec(
      "UPDATE tickets SET state = 'running', deadline = ?, expires = ? WHERE ticket = ?",
      now + MAX_RUN_MS,
      expires,
      ticket,
    );
    return { status: 'ready', expires };
  }

  enter(reader: string, ticket: string, model: string): ManagedQueueDecision {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      this.prune(now);
      if (!sql.exec('SELECT 1 FROM tickets WHERE ticket = ?', ticket).toArray().length) {
        const count = sql
          .exec<{ total: number; own: number }>(
            `SELECT COUNT(*) AS total,
          COUNT(CASE WHEN reader = ? THEN 1 END) AS own FROM tickets WHERE state = 'waiting'`,
            reader,
          )
          .one();
        if (
          count.total >= Math.max(48, this.slots * WAITING_PER_SLOT) ||
          count.own >= MAX_WAITING_PER_READER
        )
          return { status: 'busy', retryAfter: 3 };
        sql.exec(
          `INSERT INTO tickets (ticket, reader, model, turn, state, deadline, expires)
          VALUES (?, ?, ?, COALESCE((SELECT MIN(turn) FROM tickets WHERE reader = ? AND state = 'waiting'),
            (SELECT COALESCE(MAX(turn),0) + 1 FROM tickets)), 'waiting', ?, ?)`,
          ticket,
          reader,
          model,
          reader,
          now + MAX_WAIT_MS,
          now + MAX_WAIT_MS,
        );
      }
      this.dispatch(now);
      return this.decision(ticket, now);
    });
  }

  claim(ticket: string): ManagedQueueDecision {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.prune(now);
      this.dispatch(now);
      return this.decision(ticket, now);
    });
  }

  renew(ticket: string): number | null {
    const now = Date.now();
    return (
      this.ctx.storage.sql
        .exec<{ expires: number }>(
          `UPDATE tickets SET expires = MIN(deadline, ?)
      WHERE ticket = ? AND state = 'running' AND expires > ? RETURNING expires`,
          now + MANAGED_LEASE_MS,
          ticket,
          now,
        )
        .toArray()[0]?.expires ?? null
    );
  }

  leave(ticket: string, cooldownUntil = 0): void {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      if (cooldownUntil > now) {
        sql.exec(
          `INSERT INTO cooldowns(model, until_ms) SELECT model, ? FROM tickets WHERE ticket = ? AND state = 'running'
          ON CONFLICT(model) DO UPDATE SET until_ms = MAX(until_ms, excluded.until_ms)`,
          cooldownUntil,
          ticket,
        );
        // A slot offered before the provider's 429 may still be waiting for its owner to claim it.
        sql.exec(
          `UPDATE tickets SET state = 'waiting', expires = deadline WHERE state = 'offered'
          AND model = (SELECT model FROM tickets WHERE ticket = ?)`,
          ticket,
        );
      }
      sql.exec('DELETE FROM tickets WHERE ticket = ?', ticket);
      this.prune(now);
      this.dispatch(now);
    });
  }
}
