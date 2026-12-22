import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { getDataKeys } from '../../core/crypto/data-key.js';
import { storeUserTokens } from '../../core/provider-accounts.js';
import {
  findProviderAccountRow,
  markAccessRejected,
  replaceProviderAccount,
  updateRefreshToken,
} from '../../core/store/provider-accounts.js';
import { getScheduleRow } from '../../core/store/schedules.js';
import { forgejo, gitea } from '../../git/gitea/index.js';
import { github } from '../../git/github/index.js';
import { gitlab } from '../../git/gitlab/index.js';
import { FAKE_GITEA_URL, installFakeGitea } from '../../test/fake-gitea.js';
import { FAKE_GITLAB_URL, installFakeGitLab } from '../../test/fake-gitlab.js';
import {
  ADMIN_SECRET,
  createAdmin,
  createSite,
  createUser,
  getCode,
  getGitToken,
} from '../../test/memory-site.js';

/**
 * Scheduled publishing by someone who signs in with the Git provider, who must be able to push to
 * the repository there, as the service merges with its own credential.
 * @import { SendRequest } from '../../test/memory-site.js';
 */

const SHA = 'a'.repeat(40);
const KEY = 'posts/hello';
const HOUR = 60 * 60 * 1000;
const ORIGIN = 'https://cms.example';

/**
 * Get a schedule request.
 * @returns {Record<string, any>} Body.
 */
const getBody = () => ({
  key: KEY,
  pull_request: 7,
  branch: 'cms/posts/hello',
  head_sha: SHA,
  base_branch: 'main',
  merge_method: 'squash',
  title: 'Create Post “hello”',
  publish_at: new Date(Date.now() + HOUR).toISOString(),
});

/**
 * Create a pull request of the fake providers.
 * @returns {{ merged: boolean, headSha: string, headRef: string, baseRef: string }} Pull request.
 */
const createPullRequest = () => ({
  merged: false,
  headSha: SHA,
  headRef: 'cms/posts/hello',
  baseRef: 'main',
});

/**
 * A provider as these tests drive it.
 * @typedef {object} Scenario
 * @property {import('../../core/git-provider.js').GitProvider} provider Provider.
 * @property {string} externalId The provider’s ID of the editor who signs in with it.
 * @property {() => any} install Install the fake instance.
 * @property {(fake: any, send: SendRequest) => Promise<Response>} connect Connect the site.
 * @property {(fake: any, access: 'write' | 'read') => void} setAccess Set the editor’s access.
 * @property {(fake: any, failing: boolean) => void} setOutage Make access checks fail or work.
 * @property {(fake: any) => Map<number, { merged: boolean }>} getPullRequests Pull requests.
 */

/**
 * Create the scenario of Gitea or Forgejo, with a repository a user owns.
 * @param {import('../../core/git-provider.js').GitProvider} provider Provider.
 * @returns {Scenario} Scenario.
 */
const createGiteaScenario = (provider) => ({
  provider,
  externalId: '21',
  install: () => {
    const fake = installFakeGitea({ forgejo: provider.id === 'forgejo' });

    fake.state.ownedByOrg = false;

    return fake;
  },
  connect: (fake, send) =>
    send('POST', `/v1/setup/${provider.id}`, {
      body: {
        url: FAKE_GITEA_URL,
        repo: 'acme/site',
        oauth: { client_id: 'oauth-client', client_secret: 'oauth-secret' },
        editor: { login: 'cms-editor', password: 'editor-pass' },
        viewer: { login: 'cms-viewer', password: 'viewer-pass' },
      },
      token: ADMIN_SECRET,
    }),
  setAccess: (fake, access) => {
    Object.assign(fake.state.users.get('ada'), { access });
  },
  setOutage: (fake, failing) => {
    Object.assign(fake.state, { assigneesFail: failing });
  },
  getPullRequests: (fake) => fake.state.pullRequests,
});

