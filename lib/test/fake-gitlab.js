import { exchangeOAuthCode, installFakeFetch, json, twoInstances } from './fake-fetch.js';

/**
 * A fake GitLab instance in place of `fetch`, at {@link FAKE_GITLAB_URL}. It knows a few users, one
 * project and who can access it, and their access tokens, which rotate themselves like GitLab’s:
 * the old token stops working, and using it again revokes the whole family.
 */

/**
 * URL of the fake instance.
 */
export const FAKE_GITLAB_URL = 'https://gitlab.example';

/**
 * URL of another instance with the same users and project, e.g. one a site moves to. Its requests
 * are recorded with its origin, so they can be told from the first instance’s.
 */
export const FAKE_GITLAB_OTHER_URL = 'https://gitlab-other.example';

/**
 * An access token of the fake instance.
 * @typedef {object} FakeGitLabToken
 * @property {number} userId User it belongs to.
 * @property {string[]} scopes Scopes.
 * @property {'personal' | 'project'} kind A personal access token, e.g. a service account’s, or a
 * project access token, which rotates itself with the project’s endpoint.
 * @property {boolean} active Whether it can be used.
 * @property {string | null} expiresAt Expiry date.
 * @property {number} family Family, which rotations keep.
 */

/**
 * Install the fake instance.
 * @returns {{ state: any, addToken: (userId: number, options?: { scopes?: string[], kind?:
 * 'personal' | 'project', family?: number }) => string, addViewerProjectToken: () => string,
 * restore: () => void }} State, functions that add tokens, and a function that removes it.
 */
