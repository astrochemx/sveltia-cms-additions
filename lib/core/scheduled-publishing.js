import { canEdit } from './auth/options.js';
import { findUserById } from './auth/users.js';
import { getDataKeyState } from './crypto/data-key.js';
import { ProviderError } from './git-provider.js';
import { createUserTokenRefresher } from './provider-accounts.js';
import { checkRuleMember } from './rule-membership.js';
import {
  checkProviderAccess,
  checkPullRequest,
  getPullRequestAccess,
  toPublicSchedule,
} from './schedules.js';
import {
  deleteOldScheduleRows,
  getNextScheduleAttemptAt,
  getScheduleRow,
  listDueScheduleRows,
  updateScheduleRow,
} from './store/schedules.js';
import { getRetryDelay } from './time.js';

/**
 * The background job of the scheduled publishing: it merges the pull requests that are due, each
 * pinned to the commit it was scheduled at. See `schedules.js`.
 * @import { Database, Platform } from '../types.js';
 * @import { GitProvider, PullRequestAccess } from './git-provider.js';
 * @import { ScheduleError } from './schedules.js';
 * @import { ScheduleRow, ScheduleRowWithUser } from './store/schedules.js';
 */

/**
 * Most publishes tried in one run of the jobs. A platform limits the requests a run sends out,
 * e.g. to 50 on Cloudflare’s free plan, which the other jobs share. At worst, on GitHub, each
 * publish takes 13. Checking that the person who scheduled it still belongs to their organization
 * takes 4: a token, the membership, the organization, and revoking the token. Checking their access
 * to the repository takes 5: a token, their permission, their new username if they were renamed,
 * their permission again, and revoking the token (Gitea and Forgejo take 4, GitLab 2). Publishing
 * takes 4: reading the pull request, merging it, reading it again, and deleting its branch, or
 * sending an email instead if it fails. With 2 more for the run’s own token, 3 publishes take 41,
 * while 4 would take 54. The rest are tried in the next run, right after.
 */
export const BATCH_SIZE = 3;

/**
 * How long after its time a publish keeps being tried, e.g. while required checks are running or
 * the provider is down, before it fails.
 */
export const RETRY_WINDOW = 60 * 60 * 1000;

/**
 * How long a run of the jobs has to finish a publish before another takes it over, as the first is
 * taken to have stopped, e.g. as the platform restarted.
 */
const PUBLISHING_LEASE = 5 * 60 * 1000;

/**
 * How long a done publish is kept, so the CMS can tell what became of it, and how long one that
 * failed or is held is kept, unless it’s scheduled again.
 */
export const PUBLISHED_RETENTION = 7 * 24 * 60 * 60 * 1000;
export const FAILED_RETENTION = 30 * 24 * 60 * 60 * 1000;

/**
 * What a run of the scheduled publishing needs.
 * @typedef {object} PublishContext
 * @property {Database} db The tenant’s database.
 * @property {string | undefined} adminSecret `ADMIN_SECRET`.
 * @property {GitProvider} gitProvider The site’s Git provider.
 * @property {(message: Record<string, any>) => Promise<void> | void} [broadcast] Send a message to
 * every open tab, where the platform has live updates.
 * @property {(row: ScheduleRowWithUser) => Promise<void>} [notify] Tell the person who scheduled
 * an entry that it couldn’t be published.
 * @property {Platform} [platform] Platform services, with which the own token of someone who signs
 * in with the provider is refreshed, should their access have to be checked with it.
 * @property {any} [env] Platform bindings, along with `platform`.
 */

/**
 * Outcome of an attempt.
 * @typedef {{ status: 'published', mergeSha: string | null } | { status: 'failed' | 'held',
 * error: ScheduleError } | { status: 'retry', error: ScheduleError }} Outcome
 */

/**
 * Check whether the person who scheduled an entry may still publish it: they can still sign in as
 * an editor or an admin, if a sign-up rule let them in, still belong to its organization, and if
 * they sign in with the provider, can still push to the repository there.
 * @param {PublishContext} context Context.
 * @param {string | null} userId User ID.
 * @returns {Promise<Outcome | null>} `null` if they may, or the outcome for what they scheduled:
 * held if they may not, or tried again if the provider can’t tell.
 */
const checkScheduler = async ({ db, adminSecret, gitProvider, platform, env }, userId) => {
  const user = userId ? await findUserById(db, userId) : null;

  if (!user || user.banned || !canEdit(user.role)) {
    return { status: 'held', error: 'scheduler_lost_access' };
  }

  /**
   * Get the keys derived from the data key.
   * @returns {Promise<import('../types.js').DataKeys | null>} Keys, or `null` while it’s locked.
   */
  const getKeys = async () => {
    const state = await getDataKeyState(db, adminSecret);

    return state.status === 'ok' ? state.keys : null;
  };

  const membership = await checkRuleMember(db, gitProvider, user.id, getKeys).catch(
    () => 'unknown',
  );

  if (membership === 'lapsed') {
    return { status: 'held', error: 'scheduler_lost_access' };
  }

  if (membership === 'unknown') {
    return { status: 'retry', error: 'provider_error' };
  }

  const access = await checkProviderAccess(db, gitProvider, user.id, getKeys, {
    scheduled: true,
    refreshUserToken: platform
      ? createUserTokenRefresher({
          platform,
          env,
          db,
          adminSecret,
          provider: gitProvider,
          userId: user.id,
        })
      : undefined,
  }).catch(() => 'unknown');

  if (access === 'denied') {
    return { status: 'held', error: 'scheduler_lost_access' };
  }

  return access === 'unknown' ? { status: 'retry', error: 'provider_error' } : null;
};

