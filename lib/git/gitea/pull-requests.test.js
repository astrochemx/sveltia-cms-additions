import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { installFakeFetch, json } from '../../test/fake-fetch.js';

import { createPullRequestAccess, isPinnedMergeVersion } from './pull-requests.js';

const URL_ROOT = 'https://gitea.example';
const AUTH = 'Basic Ym90OnB3';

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

      if (request.headers.get('authorization') !== AUTH) {
        return json({ message: 'unauthorized' }, 401);
      }

      return routes[`${request.method} ${pathname}`]?.() ?? json({ message: 'not found' }, 404);
    },
  });
});

afterEach(() => {
  restore();
});

const access = () => createPullRequestAccess({ url: URL_ROOT, repository: 'org/site', auth: AUTH });

/**
 * Get a pull request as the instance returns it.
 * @param {Record<string, any>} [overrides] Values to change.
 * @returns {Record<string, any>} Pull request.
 */
const getPull = (overrides = {}) => ({
  state: 'open',
  merged: false,
  merge_commit_sha: null,
  head: { sha: 'abc', ref: 'cms/posts/hello', repo_id: 1 },
  base: { ref: 'main', repo_id: 1 },
  ...overrides,
});

describe('get', () => {
  test.each([
    [{}, 'open', null],
    [{ state: 'closed', merged: true, merge_commit_sha: 'def' }, 'merged', 'def'],
    [{ state: 'closed' }, 'closed', null],
  ])('reads a pull request: %o', async (overrides, state, mergeSha) => {
    routes['GET /api/v1/repos/org/site/pulls/7'] = () => json(getPull(overrides));

    await expect(access().get(7)).resolves.toEqual({
      state,
      headSha: 'abc',
      headBranch: 'cms/posts/hello',
      baseBranch: 'main',
      fromRepository: true,
      mergeSha,
    });
  });

  test.each([2, -1, undefined])('tells a fork’s pull request apart: repo_id %s', async (id) => {
    routes['GET /api/v1/repos/org/site/pulls/7'] = () =>
      json(getPull({ head: { sha: 'abc', ref: 'x', repo_id: id } }));

    await expect(access().get(7)).resolves.toMatchObject({ fromRepository: false });
  });

  test('returns null for a missing one, and throws for other errors', async () => {
    await expect(access().get(8)).resolves.toBeNull();

    routes['GET /api/v1/repos/org/site/pulls/9'] = () => json({ message: 'boom' }, 500);
    await expect(access().get(9)).rejects.toMatchObject({ providerStatus: 500 });
  });
});

describe('merge', () => {
  test('merges pinned to the commit', async () => {
    routes['POST /api/v1/repos/org/site/pulls/7/merge'] = () => new Response(null, { status: 200 });

    await expect(access().merge(7, { sha: 'abc', method: 'squash', title: 'T' })).resolves.toBe(
      true,
    );
    expect(bodies.at(-1)).toEqual({ Do: 'squash', MergeTitleField: 'T', head_commit_id: 'abc' });
  });

  test.each([405, 409])('takes a %i as a refusal', async (status) => {
    routes['POST /api/v1/repos/org/site/pulls/7/merge'] = () => json({ message: 'no' }, status);

    await expect(access().merge(7, { sha: 'abc', method: 'merge', title: 'T' })).resolves.toBe(
      false,
    );
  });

  test('throws for other errors', async () => {
    routes['POST /api/v1/repos/org/site/pulls/7/merge'] = () => json({ message: 'x' }, 500);

    await expect(
      access().merge(7, { sha: 'abc', method: 'merge', title: 'T' }),
    ).rejects.toMatchObject({ providerStatus: 500 });
  });
});

describe('deleteBranch', () => {
  test('deletes a branch, and ignores one already gone', async () => {
    routes['DELETE /api/v1/repos/org/site/branches/cms/posts/hello'] = () =>
      new Response(null, { status: 204 });

    await access().deleteBranch('cms/posts/hello');
    await access().deleteBranch('gone');
    expect(received).toEqual([
      'DELETE /api/v1/repos/org/site/branches/cms/posts/hello',
      'DELETE /api/v1/repos/org/site/branches/gone',
    ]);
  });

  test('throws for other errors', async () => {
    routes['DELETE /api/v1/repos/org/site/branches/x'] = () => json({ message: 'n' }, 403);

    await expect(access().deleteBranch('x')).rejects.toMatchObject({ providerStatus: 403 });
  });
});

describe('isPinnedMergeVersion', () => {
  test.each([
    ['1.16.0', true],
    ['1.22.3', true],
    ['v1.17.4', true],
    ['1.21.11-1', true],
    ['28.5.0', true],
    ['29.0.0+dev-444-gb6f232087a', true],
    ['17.0.4+gitea-1.22.0', true],
    ['development', true],
    ['1.15.11', false],
    ['1.9.0', false],
  ])('reads %s as %s', (version, expected) => {
    expect(isPinnedMergeVersion(version)).toBe(expected);
  });
});

describe('checkPinnedMerge', () => {
  test('asks the instance its version as the bot', async () => {
    routes['GET /api/v1/version'] = () => json({ version: '1.22.3' });

    await expect(access().checkPinnedMerge?.()).resolves.toBeNull();
    expect(received).toEqual(['GET /api/v1/version']);
  });

  test('says what an older instance needs', async () => {
    routes['GET /api/v1/version'] = () => json({ version: '1.15.11' });

    await expect(access().checkPinnedMerge?.()).resolves.toBe(
      'Scheduled publishing needs Gitea 1.16 or later, or Forgejo; this instance runs 1.15.11.',
    );
  });

  test('takes an instance that gives no version as one that pins merges', async () => {
    routes['GET /api/v1/version'] = () => json({});

    await expect(access().checkPinnedMerge?.()).resolves.toBeNull();
  });
});
