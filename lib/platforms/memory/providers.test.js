import { beforeAll, describe, expect, test } from 'vitest';

import { getErrorCode, setGitProvider } from '../../core/git-provider.js';
import { getSetting, setSetting } from '../../core/settings.js';
import { github } from '../../git/github/index.js';
import {
  ADMIN_SECRET,
  createAdmin,
  createSite,
  getCode,
  getVersionAsAdmin,
} from '../../test/memory-site.js';

/**
 * The core with a second Git provider beside GitHub, as a deployment that supports several has:
 * the site uses the one its setup chose, and the core asks that one for what differs between them.
 * @import { GitProvider } from '../../core/git-provider.js';
 */

/**
 * Users the fake provider knows, by username.
 * @type {Record<string, string>}
 */
const ACME_USERS = { 'ada-acme': '1001', 'bob-acme': '1002' };

/**
 * A provider that answers with the provider-neutral error codes, and is set up through a route of
 * its own that stores the repository.
 * @type {GitProvider}
 */
const acme = {
  id: 'acme',
  label: 'Acme',
  isValidLogin: (login) => /^[a-z-]+$/.test(login),
  groupRule: {
    type: 'acme_group',
    label: 'group',
    isValidName: (group) => /^[a-z/-]+$/.test(group),
    normalize: (group) => group,
    // Groups nest, and any group the project is in can be checked
    isConnected: (group, repository) => !!repository?.startsWith(`${group}/`),
  },
  getRepository: async (db) => (await getSetting(db, 'acme_repository')) ?? null,
  getSetupStatus: async () => ({}),
  connect: async (db) => {
    const repository = await getSetting(db, 'acme_repository');

    if (!repository) {
      return null;
    }

    return /** @type {any} */ ({
      repository,
      getPermissions: () => ({}),
      issueToken: async () => ({
        token: 'acme-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        repository,
        permissions: {},
      }),
      findUser: async (/** @type {string} */ login) =>
        ACME_USERS[login] ? { id: ACME_USERS[login], login } : null,
      isGroupMember: async () => true,
    });
  },
  revokeToken: async () => true,
  forgetConnection: async () => undefined,
  registerRoutes: (app) => {
    app.post('/v1/setup/acme', async (c) => {
      await setSetting(c.get('db'), 'acme_repository', 'team/web/site');
      await setGitProvider(c.get('db'), 'acme');

      return c.json({ ok: true });
    });
    app.get('/v1/settings/acme', (c) => c.json({ ok: true }));
  },
};

const { db, send } = createSite({ gitProviders: [github, acme] });

/** @type {string} */
let adminToken;

beforeAll(async () => {
  adminToken = await createAdmin(send);
});

describe('getErrorCode()', () => {
  test('answers with the provider-neutral code, unless the provider renames it', () => {
    expect(getErrorCode(acme, 'provider_error')).toBe('provider_error');
    expect(getErrorCode(github, 'provider_error')).toBe('github_error');
    expect(getErrorCode(github, 'rule_group_not_connected')).toBe('rule_org_not_installed');
  });
});