/** @type {Scenario} */
const gitlabScenario = {
  provider: gitlab,
  externalId: '21',
  install: installFakeGitLab,
  connect: (fake, send) =>
    send('POST', '/v1/setup/gitlab', {
      body: {
        url: FAKE_GITLAB_URL,
        project: 'acme/web/site',
        editor_token: fake.addToken(11),
        viewer_token: fake.addViewerProjectToken(),
      },
      token: ADMIN_SECRET,
    }),
  setAccess: (fake, access) => {
    fake.state.levels.set(21, access === 'write' ? 30 : 20);
  },
  setOutage: (fake, failing) => {
    Object.assign(fake.state, { projectMembersFail: failing });
  },
  getPullRequests: (fake) => fake.state.mergeRequests,
};

afterEach(() => {
  vi.useRealTimers();
});

describe.each([gitlabScenario, createGiteaScenario(gitea), createGiteaScenario(forgejo)])(
  'scheduling on $provider.label',
  ({ provider, externalId, install, connect, setAccess, setOutage, getPullRequests }) => {
    const { db, send, advanceAndRunJobs } = createSite({ gitProviders: [github, provider] });
    /** @type {any} */
    let fake;
    /** @type {string} */
    let adminToken;
    /** @type {{ id: string, token: string }} */
    let editor;
    /** @type {{ id: string, token: string }} */
    let passwordEditor;

    /**
     * Schedule the entry.
     * @param {string} token Session token.
     * @returns {Promise<Response>} Response.
     */
    const schedule = (token) => send('PUT', '/v1/schedules', { body: getBody(), token });

    beforeAll(async () => {
      fake = install();
      adminToken = await createAdmin(send);
      expect((await connect(fake, send)).status).toBe(200);
      editor = await createUser(send, adminToken, 'ada', 'editor');
      passwordEditor = await createUser(send, adminToken, 'bob', 'editor');
      // As after signing in with the provider
      await replaceProviderAccount(db, {
        userId: editor.id,
        provider: provider.id,
        externalId,
        login: 'ada',
      });
      await updateRefreshToken(db, provider.id, editor.id, null);
    });

    beforeEach(async () => {
      await db.deleteFrom('scheduled_publish').execute();
      getPullRequests(fake).set(7, createPullRequest());
      setAccess(fake, 'write');
      setOutage(fake, false);
    });

    afterAll(() => {
      fake.restore();
    });

    test('refuses someone who can only read the repository', async () => {
      setAccess(fake, 'read');

      const response = await schedule(editor.token);

      expect(response.status).toBe(403);
      expect(await getCode(response)).toBe('provider_access_required');
      expect(await getScheduleRow(db, KEY)).toBeUndefined();
    });

    test('refuses while the provider can’t tell', async () => {
      setOutage(fake, true);

      const response = await schedule(editor.token);

      expect(response.status).toBe(502);
      expect(await getCode(response)).toBe('provider_error');
    });

    test('publishes for someone who can push', async () => {
      expect((await schedule(editor.token)).status).toBe(200);
      await advanceAndRunJobs(HOUR + 1000);

      expect(getPullRequests(fake).get(7)?.merged).toBe(true);
    });

    test('holds the publish of someone who has lost write access since', async () => {
      expect((await schedule(editor.token)).status).toBe(200);
      setAccess(fake, 'read');
      await advanceAndRunJobs(HOUR + 1000);

      expect(getPullRequests(fake).get(7)?.merged).toBe(false);
      expect(await getScheduleRow(db, KEY)).toMatchObject({
        status: 'held',
        error: 'scheduler_lost_access',
      });
    });

    test('tries again while the provider can’t tell', async () => {
      expect((await schedule(editor.token)).status).toBe(200);
      setOutage(fake, true);
      await advanceAndRunJobs(HOUR + 1000);

      expect(getPullRequests(fake).get(7)?.merged).toBe(false);
      expect(await getScheduleRow(db, KEY)).toMatchObject({
        status: 'pending',
        error: 'provider_error',
      });
    });

    test('leaves someone who signs in with a password to their role', async () => {
      setAccess(fake, 'read');

      expect((await schedule(passwordEditor.token)).status).toBe(200);
      await advanceAndRunJobs(HOUR + 1000);

      expect(getPullRequests(fake).get(7)?.merged).toBe(true);
    });
  },
);

