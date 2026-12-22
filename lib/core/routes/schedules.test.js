import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { github as githubProvider } from '../../git/github/index.js';
import { installFakeGitHub } from '../../test/fake-github.js';
import {
  ADMIN_SECRET,
  configureGitHubApp,
  createPrehash,
  db,
  getSentEmails,
  listen,
  requestJson,
  resetState,
  runJobs,
  signIn,
} from '../../test/helpers.js';
import {
  FAILED_RETENTION,
  PUBLISHED_RETENTION,
  RETRY_WINDOW,
  runScheduledPublishing,
} from '../scheduled-publishing.js';
import { replaceProviderAccount, updateRefreshToken } from '../store/provider-accounts.js';
import { getScheduleRow } from '../store/schedules.js';
import { insertRuleMember } from '../store/users.js';

const ORIGIN = 'https://cms.example';
const KEY = 'posts/hello';
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

/** @type {Awaited<ReturnType<typeof installFakeGitHub>>} */
let github;
/** @type {string} */
let adminToken;

/**
 * Send a request as a user.
 * @param {string} token Session token.
 * @param {string} method Method.
 * @param {string} path Path.
 * @param {Record<string, any>} [body] Body.
 * @returns {Promise<Response>} Response.
 */
const send = (token, method, path, body) =>
  requestJson(method, path, { body, token, origin: ORIGIN });

/**
 * Create a user who has changed their temporary password, and sign them in.
 * @param {string} username Username.
 * @param {string} role Role.
 * @returns {Promise<{ id: string, token: string }>} User ID and session token.
 */
const createSignedInUser = async (username, role) => {
  const temporary = createPrehash();

  const created = await send(adminToken, 'POST', '/v1/users', {
    username,
    name: username.toUpperCase(),
    role,
    prehash: temporary,
    email: `${username}@example.com`,
  });
  const createdBody = await created.json();

  if (!created.ok) {
    throw new Error(JSON.stringify(createdBody));
  }

  const { user } = createdBody;

  const changed = await requestJson('POST', '/v1/auth/password', {
    body: { current_prehash: temporary, new_prehash: createPrehash() },
    token: await signIn(username, temporary),
  });

  return { id: user.id, token: (await changed.json()).session_token };
};

/**
 * Create an editor as if a sign-up rule for the organization had let them in, and sign them in.
 * @returns {Promise<{ id: string, token: string }>} User ID and session token.
 */
const createRuleMember = async () => {
  const response = await send(adminToken, 'PATCH', '/v1/settings', {
    sign_up_rules: [{ type: 'github_org', org: 'sveltia', role: 'editor' }],
  });

  const {
    sign_up_rules: [rule],
  } = await response.json();

  const editor = await createSignedInUser('octocat', 'editor');

  await replaceProviderAccount(db, {
    userId: editor.id,
    provider: 'github',
    externalId: '501',
    login: 'octocat',
  });
  await insertRuleMember(db, editor.id, rule.id);

  return editor;
};

/**
 * Make the last check of a member’s membership an old one.
 * @param {string} userId User ID.
 * @returns {Promise<void>}
 */
const expireMembershipCheck = async (userId) => {
  await db.run('UPDATE rule_member SET checked_at = ? WHERE user_id = ?', [
    Date.now() - 61 * 60 * 1000,
    userId,
  ]);
};

/**
 * Get a schedule request body.
 * @param {Record<string, any>} [overrides] Values to change.
 * @returns {Record<string, any>} Body.
 */
const getBody = (overrides = {}) => ({
  key: KEY,
  pull_request: 7,
  branch: 'cms/posts/hello',
  head_sha: SHA,
  base_branch: 'main',
  merge_method: 'squash',
  title: 'Create Post “hello”',
  publish_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  ...overrides,
});

/**
 * Run the scheduled publishing as the jobs would.
 * @param {(row: any) => Promise<void>} [notify] Function that notifies of a failure.
 * @param {(message: any) => void} [broadcast] Function that sends a message to every tab.
 * @returns {Promise<number | null>} When the next attempt is due.
 */