describe('a deployment with several providers', () => {
  test('uses the first while none is set up, and lets another be set up', async () => {
    await expect(getVersionAsAdmin(send)).resolves.toMatchObject({
      git_host: 'github',
      setup: { github_app: false, git_connection: false },
    });

    // Its settings only answer once it’s the site’s provider
    expect((await send('GET', '/v1/settings/acme')).status).toBe(404);
    expect((await send('POST', '/v1/setup/acme')).status).toBe(200);
  });

  test('uses the provider the setup chose, and closes the others’ routes', async () => {
    await expect(getVersionAsAdmin(send)).resolves.toMatchObject({
      git_host: 'acme',
      setup: { github_app: true, git_connection: true },
    });

    expect((await send('GET', '/v1/settings/acme')).status).toBe(200);
    // GitHub’s setup can’t take over a site connected to another provider
    expect((await send('POST', '/v1/setup/github', { token: ADMIN_SECRET })).status).toBe(404);
    expect((await send('GET', '/v1/settings/github', { token: adminToken })).status).toBe(404);
    // Signing in goes through the site’s provider only
    expect((await send('GET', '/v1/auth/start/github')).status).toBe(404);
  });

  test('keys the users’ accounts on the provider by its ID, with its own codes', async () => {
    const invalid = await send('POST', '/v1/users', {
      body: { username: 'ada', name: 'Ada', role: 'editor', acme: 'Not Valid' },
      token: adminToken,
    });

    expect(invalid.status).toBe(400);
    expect(await getCode(invalid)).toBe('invalid_provider_login');

    const unknown = await send('POST', '/v1/users', {
      body: { username: 'ada', name: 'Ada', role: 'editor', acme: 'nobody' },
      token: adminToken,
    });

    expect(unknown.status).toBe(400);
    expect(await getCode(unknown)).toBe('provider_user_not_found');

    // GitHub’s field means nothing here
    const missing = await send('POST', '/v1/users', {
      body: { username: 'ada', name: 'Ada', role: 'editor', github: 'ada-acme' },
      token: adminToken,
    });

    expect(missing.status).toBe(400);
    expect(await getCode(missing)).toBe('invalid_body');

    const created = await send('POST', '/v1/users', {
      body: { username: 'ada', name: 'Ada', role: 'editor', acme: 'ada-acme' },
      token: adminToken,
    });

    expect(created.status).toBe(201);

    const { users } = await (await send('GET', '/v1/users', { token: adminToken })).json();

    expect(users.find(({ username }) => username === 'ada')).toMatchObject({
      sign_in_methods: ['acme'],
      acme: { login: 'ada-acme', waiting_for_sign_in: true },
    });

    const taken = await send('POST', '/v1/users', {
      body: { username: 'ada2', name: 'Ada', role: 'editor', acme: 'ada-acme' },
      token: adminToken,
    });

    expect(taken.status).toBe(409);
    expect(await getCode(taken)).toBe('provider_account_taken');
  });

  test('takes the sign-in methods and sign-up rules of the provider', async () => {
    const githubMethod = await send('PATCH', '/v1/settings', {
      body: { sign_in_methods: { github: true } },
      token: adminToken,
    });

    expect(githubMethod.status).toBe(400);
    expect(await getCode(githubMethod)).toBe('invalid_sign_in_methods');

    const githubRule = await send('PATCH', '/v1/settings', {
      body: { sign_up_rules: [{ type: 'github_org', org: 'team', role: 'editor' }] },
      token: adminToken,
    });

    expect(githubRule.status).toBe(400);
    expect(await getCode(githubRule)).toBe('invalid_rules');

    const outside = await send('PATCH', '/v1/settings', {
      body: { sign_up_rules: [{ type: 'acme_group', org: 'other', role: 'editor' }] },
      token: adminToken,
    });

    expect(outside.status).toBe(400);
    expect(await getCode(outside)).toBe('rule_group_not_connected');

    const saved = await send('PATCH', '/v1/settings', {
      body: {
        sign_in_methods: { acme: true },
        sign_up_rules: [{ type: 'acme_group', org: 'team/web', role: 'viewer' }],
      },
      token: adminToken,
    });

    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toMatchObject({
      sign_in_methods: { acme: true },
      sign_up_rules: [{ type: 'acme_group', org: 'team/web', role: 'viewer' }],
    });
    await expect((await send('GET', '/version')).json()).resolves.toMatchObject({
      sign_in_methods: ['password', 'acme'],
    });
  });

  test('leaves out the sign-up rules made for another provider', async () => {
    await setSetting(db, 'sign_up_rules', [
      { id: 'old', type: 'github_org', org: 'team', role: 'editor' },
      { id: 'new', type: 'acme_group', org: 'team/web', role: 'viewer' },
    ]);

    const { sign_up_rules: rules } = await (
      await send('GET', '/v1/settings', { token: adminToken })
    ).json();

    expect(rules.map(({ id }) => id)).toEqual(['new']);
  });
});