/**
 * Check whether a provider’s error won’t go away by trying again, e.g. the service isn’t allowed to
 * merge into a protected branch, or to change a CI workflow, rather than the provider being down or
 * limiting requests.
 * @param {unknown} error Error.
 * @returns {boolean} Result.
 */
const isPermanentError = (error) =>
  error instanceof ProviderError &&
  error.providerStatus >= 400 &&
  error.providerStatus < 500 &&
  error.providerStatus !== 429 &&
  !(/** @type {any} */ (error).rateLimited);

/**
 * Delete a merged pull request’s branch, as the CMS does once it has published an entry. It’s left
 * behind if it can’t be.
 * @param {PullRequestAccess} pullRequests Access to the pull requests.
 * @param {ScheduleRow} row Schedule.
 * @returns {Promise<void>}
 */
const deleteMergedBranch = async (pullRequests, row) => {
  await pullRequests.deleteBranch(row.branch).catch(() => undefined);
};

/**
 * Get the outcome for a pull request that isn’t as a schedule expects it. Another try won’t change
 * that, except for a branch that has moved on: the entry may have been saved just before its time,
 * and the CMS takes a few seconds to move the schedule to the new commit, so it’s tried once more.
 * @param {ScheduleError} error What’s wrong.
 * @param {ScheduleRow} row Schedule.
 * @returns {Outcome} Outcome.
 */
const getChangedOutcome = (error, row) => ({
  status: error === 'head_moved' && row.error !== 'head_moved' ? 'retry' : 'failed',
  error,
});

/**
 * Try to publish an entry: merge its pull request, pinned to the commit on record.
 * @param {PullRequestAccess} pullRequests Access to the pull requests.
 * @param {ScheduleRow} row Schedule.
 * @returns {Promise<Outcome>} Outcome.
 */
const attemptPublish = async (pullRequests, row) => {
  const before = await pullRequests.get(row.pull_request);

  // Merged already, by a previous attempt that stopped before saving it, or by someone else, maybe
  // long ago. The branch is left alone: a newer draft of the entry may use the same name by now
  if (before?.state === 'merged') {
    return { status: 'published', mergeSha: before.mergeSha };
  }

  const error = checkPullRequest(before, row);

  if (error) {
    return getChangedOutcome(error, row);
  }

  // Missed by far, e.g. while the service was down: publishing it now could surprise everyone
  if (row.attempts === 0 && Date.now() > row.publish_at + RETRY_WINDOW) {
    return { status: 'failed', error: 'missed' };
  }

  /** @type {boolean} */
  let merged;

  try {
    merged = await pullRequests.merge(row.pull_request, {
      sha: row.head_sha,
      method: row.merge_method,
      title: row.title,
    });
  } catch (mergeError) {
    if (!isPermanentError(mergeError)) {
      throw mergeError;
    }

    // E.g. the pull request was closed meanwhile, which some providers answer with a 404
    return {
      status: 'failed',
      error: checkPullRequest(await pullRequests.get(row.pull_request), row) ?? 'not_allowed',
    };
  }

  const after = await pullRequests.get(row.pull_request);

  if (merged || after?.state === 'merged') {
    await deleteMergedBranch(pullRequests, row);

    return { status: 'published', mergeSha: after?.mergeSha ?? null };
  }

  const changedError = checkPullRequest(after, row);

  // Refused as it changed meanwhile, or as it can’t be merged yet, e.g. while required checks are
  // running
  return changedError
    ? getChangedOutcome(changedError, row)
    : { status: 'retry', error: 'not_mergeable' };
};

/**
 * Save the outcome of an attempt, and tell every open tab and, if it failed, the person who
 * scheduled it.
 * @param {PublishContext} context Context.
 * @param {ScheduleRowWithUser} row Schedule as claimed for the attempt.
 * @param {Outcome} outcome Outcome.
 * @param {number} now Time of the attempt.
 * @returns {Promise<void>}
 */
const saveOutcome = async ({ db, broadcast, notify }, row, outcome, now) => {
  /** @type {Partial<ScheduleRow>} */
  let changes;

  if (outcome.status === 'published') {
    changes = { status: 'published', error: null, merge_sha: outcome.mergeSha };
  } else if (outcome.status === 'retry' && now < row.publish_at + RETRY_WINDOW) {
    changes = {
      status: 'pending',
      error: outcome.error,
      next_attempt_at: now + getRetryDelay(row.attempts),
    };
  } else {
    changes = { status: outcome.status === 'held' ? 'held' : 'failed', error: outcome.error };
  }

  // Nothing changes a claimed row but the run that claimed it, unless it took too long and
  // another run took it over
  if (
    !(await updateScheduleRow(db, row, { ...changes, attempts: row.attempts + 1, updated_at: now }))
  ) {
    return;
  }

  const saved = /** @type {ScheduleRowWithUser} */ (await getScheduleRow(db, row.entry_key));

  await broadcast?.({ type: 'schedule', key: row.entry_key, schedule: toPublicSchedule(saved) });

  if (saved.status === 'failed' || saved.status === 'held') {
    await notify?.(saved).catch(() => undefined);
  }
};

