import { getDeployHook } from './credentials.js';
import { HttpError } from './http/errors.js';
import {
  countBuildRows,
  deleteBuildRows,
  deleteDueBuildRows,
  getEarliestDueBuildAt,
  getNextBuildAt,
  hasUntriedDueBuild,
  listBuildKeys,
  markDueBuildsFailed,
  putBuildRows,
} from './store/builds.js';
import { deleteJobRow, getJobRow, putJobRow } from './store/jobs.js';
import { isEntryKey } from './text.js';
import { getRetryDelay, parseDateTime } from './time.js';

/**
 * Scheduled rebuilds: a site builder such as Hugo or Jekyll leaves out an entry dated in the
 * future, so the site has to be rebuilt once that date comes for the entry to appear. The CMS
 * tells the service the future dates of its entries, and the service calls the site’s deploy hook,
 * kept with the shared credentials, when each one comes. Rebuilds due at the same time share one
 * call.
 * @import { Database } from '../types.js';
 */

/**
 * Most rebuilds scheduled at once, and most changed in one request.
 */
export const MAX_BUILDS = 5000;
export const MAX_BUILDS_PER_REQUEST = 500;

/**
 * Furthest ahead a rebuild can be scheduled. An entry dated further ahead is rebuilt for when it
 * comes within reach, as the CMS sends its date again.
 */
export const MAX_BUILD_LEAD_TIME = 2 * 366 * 24 * 60 * 60 * 1000;

/**
 * How long ago a rebuild time can be, by the service’s clock, and still be taken, as now.
 */
const MAX_PAST_TIME = 24 * 60 * 60 * 1000;

/**
 * How long the deploy hook is tried after a rebuild was due, while it keeps failing.
 */
export const BUILD_RETRY_WINDOW = 60 * 60 * 1000;

/**
 * How long to wait for the deploy hook to answer.
 */
export const DEPLOY_HOOK_TIMEOUT = 30 * 1000;

/**
 * Name of the background job that retries the deploy hook.
 */
const RETRY_JOB = 'build_retry';

/**
 * A change to the rebuild of an entry, as the API takes it.
 * @typedef {object} BuildChange
 * @property {string} key Entry key.
 * @property {number | null} buildAt When to rebuild the site, or `null` to cancel it.
 */

/**
 * Get an invalid request error.
 * @param {string} message Message.
 * @returns {HttpError} Error.
 */
const invalid = (message) => new HttpError(400, 'invalid_build', message);

/**
 * Check a request changing the rebuilds of some entries.
 * @param {Record<string, any>} body Request body, with a `builds` list of `{ key, build_at }`,
 * where `build_at` is a date and time in ISO 8601 with a timezone, or `null`.
 * @param {number} now Current time.
 * @returns {BuildChange[]} Changes.
 * @throws {HttpError} If it’s invalid.
 */
export const validateBuildChanges = (body, now) => {
  const { builds } = body;

  if (!Array.isArray(builds) || builds.length > MAX_BUILDS_PER_REQUEST) {
    throw invalid(`A list of up to ${MAX_BUILDS_PER_REQUEST} rebuilds is required.`);
  }

  return builds.map((build) => {
    if (!build || typeof build !== 'object' || !isEntryKey(build.key)) {
      throw invalid('Each rebuild needs an entry key.');
    }

    if (build.build_at === null) {
      return { key: build.key, buildAt: null };
    }

    const buildAt = parseDateTime(build.build_at);

    if (
      Number.isNaN(buildAt) ||
      buildAt < now - MAX_PAST_TIME ||
      buildAt > now + MAX_BUILD_LEAD_TIME
    ) {
      throw invalid('Each rebuild needs a time in ISO 8601 with a timezone, not long past.');
    }

    // A time that has just passed, e.g. by a browser clock running slow, is rebuilt for right away
    return { key: build.key, buildAt: Math.max(buildAt, now) };
  });
};

/**
 * Apply changes to the rebuilds: schedule or move those with a time, cancel those without.
 * @param {Database} db Database.
 * @param {BuildChange[]} changes Changes, from {@link validateBuildChanges}.
 * @returns {Promise<number | null>} When the next rebuild is due, if any.
 * @throws {HttpError} If there would be too many rebuilds.
 */