describe('scheduling on a Gitea organization’s repository', () => {
  const { db, send } = createSite({ gitProviders: [github, gitea] });
  const scenario = createGiteaScenario(gitea);
  /** @type {any} */
  let fake;
  /** @type {{ id: string, token: string }} */
  let editor;

  beforeAll(async () => {
    fake = scenario.install();
    fake.state.ownedByOrg = true;

    const adminToken = await createAdmin(send);

    await scenario.connect(fake, send);
    editor = await createUser(send, adminToken, 'ada', 'editor');
    await replaceProviderAccount(db, {
      userId: editor.id,
      provider: 'gitea',
      externalId: '21',
      login: 'ada',
    });
    await updateRefreshToken(db, 'gitea', editor.id, null);
  });

  afterAll(() => {
    fake.restore();
  });

  test('refuses someone who isn’t listed as an assignee', async () => {
    fake.state.users.get('ada').access = 'read';

    const response = await send('PUT', '/v1/schedules', { body: getBody(), token: editor.token });

    expect(await getCode(response)).toBe('provider_access_required');
  });

  test('refuses someone the service can’t tell about who has no usable token', async () => {
    fake.state.users.get('ada').access = 'read';
    fake.state.readTeamMembers.add(21);

    const response = await send('PUT', '/v1/schedules', { body: getBody(), token: editor.token });

    expect(response.status).toBe(502);
    expect(await getCode(response)).toBe('provider_error');
  });
});