const runPublishing = (notify, broadcast) =>
  runScheduledPublishing({
    db,
    adminSecret: ADMIN_SECRET,
    gitProvider: githubProvider,
    notify,
    broadcast,
  });

beforeEach(async () => {
  await resetState();
  github = await installFakeGitHub();

  const prehash = createPrehash();

  await requestJson('POST', '/v1/setup/admin', {
    body: { username: 'admin', prehash, allow_origin: true },
    token: ADMIN_SECRET,
    origin: ORIGIN,
  });
  adminToken = await signIn('admin', prehash);
  await configureGitHubApp(github);

  github.state.pullRequests.set(7, {
    state: 'open',
    merged: false,
    headSha: SHA,
    headRef: 'cms/posts/hello',
    baseRef: 'main',
  });
});

afterEach(() => {
  github.restore();
  vi.useRealTimers();
});

describe('scheduling', () => {
  test('is listed in the features', async () => {
    const { features } = await (await requestJson('GET', '/version')).json();

    expect(features).toContain('schedules');
  });

  test('saves a schedule once GitHub confirms the pull request, and announces it', async () => {
    const editor = await createSignedInUser('eddie', 'editor');
    const messages = await listen(adminToken, ORIGIN);
    const response = await send(editor.token, 'PUT', '/v1/schedules', getBody());

    expect(response.status).toBe(200);

    const { schedule } = await response.json();

    expect(schedule).toMatchObject({
      key: KEY,
      pull_request: 7,
      head_sha: SHA,
      action: 'publish',
      merge_method: 'squash',
      status: 'pending',
      error: null,
      user: { id: editor.id, name: 'EDDIE' },
    });
    expect(messages).toContainEqual({ type: 'schedule', key: KEY, schedule });

    const listed = await (await send(adminToken, 'GET', '/v1/schedules')).json();

    expect(listed.schedules).toEqual([schedule]);
  });

  test('can be seen by viewers but not changed by them', async () => {
    const viewer = await createSignedInUser('vic', 'viewer');

    expect((await send(viewer.token, 'GET', '/v1/schedules')).status).toBe(200);
    expect((await send(viewer.token, 'PUT', '/v1/schedules', getBody())).status).toBe(403);
    expect((await send(viewer.token, 'DELETE', `/v1/schedules?key=${KEY}`)).status).toBe(403);
  });

  test('needs a session', async () => {
    expect((await requestJson('GET', '/v1/schedules')).status).toBe(401);
  });

  test.each([
    [{ pull_request: 0 }, 'invalid_schedule'],
    [{ merge_method: 'rebase' }, 'invalid_schedule'],
    [{ action: 'unpublish' }, 'invalid_schedule'],
    [{ head_sha: 'main' }, 'invalid_schedule'],
    [{ replaces: 'main' }, 'invalid_schedule'],
    [{ branch: '' }, 'invalid_schedule'],
    [{ branch: 'develop' }, 'invalid_schedule'],
    [{ publish_at: '2026-12-20T09:00:00' }, 'invalid_schedule'],
    [{ title: 'a\nb' }, 'invalid_schedule'],
    [{ publish_at: 'tomorrow' }, 'invalid_schedule'],
    [{ publish_at: '2020-01-01T00:00:00Z' }, 'publish_at_past'],
    [{ publish_at: '2099-01-01T00:00:00Z' }, 'publish_at_too_far'],
    [{ key: '' }, 'invalid_key'],
  ])('refuses an invalid request: %o', async (overrides, code) => {
    const response = await send(adminToken, 'PUT', '/v1/schedules', getBody(overrides));

    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(code);
  });

  test.each([
    ['a pull request that doesn’t exist', { pull_request: 8 }, 404, 'pull_request_not_found'],
    ['a pull request whose branch has moved on', { head_sha: OTHER_SHA }, 409, 'head_moved'],
    ['a pull request going elsewhere', { base_branch: 'develop' }, 409, 'base_changed'],
    ['another branch', { branch: 'cms/posts/other' }, 409, 'pull_request_from_fork'],
  ])('refuses %s', async (_label, overrides, status, code) => {
    const response = await send(adminToken, 'PUT', '/v1/schedules', getBody(overrides));

    expect(response.status).toBe(status);
    expect((await response.json()).error.code).toBe(`schedule_${code}`);
    expect(await getScheduleRow(db, KEY)).toBeUndefined();
  });

  test('refuses a closed pull request', async () => {
    Object.assign(github.state.pullRequests.get(7), { state: 'closed' });

    const response = await send(adminToken, 'PUT', '/v1/schedules', getBody());

    expect((await response.json()).error.code).toBe('schedule_pull_request_closed');
  });

  test('replaces the schedule when rescheduled, keeping when it was first made', async () => {
    await send(adminToken, 'PUT', '/v1/schedules', getBody());

    const first = await getScheduleRow(db, KEY);

    github.state.pullRequests.get(7).headSha = OTHER_SHA;

    const later = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

    await send(
      adminToken,
      'PUT',
      '/v1/schedules',
      getBody({ head_sha: OTHER_SHA, publish_at: later }),
    );

    const second = await getScheduleRow(db, KEY);

    expect(second).toMatchObject({
      head_sha: OTHER_SHA,
      publish_at: Date.parse(later),
      created_at: first?.created_at,
      version: (first?.version ?? 0) + 1,
    });
  });

  test('is moved to a new commit only while it’s still the one to replace', async () => {
    await send(adminToken, 'PUT', '/v1/schedules', getBody());
    github.state.pullRequests.get(7).headSha = OTHER_SHA;

    const renewal = getBody({ head_sha: OTHER_SHA, replaces: SHA });
    const { fetch } = globalThis;
    let canceled = false;

    // Canceled while GitHub is asked about the pull request
    globalThis.fetch = async (input, init) => {
      if (!canceled && String(input).includes('/pulls/7')) {
        canceled = true;
        await send(adminToken, 'DELETE', `/v1/schedules?key=${KEY}`);
      }

      return fetch(input, init);
    };

    const late = await send(adminToken, 'PUT', '/v1/schedules', renewal);

    globalThis.fetch = fetch;
    expect(canceled).toBe(true);
    expect(late.status).toBe(409);
    expect(await getScheduleRow(db, KEY)).toBeUndefined();

    // None left to replace
    const gone = await send(adminToken, 'PUT', '/v1/schedules', renewal);

    expect(gone.status).toBe(409);
    expect((await gone.json()).error.code).toBe('schedule_changed');

    // Pinned to another commit than expected
    await send(adminToken, 'PUT', '/v1/schedules', getBody({ head_sha: OTHER_SHA }));
    expect((await send(adminToken, 'PUT', '/v1/schedules', renewal)).status).toBe(409);

    const renewed = await send(
      adminToken,
      'PUT',
      '/v1/schedules',
      getBody({ head_sha: OTHER_SHA, replaces: OTHER_SHA }),
    );

    expect(renewed.status).toBe(200);
    expect(await getScheduleRow(db, KEY)).toMatchObject({ head_sha: OTHER_SHA });
  });

  test('isn’t replaced by the renewal of one canceled before it was made', async () => {
    const later = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { fetch } = globalThis;
    let replaced = false;

    await send(adminToken, 'PUT', '/v1/schedules', getBody());

    // Canceled and scheduled anew while GitHub is asked about the pull request
    globalThis.fetch = async (input, init) => {
      if (!replaced && String(input).includes('/pulls/7')) {
        replaced = true;
        await send(adminToken, 'DELETE', `/v1/schedules?key=${KEY}`);
        await send(adminToken, 'PUT', '/v1/schedules', getBody({ publish_at: later }));
      }

      return fetch(input, init);
    };

    const late = await send(adminToken, 'PUT', '/v1/schedules', getBody({ replaces: SHA }));

    globalThis.fetch = fetch;
    expect(replaced).toBe(true);
    expect(late.status).toBe(409);
    expect(await getScheduleRow(db, KEY)).toMatchObject({ publish_at: Date.parse(later) });
  });

  test('lets a member a sign-up rule let in schedule and cancel', async () => {
    const editor = await createRuleMember();

    await expireMembershipCheck(editor.id);
    expect((await send(editor.token, 'PUT', '/v1/schedules', getBody())).status).toBe(200);
    expect((await send(editor.token, 'DELETE', `/v1/schedules?key=${KEY}`)).status).toBe(200);
  });

  test('disables someone who has left the organization instead of scheduling', async () => {
    const editor = await createRuleMember();

    await expireMembershipCheck(editor.id);
    github.state.orgMembers.delete('octocat');

    expect((await send(editor.token, 'PUT', '/v1/schedules', getBody())).status).toBe(403);
    expect(await getScheduleRow(db, KEY)).toBeUndefined();
    // Their session has ended as well
    expect((await send(editor.token, 'GET', '/v1/schedules')).status).toBe(401);
  });

  test('doesn’t let someone who has left the organization cancel a schedule', async () => {
    const editor = await createRuleMember();

    await send(adminToken, 'PUT', '/v1/schedules', getBody());
    await expireMembershipCheck(editor.id);
    github.state.orgMembers.delete('octocat');

    expect((await send(editor.token, 'DELETE', `/v1/schedules?key=${KEY}`)).status).toBe(403);
    expect(await getScheduleRow(db, KEY)).toMatchObject({ status: 'pending' });
  });

  test('is recorded in the audit log when set and canceled', async () => {
    const editor = await createSignedInUser('editor', 'editor');
    const body = getBody();

    await send(adminToken, 'PUT', '/v1/schedules', body);
    await send(editor.token, 'DELETE', `/v1/schedules?key=${encodeURIComponent(KEY)}`);

    const events = await db.all(
      "SELECT action, actor_id, target, meta FROM audit_log WHERE action LIKE 'schedule.%' " +
        'ORDER BY id',
    );
    const meta = { key: KEY, pull_request: 7, head_sha: SHA, publish_at: body.publish_at };

    expect(events.map((event) => ({ ...event, meta: JSON.parse(event.meta) }))).toEqual([
      { action: 'schedule.set', actor_id: expect.any(String), target: KEY, meta },
      { action: 'schedule.cancel', actor_id: editor.id, target: KEY, meta },
    ]);
  });

  test('is canceled', async () => {
    await send(adminToken, 'PUT', '/v1/schedules', getBody());

    const messages = await listen(adminToken, ORIGIN);

    expect((await send(adminToken, 'DELETE', `/v1/schedules?key=${KEY}`)).status).toBe(200);
    expect(await getScheduleRow(db, KEY)).toBeUndefined();
    expect(messages).toContainEqual({ type: 'schedule', key: KEY, schedule: null });
    expect((await send(adminToken, 'DELETE', `/v1/schedules?key=${KEY}`)).status).toBe(404);
  });
});

