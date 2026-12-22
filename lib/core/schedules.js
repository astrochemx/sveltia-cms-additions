import { validateKey } from './comments.js';
import { getDataKeyState } from './crypto/data-key.js';
import { HttpError } from './http/errors.js';
import { getUserToken } from './provider-accounts.js';
import { findProviderAccountRow, markAccessRejected } from './store/provider-accounts.js';
import {
  countPendingScheduleRows,
  getScheduleRow,
  putScheduleRow,
  updateScheduleRow,
} from './store/schedules.js';
import { parseDateTime } from './time.js';

/**
 * Scheduled publishing: an editor schedules an entry waiting in a pull request, which the CMS has
 * checked the way it checks one before publishing it, and the service merges the pull request at
 * the time, pinned to the commit its branch pointed at then. Anything pushed to the branch since
 * makes the merge fail rather than publish what nobody checked, so the service never reads content.
 * The merging itself is in `scheduled-publishing.js`.
 * @import { Database, DataKeys } from '../types.js';
 * @import { GitProvider, PullRequestInfo } from './git-provider.js';
 * @import { ScheduleAction, ScheduleRow, ScheduleRowWithUser, ScheduleStatus } from
 * './store/schedules.js';
 */

/**
 * A scheduled publish as the API returns it.
 * @typedef {object} PublicSchedule
 * @property {string} key Entry key.
 * @property {number} pull_request Number of the pull request.
 * @property {string} branch Its branch.
 * @property {string} head_sha Commit its branch must still point at.
 * @property {string} base_branch Branch it goes to.
 * @property {ScheduleAction} action What merging it does: publish an entry, or delete it.
 * @property {'merge' | 'squash'} merge_method How it’s merged.
 * @property {string} publish_at When to publish it, as ISO 8601.
 * @property {ScheduleStatus} status Status.
 * @property {string | null} error Why it failed or is held, as an error code.
 * @property {string | null} merge_sha Commit the merge made, once published.
 * @property {{ id: string, name: string } | null} user Who scheduled it, or `null` once deleted.
 * @property {string} updated_at When it last changed, as ISO 8601.
 */

/**
 * Error codes of a publish that failed or is held.
 * @typedef {'pull_request_not_found' | 'pull_request_closed' | 'pull_request_from_fork' |
 * 'base_changed' | 'head_moved' | 'not_mergeable' | 'not_allowed' | 'provider_error' |
 * 'not_connected' | 'scheduler_lost_access' | 'missed'} ScheduleError
 */

/**
 * Furthest ahead an entry can be scheduled.
 */
const MAX_LEAD_TIME = 366 * 24 * 60 * 60 * 1000;

/**
 * Most publishes pending at once.
 */
const MAX_PENDING = 500;

/**
 * Start of the branches of the pull requests the CMS opens for its workflow, which are the only
 * ones that can be scheduled, as the service deletes the branch once the pull request is merged.
 */
const WORKFLOW_BRANCH_PREFIX = 'cms/';

/**
 * Longest branch name and commit title.
 */
const MAX_BRANCH_LENGTH = 255;
const MAX_TITLE_LENGTH = 500;

/**
 * A commit’s full ID, as SHA-1 or SHA-256.
 */
const COMMIT_REGEX = /^[\da-f]{40}(?:[\da-f]{24})?$/i;

/**
 * Convert a stored schedule for the API.
 * @param {ScheduleRowWithUser} row Schedule.
 * @returns {PublicSchedule} Schedule.
 */
export const toPublicSchedule = (row) => ({
  key: row.entry_key,
  pull_request: row.pull_request,
  branch: row.branch,
  head_sha: row.head_sha,
  base_branch: row.base_branch,
  action: row.action,
  merge_method: row.merge_method,
  publish_at: new Date(row.publish_at).toISOString(),
  status: row.status,
  error: row.error,
  merge_sha: row.merge_sha,
  user: row.user_id ? { id: row.user_id, name: row.name ?? '' } : null,
  updated_at: new Date(row.updated_at).toISOString(),
});

/**
 * Get an invalid request error.
 * @param {string} message Message.
 * @returns {HttpError} Error.
 */
const invalid = (message) => new HttpError(400, 'invalid_schedule', message);

/**
 * Check a string field of a request.
 * @param {unknown} value Value.
 * @param {string} label What it is, for the message.
 * @param {number} maxLength Longest value.
 * @param {RegExp} [pattern] Pattern it must match.
 * @returns {string} Value.
 * @throws {HttpError} If it’s invalid.
 */
const validateString = (value, label, maxLength, pattern) => {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > maxLength ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(value) ||
    (pattern && !pattern.test(value))
  ) {
    throw invalid(`${label} is invalid.`);
  }

  return value;
};

