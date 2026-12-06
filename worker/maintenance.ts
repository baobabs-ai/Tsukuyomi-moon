import { AUTH_RATE_WINDOW_MS } from './auth';
import { reconcileProcessingFees } from './processing-fees';
import { settleVestedReferrals } from './referrals';
import {
  deleteUserCloudLibrary,
  FREE_INACTIVITY_TTL_MS,
  sweepExpiredPendingBlobs,
} from './sync';
import type { WorkerEnv } from './types';

const MAX_SWEEP_ROUNDS = 10;
const MAX_INACTIVE_PURGE_PER_RUN = 25;

/**
 * Purges stale cloud backups belonging to inactive free-tier accounts (both `last_synced_at`
 * and `last_active_at` older than 90 days). Deletes only the cloud library — never the account.
 */
async function purgeInactiveFreeLibraries(env: WorkerEnv, now: number): Promise<number> {
  const cutoff = now - FREE_INACTIVITY_TTL_MS;
  const stale = await env.DB.prepare(
    `SELECT u.id
     FROM users u
     INNER JOIN sync_manifests m ON m.user_id = u.id
     WHERE u.plan = 'free'
       AND m.last_synced_at > 0
       AND m.last_synced_at <= ?1
       AND u.last_active_at <= ?1
     ORDER BY m.last_synced_at ASC
     LIMIT ?2`,
  )
    .bind(cutoff, MAX_INACTIVE_PURGE_PER_RUN)
    .all<{ id: string }>();

  let purged = 0;
  for (const row of stale.results) {
    await deleteUserCloudLibrary(env, row.id);
    purged++;
  }
  return purged;
}

/**
 * Scheduled (cron) housekeeping: removes expired sessions, OAuth states, stale rate-limit
 * buckets, settles vested 14-day referral rewards, purges inactive free-tier cloud backups,
 * and deletes abandoned staged / superseded R2 blobs for every account.
 */
export async function runScheduledMaintenance(
  env: WorkerEnv,
  now = Date.now(),
): Promise<{ blobsDeleted: number; inactiveLibrariesPurged: number; referralsVested: number }> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM oauth_states WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM auth_rate_limits WHERE window_start <= ?').bind(
      now - AUTH_RATE_WINDOW_MS,
    ),
  ]);

  const [inactiveLibrariesPurged, referralsVested] = await Promise.all([
    purgeInactiveFreeLibraries(env, now),
    settleVestedReferrals(env, now),
    reconcileProcessingFees(env, now),
  ]);

  let blobsDeleted = 0;
  for (let round = 0; round < MAX_SWEEP_ROUNDS; round++) {
    const deleted = await sweepExpiredPendingBlobs(env, now);
    blobsDeleted += deleted;
    if (deleted === 0) break;
  }
  return { blobsDeleted, inactiveLibrariesPurged, referralsVested };
}