describe('publishing', () => {
  /**
   * Schedule the entry as a user, then let its time come.
   * @param {string} token Session token.
   * @returns {Promise<void>}
   */
  const scheduleAndWait = async (token) => {
    await send(token, 'PUT', '/v1/schedules', getBody());
    vi.useFakeTimers({ now: Date.now() + 61 * 60 * 1000, toFake: ['Date'] });
  };

  test('waits until the time comes', async () => {
    await send(adminToken, 'PUT', '/v1/schedules', getBody());

    const next = await runPublishing();

    expect(next).toBe((await getScheduleRow(db, KEY))?.publish_at);
    expect(github.state.pullRequests.get(7).merged).toBe(false);
  });

  test('merges the pull request pinned to the commit, and deletes its branch', async () => {
    await scheduleAndWait(adminToken);

    expect(await runPublishing()).toBeNull();
    expect(github.state.pullRequests.get(7).merged).toBe(true);
    expect(github.state.deletedBranches).toEqual(['cms/posts/hello']);
    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'published',
      merge_sha: 'merge-squash-7',
      error: null,
    });
  });

  test('takes a pull request merged meanwhile as published', async () => {
    await scheduleAndWait(adminToken);
    Object.assign(github.state.pullRequests.get(7), { merged: true, mergeSha: 'by-hand' });

    await runPublishing();

    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'published',
      merge_sha: 'by-hand',
    });
    // A newer draft of the entry may be on a branch of the same name by now
    expect(github.state.deletedBranches).toEqual([]);
  });

  test('fails, and says so, when the branch has moved on', async () => {
    const editor = await createSignedInUser('eddie', 'editor');
    const notify = vi.fn(async () => {});

    await scheduleAndWait(editor.token);
    github.state.pullRequests.get(7).headSha = OTHER_SHA;

    // Tried once more, as the CMS may be moving the schedule to the new commit
    const retryAt = /** @type {number} */ (await runPublishing(notify));

    expect(retryAt).toBeGreaterThan(Date.now());
    expect(await getScheduleRow(db, KEY)).toMatchObject({ status: 'pending', error: 'head_moved' });
    expect(notify).not.toHaveBeenCalled();

    vi.setSystemTime(retryAt);
    expect(await runPublishing(notify)).toBeNull();
    expect(github.state.pullRequests.get(7).merged).toBe(false);
    expect(await getScheduleRow(db, KEY)).toMatchObject({ status: 'failed', error: 'head_moved' });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ entry_key: KEY }));
  });

  test('publishes an entry saved just before its time once its schedule has caught up', async () => {
    await scheduleAndWait(adminToken);
    github.state.pullRequests.get(7).headSha = OTHER_SHA;
    await runPublishing();

    const renewed = await send(
      adminToken,
      'PUT',
      '/v1/schedules',
      getBody({
        head_sha: OTHER_SHA,
        replaces: SHA,
        publish_at: new Date(Date.now()).toISOString(),
      }),
    );

    expect(renewed.status).toBe(200);
    await runPublishing();
    expect(github.state.pullRequests.get(7).merged).toBe(true);
    expect(await getScheduleRow(db, KEY)).toMatchObject({ status: 'published' });
  });

  test('emails the person who scheduled it when it fails, from the jobs', async () => {
    await send(adminToken, 'PATCH', '/v1/settings', {
      email_sender: { address: 'cms@example.com', name: 'Example CMS' },
      cms_page: `${ORIGIN}/admin/`,
    });

    const editor = await createSignedInUser('eddie', 'editor');

    await scheduleAndWait(editor.token);
    github.state.pullRequests.get(7).state = 'closed';
    await runJobs();

    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'failed',
      error: 'pull_request_closed',
    });

    const emails = await getSentEmails();

    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({
      to: 'eddie@example.com',
      subject: 'A scheduled entry couldn’t be published',
    });
    expect(emails[0].text).toContain('Its pull request was closed.');
    expect(emails[0].text).toContain(`${ORIGIN}/admin/`);
  });

  test('can’t be changed while it’s being published', async () => {
    await scheduleAndWait(adminToken);

    /** @type {Response[]} */
    const responses = [];

    github.state.whileMerging = async () => {
      responses.push(await send(adminToken, 'DELETE', `/v1/schedules?key=${KEY}`));
      responses.push(
        await send(
          adminToken,
          'PUT',
          '/v1/schedules',
          getBody({ publish_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() }),
        ),
      );
    };

    await runPublishing();

    expect(responses.map(({ status }) => status)).toEqual([409, 409]);
    expect((await responses[0].json()).error.code).toBe('schedule_publishing');
    expect(await getScheduleRow(db, KEY)).toMatchObject({ status: 'published' });
  });

  test('fails at once when GitHub won’t allow the merge', async () => {
    await scheduleAndWait(adminToken);
    github.state.mergeRefusal = 403;

    expect(await runPublishing()).toBeNull();
    expect(await getScheduleRow(db, KEY)).toMatchObject({ status: 'failed', error: 'not_allowed' });
  });

  test('tries once more when the branch moves on during the merge', async () => {
    await scheduleAndWait(adminToken);
    github.state.whileMerging = async () => {
      github.state.pullRequests.get(7).headSha = OTHER_SHA;
    };

    await runPublishing();

    expect(await getScheduleRow(db, KEY)).toMatchObject({ status: 'pending', error: 'head_moved' });
  });

  test('isn’t published long after its time', async () => {
    await send(adminToken, 'PUT', '/v1/schedules', getBody());
    vi.useFakeTimers({ now: Date.now() + 3 * 60 * 60 * 1000, toFake: ['Date'] });
    await runPublishing();

    expect(github.state.pullRequests.get(7).merged).toBe(false);
    expect(await getScheduleRow(db, KEY)).toMatchObject({ status: 'failed', error: 'missed' });
  });

  test('says a deletion wasn’t carried out, in the email', async () => {
    await send(adminToken, 'PATCH', '/v1/settings', {
      email_sender: { address: 'cms@example.com', name: 'Example CMS' },
    });

    const editor = await createSignedInUser('eddie', 'editor');

    await send(editor.token, 'PUT', '/v1/schedules', getBody({ action: 'delete' }));
    vi.useFakeTimers({ now: Date.now() + 61 * 60 * 1000, toFake: ['Date'] });
    github.state.pullRequests.get(7).state = 'closed';
    await runJobs();

    const [email] = await getSentEmails();

    expect(email).toMatchObject({ subject: 'A scheduled deletion couldn’t be carried out' });
    expect(email.text).toContain('but it hasn’t been carried out.');
  });

  test('keeps trying while GitHub refuses, then fails', async () => {
    await scheduleAndWait(adminToken);
    github.state.pullRequests.get(7).mergeable = false;

    const next = /** @type {number} */ (await runPublishing());

    expect(next).toBeGreaterThan(Date.now());
    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'pending',
      error: 'not_mergeable',
      attempts: 1,
    });

    // Merged on a later attempt
    github.state.pullRequests.get(7).mergeable = true;
    vi.setSystemTime(next);
    await runPublishing();

    expect(await getScheduleRow(db, KEY)).toMatchObject({ status: 'published', attempts: 2 });
  });

  test('gives up an hour after the time', async () => {
    await scheduleAndWait(adminToken);
    github.state.mergeFails = true;

    await runPublishing();

    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'pending',
      error: 'provider_error',
    });

    vi.setSystemTime(Date.parse(getBody().publish_at) + RETRY_WINDOW + 60 * 60 * 1000);
    await runPublishing();

    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'failed',
      error: 'provider_error',
    });
  });

  test('holds the publish of someone who may no longer publish', async () => {
    const editor = await createSignedInUser('eddie', 'editor');

    await scheduleAndWait(editor.token);
    await send(adminToken, 'PATCH', `/v1/users/${editor.id}`, { role: 'viewer' });
    await runPublishing();

    expect(github.state.pullRequests.get(7).merged).toBe(false);
    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'held',
      error: 'scheduler_lost_access',
    });
  });

  test('publishes for someone still in the organization', async () => {
    const editor = await createRuleMember();

    await scheduleAndWait(editor.token);
    await runPublishing();

    expect(github.state.pullRequests.get(7).merged).toBe(true);
  });

  test('holds the publish of someone who has left the organization', async () => {
    const editor = await createRuleMember();
    const notify = vi.fn(async () => {});

    await scheduleAndWait(editor.token);
    github.state.orgMembers.delete('octocat');
    await runPublishing(notify);

    expect(github.state.pullRequests.get(7).merged).toBe(false);
    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'held',
      error: 'scheduler_lost_access',
    });
    expect(notify).toHaveBeenCalledOnce();
  });

  test('tries again while GitHub can’t tell whether they’re still in the organization', async () => {
    const editor = await createRuleMember();

    await scheduleAndWait(editor.token);
    github.state.membershipFails = true;
    await runPublishing();

    expect(github.state.pullRequests.get(7).merged).toBe(false);
    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'pending',
      error: 'provider_error',
    });

    github.state.membershipFails = false;
    vi.setSystemTime((await getScheduleRow(db, KEY))?.next_attempt_at ?? 0);
    await runPublishing();

    expect(github.state.pullRequests.get(7).merged).toBe(true);
  });

  test('tries again while the data key is locked, rather than skip the check', async () => {
    const editor = await createRuleMember();

    await scheduleAndWait(editor.token);
    await runScheduledPublishing({
      db,
      adminSecret: 'another secret that does not unlock the data key',
      gitProvider: githubProvider,
    });

    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'pending',
      error: 'provider_error',
    });
  });

  test('forgets a done publish after a week, and says so', async () => {
    await scheduleAndWait(adminToken);
    await runPublishing();

    const messages = await listen(adminToken, ORIGIN);

    vi.setSystemTime(Date.now() + PUBLISHED_RETENTION + 1000);
    await runPublishing(undefined, (message) => messages.push(message));

    expect(await getScheduleRow(db, KEY)).toBeUndefined();
    expect(messages).toContainEqual({ type: 'schedule', key: KEY, schedule: null });
  });

  test('forgets a failed publish after a month', async () => {
    await scheduleAndWait(adminToken);
    github.state.pullRequests.get(7).state = 'closed';
    await runPublishing();
    vi.setSystemTime(Date.now() + PUBLISHED_RETENTION + 1000);
    await runPublishing();

    expect(await getScheduleRow(db, KEY)).toMatchObject({ status: 'failed' });

    vi.setSystemTime(Date.now() + FAILED_RETENTION);
    await runPublishing();

    expect(await getScheduleRow(db, KEY)).toBeUndefined();
  });
});