/**
 * A schedule as an editor asks for it.
 * @typedef {object} ScheduleRequest
 * @property {string} key Entry key.
 * @property {number} pullRequest Number of the pull request.
 * @property {string} branch Its branch.
 * @property {string} headSha Commit its branch points at, which the CMS has checked.
 * @property {string} baseBranch Branch it goes to.
 * @property {ScheduleAction} action What merging it does.
 * @property {'merge' | 'squash'} mergeMethod How to merge it.
 * @property {string} title Title of the merge commit.
 * @property {number} publishAt When to publish it.
 * @property {string | null} replaces Commit the schedule to replace is pinned to, when the request
 * only moves a schedule to the entry’s new commit, which mustn’t bring back one canceled meanwhile.
 */

/**
 * Check a request to schedule an entry.
 * @param {Record<string, any>} body Request body.
 * @param {number} now Current time.
 * @returns {ScheduleRequest} Schedule.
 * @throws {HttpError} If it’s invalid.
 */
export const validateScheduleRequest = (body, now) => {
  const key = validateKey(body.key);
  const { pull_request: pullRequest, merge_method: mergeMethod, publish_at: publishAtValue } = body;

  if (!Number.isSafeInteger(pullRequest) || pullRequest < 1) {
    throw invalid('The pull request number is invalid.');
  }

  // Publishing, unless said otherwise, as before deletions could be scheduled
  const { action = 'publish' } = body;

  if (action !== 'publish' && action !== 'delete') {
    throw invalid('The action must be `publish` or `delete`.');
  }

  if (mergeMethod !== 'merge' && mergeMethod !== 'squash') {
    throw invalid('The merge method must be `merge` or `squash`.');
  }

  const publishAt = parseDateTime(publishAtValue);

  if (Number.isNaN(publishAt)) {
    throw invalid('The publish time must be a date and time in ISO 8601, with a time zone.');
  }

  // A minute’s grace for a time picked for “now” on a clock running a little slow
  if (publishAt < now - 60 * 1000) {
    throw new HttpError(400, 'publish_at_past', 'The publish time has passed.');
  }

  if (publishAt > now + MAX_LEAD_TIME) {
    throw new HttpError(400, 'publish_at_too_far', 'The publish time is more than a year away.');
  }

  return {
    key,
    pullRequest,
    branch: validateString(
      body.branch,
      'The branch',
      MAX_BRANCH_LENGTH,
      new RegExp(`^${WORKFLOW_BRANCH_PREFIX}.`),
    ),
    headSha: validateString(body.head_sha, 'The commit', 64, COMMIT_REGEX),
    baseBranch: validateString(body.base_branch, 'The base branch', MAX_BRANCH_LENGTH),
    action,
    mergeMethod,
    title: validateString(body.title, 'The title', MAX_TITLE_LENGTH),
    publishAt,
    replaces:
      body.replaces === undefined
        ? null
        : validateString(body.replaces, 'The replaced commit', 64, COMMIT_REGEX).toLowerCase(),
  };
};

/**
 * Check that a pull request is still as a schedule expects it: open, from a branch of the
 * repository, going to the same branch, and pointing at the same commit.
 * @param {PullRequestInfo | null} pullRequest Pull request as the provider has it.
 * @param {Pick<ScheduleRow, 'branch' | 'base_branch' | 'head_sha'>} expected What the schedule
 * expects.
 * @returns {ScheduleError | null} What’s wrong, if anything.
 */
export const checkPullRequest = (pullRequest, expected) => {
  if (!pullRequest) {
    return 'pull_request_not_found';
  }

  if (pullRequest.state !== 'open') {
    return 'pull_request_closed';
  }

  if (!pullRequest.fromRepository || pullRequest.headBranch !== expected.branch) {
    return 'pull_request_from_fork';
  }

  if (pullRequest.baseBranch !== expected.base_branch) {
    return 'base_changed';
  }

  if (pullRequest.headSha.toLowerCase() !== expected.head_sha.toLowerCase()) {
    return 'head_moved';
  }

  return null;
};

/**
 * HTTP status and message of each error a schedule request can be refused with.
 * @type {Partial<Record<ScheduleError, [number, string]>>}
 */
const REQUEST_ERRORS = {
  pull_request_not_found: [404, 'There is no such pull request.'],
  pull_request_closed: [409, 'The pull request isn’t open.'],
  pull_request_from_fork: [409, 'The pull request doesn’t come from the entry’s branch.'],
  base_changed: [409, 'The pull request goes to another branch.'],
  head_moved: [409, 'The pull request has changed. Reload the entry and check it again.'],
};