export const applyBuildChanges = async (db, changes) => {
  const now = Date.now();
  // The last change of an entry wins
  const byKey = new Map(changes.map((change) => [change.key, change.buildAt]));
  const scheduled = [...byKey].filter(([, buildAt]) => buildAt !== null);

  await deleteBuildRows(
    db,
    [...byKey].filter(([, buildAt]) => buildAt === null).map(([key]) => key),
  );

  // Only the entries that have none yet add to the count
  const existing = new Set(
    await listBuildKeys(
      db,
      scheduled.map(([key]) => key),
    ),
  );
  const added = scheduled.filter(([key]) => !existing.has(key)).length;

  if ((await countBuildRows(db)) + added > MAX_BUILDS) {
    throw new HttpError(
      409,
      'too_many_builds',
      `No more than ${MAX_BUILDS} rebuilds can be scheduled at once.`,
    );
  }

  await putBuildRows(
    db,
    scheduled.map(([key, buildAt]) => ({
      entry_key: key,
      build_at: /** @type {number} */ (buildAt),
      updated_at: now,
    })),
  );

  return getNextBuildAt(db);
};

/**
 * Call a deploy hook as the CMS does: a `POST` request, with the `Authorization` header if one is
 * set.
 * @param {{ url: string, auth_header: string }} hook Deploy hook.
 * @returns {Promise<boolean>} Whether it succeeded.
 */
const callDeployHook = async ({ url, auth_header: authHeader }) => {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: authHeader ? { Authorization: authHeader } : {},
      redirect: 'manual',
      // A hook that doesn’t answer would hold up the other jobs, which run after this
      signal: AbortSignal.timeout(DEPLOY_HOOK_TIMEOUT),
    });

    await response.body?.cancel();

    return response.ok;
  } catch {
    return false;
  }
};

/**
 * Get when the jobs are next needed: the next rebuild not tried yet, or a retry, whichever comes
 * first.
 * @param {Database} db Database.
 * @param {number} retryAt When the deploy hook is tried again.
 * @returns {Promise<number>} Time.
 */
const getNextTime = async (db, retryAt) => {
  const next = await getNextBuildAt(db);

  return next === null ? retryAt : Math.min(next, retryAt);
};

/**
 * Rebuild the site if any rebuild is due, with one call of the deploy hook for all of them. While
 * the hook fails, or the data key it’s kept under is locked, it’s tried again with a backoff, each
 * rebuild for up to an hour after its time. Without a deploy hook, there’s nothing to call, and
 * they’re dropped.
 * @param {object} context Context.
 * @param {Database} context.db Database.
 * @param {string | undefined} context.adminSecret `ADMIN_SECRET`.
 * @returns {Promise<number | null>} When the next rebuild, or retry, is due, if any.
 */
export const runScheduledBuilds = async ({ db, adminSecret }) => {
  const now = Date.now();
  const earliest = await getEarliestDueBuildAt(db, now);

  if (earliest === null) {
    // A retry left for rebuilds canceled meanwhile would otherwise wake the jobs over and over
    await deleteJobRow(db, RETRY_JOB);
  } else {
    const retry = await getJobRow(db, RETRY_JOB);

    // A rebuild that has come due since the last attempt doesn’t wait for the retry
    if (retry && retry.due_at > now && !(await hasUntriedDueBuild(db, now))) {
      return getNextTime(db, retry.due_at);
    }

    const hook = await getDeployHook(db, adminSecret);

    // A hook that can’t be read yet is tried again like a failure
    if (hook !== undefined && (!hook || (await callDeployHook(hook)))) {
      if (!hook) {
        // eslint-disable-next-line no-console
        console.warn('A scheduled rebuild was dropped, as no deploy hook is set.');
      }

      await deleteDueBuildRows(db, now);
      await deleteJobRow(db, RETRY_JOB);
    } else {
      // Those that have been tried for long enough are given up on, the others tried again
      await deleteDueBuildRows(db, now - BUILD_RETRY_WINDOW);

      if ((await getEarliestDueBuildAt(db, now)) === null) {
        await deleteJobRow(db, RETRY_JOB);

        return getNextBuildAt(db);
      }

      const attempts = (retry?.attempts ?? 0) + 1;
      const dueAt = now + getRetryDelay(attempts);

      await markDueBuildsFailed(db, now);
      await putJobRow(db, { name: RETRY_JOB, due_at: dueAt, attempts });

      return getNextTime(db, dueAt);
    }
  }

  return getNextBuildAt(db);
};
