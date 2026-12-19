import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { installFakeFetch, json } from '../../test/fake-fetch.js';

import { createPullRequestAccess } from './pull-requests.js';

const URL_ROOT = 'https://gitlab.example';

/** @type {string[]} */
let received;
/** @type {() => void} */
let restore;
/** @type {Record<string, () => Response>} */
let routes;
/** @type {any[]} */
let bodies;

beforeEach(() => {
  received = [];
  bodies = [];
  routes = {};
  restore = installFakeFetch({
    intercepts: [URL_ROOT],
    received,
    handle: (request, { pathname }, body) => {
      bodies.push(body);

      if (request.headers.get('private-token') !== 'editor-token') {
        return json({ message: '401 Unauthorized' }, 401);
      }

      return routes[`${request.method} ${pathname}`]?.() ?? json({ message: '404' }, 404);
    },
  });
});

afterEach(() => {
  restore();
});

const access = () =>
  createPullRequestAccess({ url: URL_ROOT, projectId: 42, token: 'editor-token' });

describe('get', () => {
  test.each([
    ['opened', 'open'],
    ['merged', 'merged'],
    ['closed', 'closed'],
    ['locked', 'open'],
  ])('reads a merge request that is %s', async (state, expected) => {
    routes['GET /api/v4/projects/42/merge_requests/7'] = () =>
      json({
        state,
        sha: 'abc',
        source_branch: 'cms/posts/hello',
        target_branch: 'main',
        source_project_id: 42,
        target_project_id: 42,
        merge_commit_sha: state === 'merged' ? 'def' : null,
      });

    await expect(access().get(7)).resolves.toEqual({
      state: expected,
      headSha: 'abc',
      headBranch: 'cms/posts/hello',
      baseBranch: 'main',
      fromRepository: true,
      mergeSha: state === 'merged' ? 'def' : null,
    });
  });

  test('tells a fork’s merge request apart, and takes a squash commit as the merge', async () => {
    routes['GET /api/v4/projects/42/merge_requests/7'] = () =>
      json({
        state: 'merged',
        sha: 'abc',
        source_branch: 'feature',
        target_branch: 'main',
        source_project_id: 43,
        target_project_id: 42,
        squash_commit_sha: 'sq',
      });

    await expect(access().get(7)).resolves.toMatchObject({ fromRepository: false, mergeSha: 'sq' });
  });

  test('returns null for a missing one, and throws for other errors', async () => {
    await expect(access().get(8)).resolves.toBeNull();

    routes['GET /api/v4/projects/42/merge_requests/9'] = () => json({ message: 'boom' }, 500);
    await expect(access().get(9)).rejects.toMatchObject({ providerStatus: 500 });
  });
});

describe('merge', () => {
  test('merges pinned to the commit, squashing with the title when asked', async () => {
    routes['PUT /api/v4/projects/42/merge_requests/7/merge'] = () => json({ state: 'merged' });

    await expect(access().merge(7, { sha: 'abc', method: 'squash', title: 'T' })).resolves.toBe(
      true,
    );
    expect(bodies.at(-1)).toEqual({ sha: 'abc', squash: true, squash_commit_message: 'T' });

    await access().merge(7, { sha: 'abc', method: 'merge', title: 'T' });
    expect(bodies.at(-1)).toEqual({ sha: 'abc', squash: false, merge_commit_message: 'T' });
  });

  test.each([405, 406, 409, 422])('takes a %i as a refusal', async (status) => {
    routes['PUT /api/v4/projects/42/merge_requests/7/merge'] = () =>
      json({ message: 'no' }, status);

    await expect(access().merge(7, { sha: 'abc', method: 'merge', title: 'T' })).resolves.toBe(
      false,
    );
  });

  test('throws for other errors', async () => {
    routes['PUT /api/v4/projects/42/merge_requests/7/merge'] = () => json({ message: 'x' }, 500);

    await expect(
      access().merge(7, { sha: 'abc', method: 'merge', title: 'T' }),
    ).rejects.toMatchObject({ providerStatus: 500 });
  });
});

describe('deleteBranch', () => {
  test('deletes a branch, encoding its slashes, and ignores one already gone', async () => {
    const encoded = encodeURIComponent('cms/posts/hello');

    routes[`DELETE /api/v4/projects/42/repository/branches/${encoded}`] = () =>
      new Response(null, { status: 204 });

    await access().deleteBranch('cms/posts/hello');
    await access().deleteBranch('gone');
    expect(received).toEqual([
      `DELETE /api/v4/projects/42/repository/branches/${encoded}`,
      'DELETE /api/v4/projects/42/repository/branches/gone',
    ]);
  });

  test('throws for other errors', async () => {
    routes['DELETE /api/v4/projects/42/repository/branches/x'] = () => json({ message: 'n' }, 403);

    await expect(access().deleteBranch('x')).rejects.toMatchObject({ providerStatus: 403 });
  });
});