/**
 * Get the connection’s access to pull requests.
 * @param {Database} db Database.
 * @param {string | undefined} adminSecret `ADMIN_SECRET`.
 * @param {GitProvider} provider The site’s Git provider.
 * @returns {Promise<NonNullable<import('./git-provider.js').ProviderConnection['usePullRequests']>
 * | null>} Access, or `null` if the connection isn’t set up or can’t merge pull requests.
 */
export const getPullRequestAccess = async (db, adminSecret, provider) => {
  const state = await getDataKeyState(db, adminSecret);
  const connection = state.status === 'ok' ? await provider.connect(db, state.keys) : null;

  return connection?.usePullRequests?.bind(connection) ?? null;
};

/**
 * Ask the provider what a user can do in the repository with their own token.
 * @param {object} args Arguments.
 * @param {Database} args.db Database.
 * @param {DataKeys} args.keys Keys derived from the data key.
 * @param {GitProvider} args.provider The site’s Git provider.
 * @param {import('./git-provider.js').ProviderConnection} args.connection Connection.
 * @param {string} args.userId User ID.
 * @param {() => Promise<{ token: string, expires_at: string } | null>} args.refreshUserToken
 * Function that refreshes their token one call at a time.
 * @returns {Promise<import('./git-provider.js').RepositoryAccess | null>} Access, `none` if the
 * provider has refused their token or to refresh it, or `null` if it can’t be told, e.g. they have
 * no token or the provider is down.
 */
const getOwnAccess = async ({ db, keys, provider, connection, userId, refreshUserToken }) => {
  if (!connection.getOwnRepositoryAccess) {
    return null;
  }

  try {
    const userToken = await getUserToken(db, keys, provider.id, userId, refreshUserToken);

    if (userToken) {
      const account = await findProviderAccountRow(db, provider.id, { userId });
      const access = await connection.getOwnRepositoryAccess(userToken.token);

      if (access === 'rejected') {
        await markAccessRejected(
          db,
          provider.id,
          userId,
          account?.refresh_token_ciphertext ?? null,
        );

        return 'none';
      }

      if (access !== null) {
        return access;
      }
    }

    // It couldn’t be asked. A refusal on record, e.g. of a refresh another request tried, still
    // counts
    return (await findProviderAccountRow(db, provider.id, { userId }))?.access_rejected_at
      ? 'none'
      : null;
  } catch {
    return null;
  }
};

/**
 * Check that someone who signs in with the provider can push to the repository. The CMS hands them
 * their own token, so the provider decides what they can do, while a scheduled publish is merged
 * with the service’s credential. Someone who has never signed in with the provider, e.g. with a
 * password only, gets that credential’s access anyway, so their role here decides. That someone has
 * signed in once is what counts, not whether their own token can still be used, as it may well have
 * expired by the time of the publish.
 *
 * Where the service’s credential can’t tell, as on an organization’s repository on Gitea, the
 * user’s own token is asked with instead. That’s required to schedule; at the time of the publish,
 * if it can’t be asked with, e.g. as they have none or the provider is down, what was found when it
 * was scheduled stands. A token the provider refuses, or refuses to refresh, gives no access, and
 * that is remembered until they sign in with the provider again, or it can be refreshed.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {string} userId User ID.
 * @param {() => Promise<DataKeys | null>} getKeys Function that gets the keys derived from the data
 * key, only called if the provider has to be asked, or `null` while it’s locked.
 * @param {object} [options] Options.
 * @param {() => Promise<{ token: string, expires_at: string } | null>} [options.refreshUserToken]
 * Function that refreshes their own token one call at a time. Without it, only a stored token that
 * can still be used is.
 * @param {boolean} [options.scheduled] Whether the entry has been scheduled already, after passing
 * this check.
 * @returns {Promise<'allowed' | 'denied' | 'unknown'>} Whether they may publish, or `unknown` if the
 * provider couldn’t tell.
 */
export const checkProviderAccess = async (
  db,
  provider,
  userId,
  getKeys,
  { refreshUserToken = async () => null, scheduled = false } = {},
) => {
  const account = await findProviderAccountRow(db, provider.id, { userId });

  if (!account || account.first_signed_in_at === null) {
    return 'allowed';
  }

  const keys = await getKeys();
  const connection = keys ? await provider.connect(db, keys) : null;
  let access = connection
    ? await connection.getRepositoryAccess({ id: account.external_id, login: account.login })
    : null;

  if (access === 'undetermined') {
    access = await getOwnAccess({
      db,
      keys: /** @type {DataKeys} */ (keys),
      provider,
      connection: /** @type {import('./git-provider.js').ProviderConnection} */ (connection),
      userId,
      refreshUserToken,
    });

    if (access === null && scheduled && connection?.getOwnRepositoryAccess) {
      return 'allowed';
    }
  }

  if (access === null) {
    return 'unknown';
  }

  return access === 'write' ? 'allowed' : 'denied';
};

