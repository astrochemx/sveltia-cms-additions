import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { installFakeGitHub } from '../../test/fake-github.js';
import { memory } from '../../test/harness.node.js';
import {
  ADMIN_SECRET,
  configureGitHubApp,
  createAdmin,
  request,
  requestJson,
  resetState,
  signIn,
} from '../../test/helpers.js';

const ORIGIN = 'https://cms.example';

describe('the state cookie of a site reached under a path', () => {
  const { getBaseURL } = memory.platform;
  /** @type {Awaited<ReturnType<typeof installFakeGitHub>>} */
  let github;

  beforeAll(async () => {
    await resetState();
    github = await installFakeGitHub();

    const { prehash } = await createAdmin();

    await requestJson('POST', '/v1/setup/admin', {
      body: { username: 'admin', prehash, allow_origin: true },
      token: ADMIN_SECRET,
      origin: ORIGIN,
    });
    await configureGitHubApp(github);
    await requestJson('PATCH', '/v1/settings', {
      body: { sign_in_methods: { github: true }, cms_page: `${ORIGIN}/admin/` },
      token: await signIn('admin', prehash),
      origin: ORIGIN,
    });
    memory.platform.getBaseURL = () => 'https://additions.example/t/acme';
  });

  afterAll(() => {
    memory.platform.getBaseURL = getBaseURL;
    github.restore();
  });

  test('is scoped to the callback under that path', async () => {
    const start = await request(
      `/v1/auth/start/github?${new URLSearchParams({
        redirect_uri: `${ORIGIN}/admin/`,
        state: 's',
        code_challenge: 'a'.repeat(43),
      })}`,
      { redirect: 'manual' },
    );

    expect(start.status).toBe(302);
    expect(start.headers.getSetCookie()[0].split('; ')).toContain(
      'Path=/t/acme/v1/auth/callback/github',
    );
  });
});
