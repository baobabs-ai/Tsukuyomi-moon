import { AUTH_RATE_WINDOW_MS } from './auth';
import { sweepExpiredPendingBlobs } from './sync';
import type { WorkerEnv } from './types';

const MAX_SWEEP_ROUNDS = 10;

/**
 * Scheduled (cron) housekeeping: removes expired sessions, OAuth states, stale rate-limit
 * buckets, and deletes abandoned staged / superseded R2 blobs for every account — including
 * accounts that never come back to trigger the per-request sweep.
 */
export async function runScheduledMaintenance(
  env: WorkerEnv,
  now = Date.now(),
): Promise<{ blobsDeleted: number }> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM oauth_states WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM auth_rate_limits WHERE window_start <= ?').bind(
      now - AUTH_RATE_WINDOW_MS,
    ),
  ]);

  let blobsDeleted = 0;
  for (let round = 0; round < MAX_SWEEP_ROUNDS; round++) {
    const deleted = await sweepExpiredPendingBlobs(env, now);
    blobsDeleted += deleted;
    if (deleted === 0) break;
  }
  return { blobsDeleted };
}