/**
 * Make sure a schedule isn’t being published, which nothing may change meanwhile.
 * @param {Pick<ScheduleRow, 'status'> | undefined} row Schedule.
 * @throws {HttpError} If it is.
 */
export const assertNotPublishing = (row) => {
  if (row?.status === 'publishing') {
    throw new HttpError(409, 'schedule_publishing', 'The entry is being published right now.');
  }
};

/**
 * Get the error for a schedule to be replaced that has been canceled or changed meanwhile.
 * @returns {HttpError} Error.
 */
const getScheduleChangedError = () =>
  new HttpError(409, 'schedule_changed', 'The schedule has been canceled or changed meanwhile.');

/**
 * Schedule an entry to be published, or reschedule it, once the provider confirms its pull request
 * is still as the CMS checked it.
 * @param {Database} db Database.
 * @param {object} args Arguments.
 * @param {string | undefined} args.adminSecret `ADMIN_SECRET`.
 * @param {GitProvider} args.provider The site’s Git provider.
 * @param {ScheduleRequest} args.request Schedule.
 * @param {string} args.userId Who schedules it.
 * @returns {Promise<PublicSchedule>} Schedule.
 * @throws {HttpError} If it can’t be scheduled.
 */
export const scheduleEntry = async (db, { adminSecret, provider, request, userId }) => {
  const existing = await getScheduleRow(db, request.key);

  assertNotPublishing(existing);

  const { replaces } = request;

  if (replaces && (existing?.status !== 'pending' || existing.head_sha !== replaces)) {
    throw getScheduleChangedError();
  }

  if (existing?.status !== 'pending' && (await countPendingScheduleRows(db)) >= MAX_PENDING) {
    throw new HttpError(
      409,
      'too_many_schedules',
      `No more than ${MAX_PENDING} entries can be scheduled at once.`,
    );
  }

  const usePullRequests = await getPullRequestAccess(db, adminSecret, provider);

  if (!usePullRequests) {
    throw new HttpError(
      409,
      'scheduling_unavailable',
      `Publishing can’t be scheduled until the connection to ${provider.label} is set up.`,
    );
  }

  const { pullRequest, unsupported } = await usePullRequests(async (pullRequests) => ({
    // An instance that would merge whatever its branch points at by then can’t be trusted with it
    unsupported: (await pullRequests.checkPinnedMerge?.()) ?? null,
    pullRequest: await pullRequests.get(request.pullRequest),
  }));

  if (unsupported) {
    throw new HttpError(409, 'scheduling_unsupported', unsupported);
  }

  const error = checkPullRequest(pullRequest, {
    branch: request.branch,
    base_branch: request.baseBranch,
    head_sha: request.headSha,
  });

  if (error) {
    const [status, message] = /** @type {[number, string]} */ (REQUEST_ERRORS[error]);

    throw new HttpError(status, `schedule_${error}`, message);
  }

  const now = Date.now();

  /** @type {ScheduleRow} */
  const row = {
    entry_key: request.key,
    pull_request: request.pullRequest,
    branch: request.branch,
    head_sha: request.headSha.toLowerCase(),
    base_branch: request.baseBranch,
    action: request.action,
    merge_method: request.mergeMethod,
    title: request.title,
    publish_at: request.publishAt,
    user_id: userId,
    status: 'pending',
    error: null,
    merge_sha: null,
    attempts: 0,
    next_attempt_at: request.publishAt,
    // Not one an earlier schedule of the entry had, so a renewal of that one can’t replace this
    version: now,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };

  // Only the schedule read above is replaced, not one canceled or changed while the provider was
  // asked
  if (replaces) {
    if (!(await updateScheduleRow(db, /** @type {ScheduleRow} */ (existing), row))) {
      throw getScheduleChangedError();
    }
  } else if (!(await putScheduleRow(db, row))) {
    // A run of the jobs started publishing it while the provider was asked
    assertNotPublishing({ status: 'publishing' });
  }

  return toPublicSchedule(
    /** @type {ScheduleRowWithUser} */ (await getScheduleRow(db, request.key)),
  );
};

/**
 * Get the error for an entry that isn’t scheduled.
 * @returns {HttpError} Error.
 */
export const getScheduleNotFoundError = () =>
  new HttpError(404, 'schedule_not_found', 'The entry isn’t scheduled.');