describe('scheduling by someone who signs in with GitHub', () => {
  /**
   * Create an editor who has signed in with GitHub.
   * @param {{ login?: string }} [options] Username on record.
   * @returns {Promise<{ id: string, token: string }>} User ID and session token.
   */
  const createGitHubEditor = async ({ login = 'octocat' } = {}) => {
    const editor = await createSignedInUser('octocat', 'editor');

    await replaceProviderAccount(db, {
      userId: editor.id,
      provider: 'github',
      externalId: '501',
      login,
    });
    await updateRefreshToken(db, 'github', editor.id, null);

    return editor;
  };

  /**
   * Run the publishing at the time of a schedule.
   * @returns {Promise<void>}
   */
  const publishLater = async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60 * 60 * 1000 + 1000);
    await runPublishing();
  };

  /**
   * Schedule the entry.
   * @param {string} token Session token.
   * @returns {Promise<Response>} Response.
   */
  const schedule = (token) => send(token, 'PUT', '/v1/schedules', getBody());

  test.each(['read', 'none'])('refuses someone whose access is %s', async (access) => {
    const editor = await createGitHubEditor();

    github.state.repositoryPermissions.set('octocat', access);

    const response = await schedule(editor.token);

    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe('provider_access_required');
    expect(await getScheduleRow(db, KEY)).toBeUndefined();
  });

  test('refuses while GitHub can’t tell', async () => {
    const editor = await createGitHubEditor();

    github.state.permissionFails = true;

    const response = await schedule(editor.token);

    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe('github_error');
  });

  test.each(['nobody-here', 'hubot'])(
    'finds someone renamed since, whose old name is now %s',
    async (login) => {
      const editor = await createGitHubEditor({ login });

      github.state.repositoryPermissions.set('hubot', 'read');

      expect((await schedule(editor.token)).status).toBe(200);
    },
  );

  test('publishes for someone who can push', async () => {
    const editor = await createGitHubEditor();

    expect((await schedule(editor.token)).status).toBe(200);
    await publishLater();

    expect(github.state.pullRequests.get(7).merged).toBe(true);
  });

  test('holds the publish of someone who has lost write access since', async () => {
    const editor = await createGitHubEditor();

    expect((await schedule(editor.token)).status).toBe(200);
    github.state.repositoryPermissions.set('octocat', 'read');
    await publishLater();

    expect(github.state.pullRequests.get(7).merged).toBe(false);
    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'held',
      error: 'scheduler_lost_access',
    });
  });

  test('tries again while GitHub can’t tell at the time', async () => {
    const editor = await createGitHubEditor();

    expect((await schedule(editor.token)).status).toBe(200);
    github.state.permissionFails = true;
    await publishLater();

    expect(github.state.pullRequests.get(7).merged).toBe(false);
    expect(await getScheduleRow(db, KEY)).toMatchObject({
      status: 'pending',
      error: 'provider_error',
    });
  });
});