describe.each([gitea, forgejo])(
  'scheduling on a $label organization’s repository with the user’s own token',
  (provider) => {
    const { db, request, send, advanceAndRunJobs } = createSite({
      gitProviders: [github, provider],
    });
    const scenario = createGiteaScenario(provider);
    /** @type {any} */
    let fake;
    /** @type {{ id: string, token: string }} */
    let editor;

    /**
     * Schedule the entry.
     * @returns {Promise<Response>} Response.
     */
    const schedule = () => send('PUT', '/v1/schedules', { body: getBody(), token: editor.token });

    /**
     * Give the editor a token of their own, as signing in with the provider does.
     * @param {object} [args] Arguments.
     * @param {number} [args.lifetime] How long the access token lasts.
     * @param {boolean} [args.withRefresh] Whether there’s a refresh token.
     * @returns {Promise<void>}
     */
    const signIn = async ({ lifetime = 3 * HOUR, withRefresh = false } = {}) => {
      const { keys } = /** @type {any} */ (await getDataKeys(db, ADMIN_SECRET));
      const accessToken = `oauth-${crypto.randomUUID()}`;

      fake.state.oauthTokens.set(accessToken, 'ada');

      if (withRefresh) {
        fake.state.oauthRefreshTokens.set('refresh-1', 'ada');
      }

      await storeUserTokens(db, keys, provider.id, editor.id, {
        accessToken,
        expiresAt: new Date(Date.now() + lifetime).toISOString(),
        refreshToken: withRefresh ? 'refresh-1' : null,
        refreshTokenExpiresAt: withRefresh ? new Date(Date.now() + 24 * HOUR).toISOString() : null,
      });
    };

    /**
     * Check what became of the schedule once it’s due.
     * @param {boolean} published Whether it should have been published.
     * @returns {Promise<void>}
     */
    const expectOutcome = async (published) => {
      await advanceAndRunJobs(HOUR + 1000);

      expect(fake.state.pullRequests.get(7)?.merged).toBe(published);
      expect(await getScheduleRow(db, KEY)).toMatchObject(
        published ? { status: 'published' } : { status: 'held', error: 'scheduler_lost_access' },
      );
    };

    /**
     * Sign the editor in with the provider, as the CMS’s popup does.
     * @returns {Promise<void>}
     */
    const signInWithProvider = async () => {
      const start = await request(
        `/v1/auth/start/${provider.id}?${new URLSearchParams({
          redirect_uri: `${ORIGIN}/admin/`,
          state: 's',
          code_challenge: 'a'.repeat(43),
        })}`,
        { redirect: 'manual' },
      );
      const state = new URL(/** @type {string} */ (start.headers.get('location'))).searchParams.get(
        'state',
      );
      const [cookie] = start.headers.getSetCookie()[0].split('; ');

      fake.state.oauthCodes.set('code-1', 'ada');

      const callback = await request(
        `/v1/auth/callback/${provider.id}?${new URLSearchParams({
          code: 'code-1',
          state: /** @type {string} */ (state),
        })}`,
        { redirect: 'manual', headers: { cookie } },
      );

      expect(
        new URL(/** @type {string} */ (callback.headers.get('location'))).searchParams.get('code'),
      ).toEqual(expect.any(String));
    };

    beforeAll(async () => {
      fake = scenario.install();
      fake.state.ownedByOrg = true;

      await createAdmin(send);

      expect((await scenario.connect(fake, send)).status).toBe(200);
      // Signing in with the provider goes back to a CMS page on an allowed domain
      await send('POST', '/v1/setup/admin', {
        body: { username: 'admin', prehash: 'a'.repeat(43), allow_origin: true },
        token: ADMIN_SECRET,
        origin: ORIGIN,
      });

      // Which ended the admin’s sessions
      const { session_token: newToken } = await (
        await send('POST', '/v1/auth/sign-in', {
          body: { username: 'admin', prehash: 'a'.repeat(43) },
        })
      ).json();

      expect(
        (
          await send('PATCH', '/v1/settings', {
            body: {
              sign_in_methods: { [provider.id]: true },
              cms_page: `${ORIGIN}/admin/`,
            },
            token: newToken,
            origin: ORIGIN,
          })
        ).status,
      ).toBe(200);
      editor = await createUser(send, newToken, 'ada', 'editor');
      await replaceProviderAccount(db, {
        userId: editor.id,
        provider: provider.id,
        externalId: '21',
        login: 'ada',
      });
    });

    beforeEach(async () => {
      await db.deleteFrom('scheduled_publish').execute();
      await db.deleteFrom('issued_token').where('kind', '=', 'user').execute();
      await updateRefreshToken(db, provider.id, editor.id, null);
      fake.state.pullRequests.set(7, createPullRequest());
      fake.state.users.get('ada').access = 'write';
      fake.state.repositoryFails = false;
      fake.state.refreshFailure = null;
      fake.state.prohibited.clear();
      fake.state.oauthTokens.clear();
      fake.state.oauthRefreshTokens.clear();
    });

    afterAll(() => {
      fake.restore();
    });

    test('publishes for someone who can push', async () => {
      await signIn();

      expect((await schedule()).status).toBe(200);
      await expectOutcome(true);
    });

    test('refuses someone listed who can’t push', async () => {
      fake.state.users.get('ada').access = 'read';
      fake.state.readTeamMembers.add(21);
      await signIn();

      const response = await schedule();

      expect(response.status).toBe(403);
      expect(await getCode(response)).toBe('provider_access_required');
      expect(await getScheduleRow(db, KEY)).toBeUndefined();
    });

    test('refuses while the instance can’t be asked with their token', async () => {
      await signIn();
      fake.state.repositoryFails = true;

      const response = await schedule();

      expect(response.status).toBe(502);
      expect(await getScheduleRow(db, KEY)).toBeUndefined();
    });

    test('holds the publish of someone who has lost push access since', async () => {
      await signIn();

      expect((await schedule()).status).toBe(200);
      fake.state.users.get('ada').access = 'read';
      fake.state.readTeamMembers.add(21);
      await expectOutcome(false);
    });

    test('refreshes their token to check again', async () => {
      await signIn({ lifetime: HOUR / 2, withRefresh: true });

      expect((await schedule()).status).toBe(200);
      fake.state.users.get('ada').access = 'read';
      fake.state.readTeamMembers.add(21);
      await expectOutcome(false);
      // Spent once
      expect(fake.state.oauthRefreshTokens.has('refresh-1')).toBe(false);
    });

    test('publishes as scheduled when their token has expired', async () => {
      await signIn({ lifetime: HOUR / 2 });

      expect((await schedule()).status).toBe(200);
      fake.state.users.get('ada').access = 'read';
      fake.state.readTeamMembers.add(21);
      await expectOutcome(true);
    });

    test('holds the publish of someone whose token the instance no longer knows', async () => {
      await signIn();

      expect((await schedule()).status).toBe(200);
      fake.state.oauthTokens.clear();
      await expectOutcome(false);
    });

    test('holds the publish of someone the instance now forbids', async () => {
      await signIn();

      expect((await schedule()).status).toBe(200);
      fake.state.prohibited.add('ada');
      await expectOutcome(false);
    });

    test('holds the publish of someone whose token the instance refuses to refresh', async () => {
      await signIn({ lifetime: HOUR / 2, withRefresh: true });

      expect((await schedule()).status).toBe(200);
      fake.state.oauthRefreshTokens.clear();
      await expectOutcome(false);
    });

    /**
     * Get the editor’s account on the provider.
     * @returns {Promise<any>} Account.
     */
    const getAccount = () => findProviderAccountRow(db, provider.id, { userId: editor.id });

    test('holds every publish due once the instance has refused to refresh', async () => {
      await signIn({ lifetime: HOUR / 2, withRefresh: true });

      const numbers = [7, 8, 9, 10];

      // eslint-disable-next-line no-restricted-syntax
      for (const number of numbers) {
        const branch = `cms/posts/entry-${number}`;

        fake.state.pullRequests.set(number, { ...createPullRequest(), headRef: branch });

        // eslint-disable-next-line no-await-in-loop
        const response = await send('PUT', '/v1/schedules', {
          body: { ...getBody(), key: `posts/entry-${number}`, pull_request: number, branch },
          token: editor.token,
        });

        expect(response.status).toBe(200);
      }

      fake.state.oauthRefreshTokens.clear();
      await advanceAndRunJobs(HOUR + 1000);
      await advanceAndRunJobs(1000);

      const rows = await db.selectFrom('scheduled_publish').selectAll().execute();

      expect(rows.map(({ status, error }) => `${status} ${error}`)).toEqual(
        numbers.map(() => 'held scheduler_lost_access'),
      );
      expect(numbers.map((number) => fake.state.pullRequests.get(number).merged)).toEqual(
        numbers.map(() => false),
      );
    });

    test('holds a publish after a session request was refused a refresh', async () => {
      await signIn({ lifetime: HOUR / 2, withRefresh: true });

      expect((await schedule()).status).toBe(200);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 31 * 60 * 1000);
      fake.state.oauthRefreshTokens.clear();

      // Handed a bot’s token instead
      await expect(getGitToken(send, editor.token)).resolves.toMatchObject({
        kind: 'installation',
      });
      await expect(getAccount()).resolves.toMatchObject({
        refresh_token_ciphertext: null,
        access_rejected_at: expect.any(Number),
      });
      await expectOutcome(false);
    });

    test('refuses to schedule after a rejection until they sign in again', async () => {
      await signIn();
      fake.state.oauthTokens.clear();

      expect(await getCode(await schedule())).toBe('provider_access_required');
      await expect(getAccount()).resolves.toMatchObject({
        access_rejected_at: expect.any(Number),
      });

      // No token left to ask with
      await db.deleteFrom('issued_token').where('kind', '=', 'user').execute();

      expect(await getCode(await schedule())).toBe('provider_access_required');

      await signInWithProvider();

      await expect(getAccount()).resolves.toMatchObject({ access_rejected_at: null });
      expect((await schedule()).status).toBe(200);
      await expectOutcome(true);
    });

    test('holds a publish of someone rejected, while the instance can’t be asked', async () => {
      await signIn();

      expect((await schedule()).status).toBe(200);
      await markAccessRejected(db, provider.id, editor.id, null);
      fake.state.repositoryFails = true;
      await expectOutcome(false);
    });

    test.each([429, 503, /** @type {const} */ ('network')])(
      'publishes as scheduled when refreshing their token fails with %s',
      async (status) => {
        await signIn({ lifetime: HOUR / 2, withRefresh: true });

        expect((await schedule()).status).toBe(200);
        fake.state.refreshFailure = status;
        await expectOutcome(true);
        // Kept for later
        await expect(getAccount()).resolves.toMatchObject({
          refresh_token_ciphertext: expect.any(String),
          access_rejected_at: null,
        });
      },
    );

    test('publishes as scheduled when the instance can’t be asked with their token', async () => {
      await signIn();

      expect((await schedule()).status).toBe(200);
      fake.state.repositoryFails = true;
      await expectOutcome(true);
    });
  },
);