/**
 * Claim the publishes that are due for this run, so nothing changes them while they’re being
 * published, and another run can take them over if this one stops.
 * @param {Database} db Database.
 * @param {number} now Current time.
 * @returns {Promise<ScheduleRowWithUser[]>} Claimed schedules.
 */
const claimDueRows = async (db, now) => {
  /** @type {ScheduleRowWithUser[]} */
  const claimed = [];

  // eslint-disable-next-line no-restricted-syntax
  for (const row of await listDueScheduleRows(db, { now, limit: BATCH_SIZE })) {
    const changes = {
      status: /** @type {const} */ ('publishing'),
      next_attempt_at: now + PUBLISHING_LEASE,
    };

    // eslint-disable-next-line no-await-in-loop
    if (await updateScheduleRow(db, row, changes)) {
      claimed.push({ ...row, ...changes, version: row.version + 1 });
    }
  }

  return claimed;
};

/**
 * Try to publish entries whose schedulers may still publish them, over one connection.
 * @param {PublishContext} context Context.
 * @param {ScheduleRowWithUser[]} rows Schedules.
 * @returns {Promise<Map<ScheduleRowWithUser, Outcome>>} Outcome of each.
 */
const attemptAllowed = async ({ db, adminSecret, gitProvider }, rows) => {
  /**
   * Have every entry tried again.
   * @param {ScheduleError} error Why.
   * @returns {Map<ScheduleRowWithUser, Outcome>} Outcome of each.
   */
  const retryAll = (error) => new Map(rows.map((row) => [row, { status: 'retry', error }]));

  const usePullRequests = await getPullRequestAccess(db, adminSecret, gitProvider).catch(
    () => null,
  );

  if (!usePullRequests) {
    return retryAll('not_connected');
  }

  // Those not reached, or whose attempt throws, keep this outcome
  const outcomes = retryAll('provider_error');

  try {
    await usePullRequests(async (pullRequests) => {
      // One at a time, which keeps to the provider’s limits on concurrent requests
      // eslint-disable-next-line no-restricted-syntax
      for (const row of rows) {
        try {
          // eslint-disable-next-line no-await-in-loop
          outcomes.set(row, await attemptPublish(pullRequests, row));
        } catch {
          // Tried again
        }
      }
    });
  } catch {
    // E.g. no token could be minted
  }

  return outcomes;
};

/**
 * Try to publish the entries claimed for a run, except those whose schedulers may no longer publish
 * them, or can’t be checked now.
 * @param {PublishContext} context Context.
 * @param {ScheduleRowWithUser[]} due Claimed schedules.
 * @returns {Promise<Map<ScheduleRowWithUser, Outcome>>} Outcome of each.
 */
const attemptAll = async (context, due) => {
  /** @type {Map<ScheduleRowWithUser, Outcome>} */
  const refused = new Map();
  /** @type {ScheduleRowWithUser[]} */
  const allowed = [];
  // Asked once per person in a run, which spares requests
  /** @type {Map<string | null, Outcome | null>} */
  const checked = new Map();

  // eslint-disable-next-line no-restricted-syntax
  for (const row of due) {
    let refusal = checked.get(row.user_id);

    if (refusal === undefined) {
      // eslint-disable-next-line no-await-in-loop
      refusal = await checkScheduler(context, row.user_id);
      checked.set(row.user_id, refusal);
    }

    if (refusal) {
      refused.set(row, refusal);
    } else {
      allowed.push(row);
    }
  }

  return allowed.length
    ? new Map([...refused, ...(await attemptAllowed(context, allowed))])
    : refused;
};

/**
 * Publish the entries that are due, a batch at a time, trying again while the provider refuses or
 * fails, up to an hour after their time.
 * @param {PublishContext} context Context.
 * @returns {Promise<number | null>} When the next attempt is due, if any.
 */
export const runScheduledPublishing = async (context) => {
  const { db, broadcast } = context;
  const now = Date.now();

  const pruned = await deleteOldScheduleRows(db, {
    publishedBefore: now - PUBLISHED_RETENTION,
    failedBefore: now - FAILED_RETENTION,
  });

  await Promise.all(pruned.map((key) => broadcast?.({ type: 'schedule', key, schedule: null })));

  const due = await claimDueRows(db, now);

  const outcomes = await attemptAll(context, due);

  // eslint-disable-next-line no-restricted-syntax
  for (const row of due) {
    // eslint-disable-next-line no-await-in-loop
    await saveOutcome(context, row, /** @type {Outcome} */ (outcomes.get(row)), Date.now());
  }

  return getNextScheduleAttemptAt(db);
};
