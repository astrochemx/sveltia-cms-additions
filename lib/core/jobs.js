import { runScheduledBuilds } from './builds.js';
import { retryTokenRevocation } from './git-tokens.js';
import { expireLocks, orphanDeadLocks } from './locks.js';
import { listHeartbeatClients } from './presence.js';
import { createScheduleNotifier } from './schedule-email.js';
import { runScheduledPublishing } from './scheduled-publishing.js';
import { getNextJobDueAt } from './store/jobs.js';
import { runTokenRotation } from './stored-tokens.js';

/**
 * Background jobs: releasing the locks of closed connections, retrying the token revocations the
 * provider didn’t take, publishing the entries scheduled to be, and rebuilding the site for the
 * entries dated in the future. A platform runs {@link runDueJobs} when its scheduler says they’re
 * due, e.g. from a Durable Object alarm or a cron job; running it more often is harmless.
 * @import { Database, Platform } from '../types.js';
 * @import { GitProvider } from './git-provider.js';
 */

/**
 * What a run of the jobs needs from the platform.
 * @typedef {object} JobContext
 * @property {Database} db The tenant’s database.
 * @property {string | undefined} adminSecret `ADMIN_SECRET`, which unlocks the data key.
 * @property {GitProvider} gitProvider The site’s Git provider, which revokes its tokens.
 * @property {string[]} [liveConnections] Connections still open, where the platform keeps them,
 * so the locks of those gone without closing, e.g. after a restart, start their grace period.
 * Without them, the tabs that still send heartbeats are.
 * @property {(message: Record<string, any>) => Promise<void> | void} [broadcast] Send a message to
 * every open tab, where the platform has live updates.
 * @property {Platform} [platform] Platform services, which email the people whose scheduled
 * publishes failed, where email can be sent, and refresh the own token of a scheduler whose access
 * has to be checked with it.
 * @property {any} [env] Platform bindings, along with `platform`.
 */

/**
 * Run the jobs that are due: retry the token revocations, release the locks whose grace period is
 * over, telling every open tab, and publish the scheduled entries that are due.
 * @param {JobContext} context Context.
 * @returns {Promise<number | null>} When the next job is due, if any.
 */
export const runDueJobs = async (context) => {
  const { db, adminSecret, gitProvider, liveConnections, broadcast, platform, env } = context;

  await retryTokenRevocation(db, adminSecret, gitProvider);
  await runTokenRotation(db, adminSecret, gitProvider);

  // Only after waiting for the provider, as a tab may have closed meanwhile, orphaning its locks
  await orphanDeadLocks(
    db,
    liveConnections ?? (await listHeartbeatClients(db)).map(({ connection }) => connection),
  );

  const { released, next: nextLock } = await expireLocks(db);

  await Promise.all(released.map((key) => broadcast?.({ type: 'changed', key, lock: null })));

  const nextPublish = await runScheduledPublishing({
    db,
    adminSecret,
    gitProvider,
    broadcast,
    notify: platform && env ? createScheduleNotifier({ db, platform, env }) : undefined,
    platform,
    env,
  });

  const nextBuild = await runScheduledBuilds({ db, adminSecret });

  const next = [nextLock, await getNextJobDueAt(db), nextPublish, nextBuild].filter(
    (at) => at !== null,
  );

  return next.length ? Math.min(...next) : null;
};
