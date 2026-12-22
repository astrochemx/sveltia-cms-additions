import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { createEmailCode, issueCode } from '../../core/auth/flows.js';
import { getDataKeys } from '../../core/crypto/data-key.js';
import { sha256Base64Url } from '../../core/crypto/encoding.js';
import { github } from '../../git/github/index.js';
import { gitlab } from '../../git/gitlab/index.js';
import { FAKE_GITLAB_URL, installFakeGitLab } from '../../test/fake-gitlab.js';
import {
  ADMIN_SECRET,
  createAdmin,
  createSite,
  createUser,
  env,
  getCode,
  getGitToken,
} from '../../test/memory-site.js';

const REDIRECT_URI = 'https://cms.example/admin/';

describe('a stored token GitLab rejects', () => {
  const { memory, db, send } = createSite({ gitProviders: [github, gitlab] });
  /** @type {ReturnType<typeof installFakeGitLab>} */
  let fake;
  /** @type {string} */
  let adminToken;
  /** @type {string} */
  let viewerSession;
  /** @type {string} */
  let editorToken;
  /** @type {string} */
  let viewerToken;

  /**
   * Connect the site with new tokens.
   * @returns {Promise<any>} Status.
   */
  const connect = async () => {
    editorToken = fake.addToken(11);
    viewerToken = fake.addViewerProjectToken();

    const response = await send('POST', '/v1/setup/gitlab', {
      body: {
        url: FAKE_GITLAB_URL,
        project: 'acme/web/site',
        editor_token: editorToken,
        viewer_token: viewerToken,
        replace: true,
      },
      token: ADMIN_SECRET,
    });

    return response.json();
  };

  /**
   * Rotate the viewer token on GitLab, as anyone holding it can.
   * @returns {Promise<void>}
   */
  const rotateOutside = async () => {
    const response = await fetch(
      `${FAKE_GITLAB_URL}/api/v4/projects/42/access_tokens/self/rotate`,
      { method: 'POST', headers: { 'PRIVATE-TOKEN': viewerToken } },
    );

    expect(response.status).toBe(200);
    fake.state.requests.length = 0;
  };

  /**
   * Get the admin status.
   * @returns {Promise<any>} Status.
   */
  const getStatus = async () =>
    (await send('GET', '/v1/settings/gitlab', { token: adminToken })).json();

  /**
   * Get the connection.
   * @returns {Promise<any>} Connection.
   */
  const getConnection = async () => {
    const { keys } = /** @type {any} */ (await getDataKeys(db, ADMIN_SECRET));

    return gitlab.connect(db, keys);
  };

  /**
   * Ask for the viewer’s Git token.
   * @returns {Promise<Response>} Response.
   */
  const askForViewerToken = () => send('GET', '/v1/auth/session', { token: viewerSession });

  /**
   * Check that the viewer signs in without a Git token, being told why.
   * @returns {Promise<void>}
   */
  const expectNoViewerToken = async () => {
    const response = await askForViewerToken();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      user: { username: 'viewer1' },
      git: null,
      git_error: 'invalid_token',
    });
  };

  /**
   * Count the rotation requests GitLab has received.
   * @returns {number} Count.
   */
  const countRotations = () =>
    fake.state.requests.filter((entry) => entry.endsWith('/self/rotate')).length;

  beforeAll(async () => {
    fake = installFakeGitLab();
    adminToken = await createAdmin(send);
    await connect();
    viewerSession = (await createUser(send, adminToken, 'viewer1', 'viewer')).token;
  });

  beforeEach(async () => {
    await connect();
    fake.state.requests.length = 0;
  });

  afterAll(() => {
    fake.restore();
  });

  test('is reported for its role, and no longer handed out', async () => {
    await rotateOutside();

    const status = await getStatus();

    expect(status).toMatchObject({
      status: 'credentials_rejected',
      reason: 'invalid_token',
      tokens: { viewer: { rejected_at: expect.any(String) } },
    });
    expect(status.tokens.editor).not.toHaveProperty('rejected_at');

    await expectNoViewerToken();
    expect((await getGitToken(send, adminToken)).token).toBe(editorToken);

    // Kept without asking GitLab again
    fake.state.requests.length = 0;
    expect((await getStatus()).tokens.viewer.rejected_at).toBe(status.tokens.viewer.rejected_at);
    expect(fake.state.requests.filter((entry) => entry.endsWith('/self'))).toHaveLength(1);
  });

  test('is found by a rotation, which isn’t tried again', async () => {
    await rotateOutside();

    const connection = await getConnection();

    await connection.rotateTokens(['viewer']);
    expect(countRotations()).toBe(1);
    await expect(connection.issueToken('viewer', { tokenId: '' })).rejects.toMatchObject({
      code: 'invalid_token',
    });
    // Its family is revoked, including the token it was rotated into
    expect(fake.state.revokedFamilies.size).toBeGreaterThan(0);

    await connection.rotateTokens(['viewer']);
    await (await getConnection()).rotateTokens(['viewer']);
    expect(countRotations()).toBe(1);
    await expectNoViewerToken();
  });

  test('is left out of the schedule once a rotation is refused', async () => {
    await rotateOutside();
    fake.state.tokens.get(editorToken).active = false;

    const connection = await getConnection();

    await connection.rotateTokens(['viewer', 'editor']);
    expect(connection.getNextRotationAt()).toBeNull();

    // The job goes, rather than being retried forever
    await db
      .updateTable('scheduled_job')
      .set({ due_at: Date.now() - 1000 })
      .where('name', '=', 'token_rotation')
      .execute();
    await memory.runJobs(env);
    await expect(
      db.selectFrom('scheduled_job').where('name', '=', 'token_rotation').selectAll().execute(),
    ).resolves.toEqual([]);
  });

  test('is found by a lookup with the editor token', async () => {
    fake.state.tokens.get(editorToken).active = false;

    const connection = await getConnection();

    await expect(connection.isGroupMember('acme', 'ada')).resolves.toBeNull();
    await expect(connection.issueToken('editor', { tokenId: '' })).rejects.toMatchObject({
      code: 'invalid_token',
    });
  });

  test('lets an admin sign in without a Git token to enter new ones', async () => {
    fake.state.revokedFamilies.add(fake.state.tokens.get(editorToken).family);
    await getStatus();

    const response = await send('GET', '/v1/auth/session', { token: adminToken });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      user: { role: 'admin' },
      git: null,
      git_error: 'invalid_token',
    });
    expect((await connect()).status).toBe('ok');
    expect((await getGitToken(send, adminToken)).token).toBe(editorToken);
  });

  /**
   * Exchange the short code of a link sent to the admin, as the CMS does.
   * @param {string} [emailCode] Code typed, the right one unless given.
   * @returns {Promise<Response>} Response.
   */
  const exchangeEmailCode = async (emailCode) => {
    const verifier = 'v'.repeat(43);
    const sent = createEmailCode();
    const { id } = await db
      .selectFrom('user')
      .select('id')
      .where('role', '=', 'admin')
      .executeTakeFirstOrThrow();

    await issueCode(db, {
      userId: id,
      codeChallenge: await sha256Base64Url(verifier),
      redirectUri: REDIRECT_URI,
      ttl: 60 * 1000,
      emailCode: sent,
    });

    return send('POST', '/v1/auth/token', {
      body: {
        grant_type: 'email_code',
        email_code: emailCode ?? sent,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
      },
    });
  };

  test('lets an admin exchange a sign-in code for a session without a Git token', async () => {
    fake.state.revokedFamilies.add(fake.state.tokens.get(editorToken).family);
    await getStatus();

    const response = await exchangeEmailCode();

    expect(response.status).toBe(200);

    const session = await response.json();

    expect(session).toMatchObject({
      access_token: null,
      token_type: 'bearer',
      user: { role: 'admin' },
      git: null,
      git_error: 'invalid_token',
    });
    expect(session).not.toHaveProperty('expires_in');

    const current = await send('GET', '/v1/auth/session', { token: session.refresh_token });

    expect(current.status).toBe(200);
    await expect(current.json()).resolves.toMatchObject({ git_error: 'invalid_token' });

    // A refresh still fails
    const refreshed = await send('POST', '/v1/auth/token', {
      body: { grant_type: 'refresh_token', refresh_token: session.refresh_token },
    });

    expect(refreshed.status).toBe(502);
    expect(await getCode(refreshed)).toBe('invalid_token');
  });

  test('doesn’t hide another failure to get a token for a sign-in code', async () => {
    const spy = vi.spyOn(gitlab, 'connect').mockRejectedValueOnce(new Error('Down'));
    const response = await exchangeEmailCode();

    spy.mockRestore();
    expect(response.status).toBe(500);
    // The code was used up by the attempt all the same
    await expect(db.selectFrom('auth_code').selectAll().execute()).resolves.toEqual([]);
  });

  test('isn’t one GitLab only refuses a request with', async () => {
    const connection = await getConnection();

    await expect(
      connection.usePullRequests(async () => {
        const { GitLabError } = await import('../../git/gitlab/api.js');

        throw new GitLabError(401, 'Not allowed to merge.');
      }),
    ).rejects.toThrow('Not allowed');
    await expect((await getConnection()).issueToken('editor', {})).resolves.toMatchObject({
      token: editorToken,
    });
  });

  test.each([
    ['a server error', async () => new Response(null, { status: 503 })],
    ['a rate limit', async () => new Response(null, { status: 429 })],
    [
      'a network failure',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('isn’t recorded on %s', async (_, respond) => {
    const spy = vi.mocked(globalThis.fetch);
    const answer = /** @type {typeof fetch} */ (spy.getMockImplementation());

    spy.mockImplementation(respond);

    const connection = await getConnection();

    await expect(connection.rotateTokens(['viewer'])).rejects.toThrow();
    await expect(connection.findUser('ada')).rejects.toThrow();
    expect((await getStatus()).status).toBe('unreachable');
    spy.mockImplementation(answer);

    expect((await askForViewerToken()).status).toBe(200);
    expect((await getStatus()).status).toBe('ok');
  });

  test('is forgotten once new tokens are saved', async () => {
    await rotateOutside();
    await (await getConnection()).rotateTokens(['viewer']);
    await expectNoViewerToken();

    const status = await connect();

    expect(status.status).toBe('ok');
    expect(status.tokens.viewer).not.toHaveProperty('rejected_at');
    expect(await (await askForViewerToken()).json()).toMatchObject({
      git: { token: viewerToken },
    });
    expect((await getConnection()).getNextRotationAt()).toEqual(expect.any(Number));
  });
});