export const installFakeGitLab = () => {
  const state = {
    project: { id: 42, path: 'acme/web/site', defaultBranch: 'main' },
    /** Users, by ID. */
    users: new Map([
      [11, { id: 11, username: 'project_42_bot_editor', name: 'Editor bot' }],
      [12, { id: 12, username: 'project_42_bot_viewer', name: 'Viewer bot' }],
      [13, { id: 13, username: 'maintainer_bot', name: 'Maintainer bot' }],
      [21, { id: 21, username: 'ada', name: 'Ada Lovelace' }],
    ]),
    /** Access level to the project, by user ID. */
    levels: new Map([
      [11, 30],
      [12, 20],
      [13, 40],
      [21, 30],
    ]),
    /** Lowest access level that can push to the default branch, which GitLab protects. */
    pushLevel: 40,
    /**
     * Merge requests of the project, by IID.
     * @type {Map<number, { merged: boolean, headSha: string, headRef: string, baseRef: string }>}
     */
    mergeRequests: new Map(),
    /** Whether listing a project member fails, to simulate an outage. */
    projectMembersFail: false,
    /** Members of each group, by group path. */
    groups: new Map([['acme', new Set([21])]]),
    /** Groups whose members the tokens can’t see, as a project bot can’t those of a private group. */
    hiddenGroups: /** @type {Set<string>} */ (new Set()),
    /** Groups whose members GitLab fails to list, to simulate an outage. */
    failingGroups: /** @type {Set<string>} */ (new Set()),
    /** @type {Map<string, FakeGitLabToken>} */
    tokens: new Map(),
    /** Tokens that rotations have replaced, which revoke their family if used again. */
    replaced: new Set(),
    /** Families revoked after a replaced token was used again. */
    revokedFamilies: new Set(),
    /** Whether rotations fail, to simulate an outage. */
    rotationFails: false,
    /** Whether an expiry is refused, as on an instance with a shorter maximum lifetime. */
    expiryRefused: false,
    /**
     * Function run while a token is being rotated, before GitLab answers, e.g. to change something
     * meanwhile.
     * @type {(() => Promise<void>) | undefined}
     */
    whileRotating: undefined,
    /** OAuth codes, with the user who authorized the application. */
    oauthCodes: /** @type {Map<string, number>} */ (new Map()),
    /** OAuth access tokens, with their user. */
    oauthTokens: /** @type {Map<string, number>} */ (new Map()),
    /** OAuth tokens revoked. */
    revokedOAuth: /** @type {string[]} */ ([]),
    /** Requests received, as `METHOD /path`. */
    requests: /** @type {string[]} */ ([]),
  };

  let next = 1;

  /**
   * Add a token.
   * @param {number} userId User.
   * @param {object} [options] Options.
   * @param {string[]} [options.scopes] Scopes.
   * @param {'personal' | 'project'} [options.kind] Kind.
   * @param {number} [options.family] Family, for a rotated token.
   * @returns {string} Token.
   */
  const addToken = (userId, { scopes = ['api'], kind = 'personal', family = next } = {}) => {
    const token = `gl-token-${next}`;

    next += 1;
    state.tokens.set(token, { userId, scopes, kind, active: true, expiresAt: null, family });

    return token;
  };

  /**
   * Find the token of a request, if it can be used.
   * @param {Headers} headers Headers.
   * @returns {{ token: string, record: FakeGitLabToken } | null} Token.
   */
  const getToken = (headers) => {
    const token = headers.get('private-token');
    const record = token ? state.tokens.get(token) : undefined;

    return token && record?.active && !state.revokedFamilies.has(record.family)
      ? { token, record }
      : null;
  };

  /**
   * Find the user of a request: an access token’s or an OAuth token’s.
   * @param {Headers} headers Headers.
   * @returns {number | undefined} User ID.
   */
  const getUserId = (headers) => {
    const bearer = headers.get('authorization')?.replace(/^Bearer /, '');

    return bearer ? state.oauthTokens.get(bearer) : getToken(headers)?.record.userId;
  };

  /**
   * Rotate the token of a request, as GitLab does: the old one stops working at once.
   * @param {Headers} headers Headers.
   * @param {'personal' | 'project'} via Endpoint used.
   * @param {any} body Body.
   * @returns {Response} Response.
   */
  const rotate = (headers, via, body) => {
    const token = headers.get('private-token') ?? '';

    // Using a replaced token again revokes every token of its family
    if (state.replaced.has(token)) {
      state.revokedFamilies.add(/** @type {FakeGitLabToken} */ (state.tokens.get(token)).family);

      return json({ message: '401 Unauthorized' }, 401);
    }

    const current = getToken(headers);

    if (!current) {
      return json({ message: '401 Unauthorized' }, 401);
    }

    if (current.record.kind !== via) {
      return json({ message: '403 Forbidden' }, 403);
    }

    if (state.rotationFails) {
      return json({ message: 'unavailable' }, 503);
    }

    if (state.expiryRefused && body?.expires_at) {
      return json({ message: 'expires_at is beyond the maximum lifetime' }, 400);
    }

    current.record.active = false;
    state.replaced.add(token);

    const rotated = addToken(current.record.userId, {
      scopes: current.record.scopes,
      kind: current.record.kind,
      family: current.record.family,
    });

    /** @type {FakeGitLabToken} */ (state.tokens.get(rotated)).expiresAt = body?.expires_at ?? null;

    return json({ token: rotated, expires_at: body?.expires_at ?? null });
  };

  /**
   * Answer a request.
   * @param {string} method Method.
   * @param {URL} url URL.
   * @param {Headers} headers Headers.
   * @param {any} body Parsed body.
   * @returns {Response} Response.
   */
  const handle = (method, url, headers, body) => {
    const path = decodeURIComponent(url.pathname);
    const { project } = state;

    if (method === 'POST' && path === '/oauth/token') {
      return exchangeOAuthCode(state, body, 7200);
    }

    if (method === 'POST' && path === '/oauth/revoke') {
      state.revokedOAuth.push(body.token);

      return json({});
    }

    if (method === 'GET' && path === '/api/v4/personal_access_tokens/self') {
      const current = getToken(headers);

      return current
        ? json({
            active: true,
            scopes: current.record.scopes,
            expires_at: current.record.expiresAt,
            user_id: current.record.userId,
          })
        : json({ message: '401 Unauthorized' }, 401);
    }

    if (method === 'POST' && path === '/api/v4/personal_access_tokens/self/rotate') {
      return rotate(headers, 'personal', body);
    }

    if (method === 'POST' && path === `/api/v4/projects/${project.id}/access_tokens/self/rotate`) {
      return rotate(headers, 'project', body);
    }

    const userId = getUserId(headers);

    if (!userId) {
      return json({ message: '401 Unauthorized' }, 401);
    }

    if (method === 'GET' && path === '/api/v4/user') {
      const { id, username, name } = state.users.get(userId);

      return json({ id, username, name });
    }

    if (method === 'GET' && path === `/api/v4/projects/${project.path}`) {
      const level = state.levels.get(userId) ?? 0;

      return level
        ? json({
            id: project.id,
            path_with_namespace: project.path,
            default_branch: project.defaultBranch,
            permissions: { project_access: { access_level: level }, group_access: null },
          })
        : json({ message: '404 Project Not Found' }, 404);
    }

    if (
      method === 'GET' &&
      path === `/api/v4/projects/${project.id}/repository/branches/${project.defaultBranch}`
    ) {
      return json({ can_push: (state.levels.get(userId) ?? 0) >= state.pushLevel });
    }

    if (method === 'GET' && path === '/api/v4/users') {
      const username = url.searchParams.get('username');

      return json([...state.users.values()].filter((user) => user.username === username));
    }

    const mergeRequestMatch = path.match(
      /^\/api\/v4\/projects\/\d+\/merge_requests\/(\d+)(\/merge)?$/,
    );

    if (mergeRequestMatch) {
      const request = state.mergeRequests.get(Number(mergeRequestMatch[1]));

      if (!request) {
        return json({ message: '404 Not found' }, 404);
      }

      if (mergeRequestMatch[2]) {
        request.merged = true;
      }

      return json({
        state: request.merged ? 'merged' : 'opened',
        sha: request.headSha,
        source_branch: request.headRef,
        target_branch: request.baseRef,
        source_project_id: project.id,
        target_project_id: project.id,
        merge_commit_sha: request.merged ? 'merge-sha' : null,
      });
    }

    if (method === 'DELETE' && path.includes('/repository/branches/')) {
      return new Response(null, { status: 204 });
    }

    const projectMemberMatch = path.match(/^\/api\/v4\/projects\/(\d+)\/members\/all\/(\d+)$/);

    if (method === 'GET' && projectMemberMatch) {
      if (state.projectMembersFail) {
        return json({ message: 'unavailable' }, 503);
      }

      const level = state.levels.get(Number(projectMemberMatch[2]));

      return Number(projectMemberMatch[1]) === project.id && level
        ? json({ id: Number(projectMemberMatch[2]), access_level: level, state: 'active' })
        : json({ message: '404 Not found' }, 404);
    }

    const membersMatch = path.match(/^\/api\/v4\/groups\/(.+)\/members$/);

    if (method === 'GET' && membersMatch) {
      if (state.hiddenGroups.has(membersMatch[1])) {
        return json({ message: '403 Forbidden' }, 403);
      }

      if (state.failingGroups.has(membersMatch[1])) {
        return json({ message: 'unavailable' }, 503);
      }

      return state.groups.has(membersMatch[1])
        ? json([...state.groups.get(membersMatch[1])].slice(0, 1).map((id) => ({ id })))
        : json({ message: '404 Group Not Found' }, 404);
    }

    const memberMatch = path.match(/^\/api\/v4\/groups\/(.+)\/members\/all\/(\d+)$/);

    if (method === 'GET' && memberMatch) {
      if (state.hiddenGroups.has(memberMatch[1])) {
        return json({ message: '403 Forbidden' }, 403);
      }

      return state.groups.get(memberMatch[1])?.has(Number(memberMatch[2]))
        ? json({ id: Number(memberMatch[2]) })
        : json({ message: '404 Not found' }, 404);
    }

    return json({ message: `No fake for ${method} ${path}` }, 501);
  };

  const restore = installFakeFetch({
    ...twoInstances(FAKE_GITLAB_URL, FAKE_GITLAB_OTHER_URL),
    received: state.requests,
    /**
     * Answer a request, once the task to run while a token is rotated, if any, has run.
     * @param {Request} request Request.
     * @param {URL} url URL.
     * @param {any} body Parsed body.
     * @returns {Promise<Response>} Response.
     */
    handle: async (request, url, body) => {
      if (url.pathname.endsWith('/self/rotate') && state.whileRotating) {
        const task = state.whileRotating;

        // Only once, so the task can rotate too
        state.whileRotating = undefined;
        await task();
      }

      return handle(request.method, url, request.headers, body);
    },
  });

  /**
   * Add a project access token of the viewer bot, as the site’s viewer token.
   * @returns {string} Token.
   */
  const addViewerProjectToken = () =>
    addToken(12, { scopes: ['read_api', 'self_rotate'], kind: 'project' });

  return { state, addToken, addViewerProjectToken, restore };
};
