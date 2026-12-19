import { beforeEach, describe, expect, test, vi } from 'vitest';

import { ADMIN_SECRET, db, getKeys, resetState } from '../test/helpers.js';

import { scheduleEntry } from './schedules.js';
import { getScheduleRow } from './store/schedules.js';

const SHA = 'a'.repeat(40);

/**
 * Create a provider whose pull requests are given.
 * @param {Record<string, any>} access Access to the pull requests.
 * @returns {any} Provider.
 */
const createProvider = (access) => ({
  label: 'Gitea',
  connect: async () => ({ usePullRequests: (/** @type {any} */ task) => task(access) }),
});

const request = {
  key: 'pull/7@main',
  pullRequest: 7,
  branch: 'cms/posts/hello',
  headSha: SHA,
  baseBranch: 'main',
  action: /** @type {const} */ ('publish'),
  mergeMethod: /** @type {const} */ ('merge'),
  title: 'Create Post “hello”',
  publishAt: Date.now() + 60 * 60 * 1000,
};

const pullRequest = {
  state: 'open',
  headSha: SHA,
  headBranch: 'cms/posts/hello',
  baseBranch: 'main',
  fromRepository: true,
  mergeSha: null,
};

beforeEach(async () => {
  await resetState();
  await getKeys();
});

describe('scheduleEntry', () => {
  test('refuses a provider that wouldn’t pin the merge to the commit', async () => {
    const provider = createProvider({
      get: vi.fn(async () => pullRequest),
      checkPinnedMerge: async () => 'Scheduled publishing needs Gitea 1.16 or later.',
    });

    await expect(
      scheduleEntry(db, { adminSecret: ADMIN_SECRET, provider, request, userId: 'u1' }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'scheduling_unsupported',
      message: 'Scheduled publishing needs Gitea 1.16 or later.',
    });
    expect(await getScheduleRow(db, request.key)).toBeUndefined();
  });

  test('schedules with one that does', async () => {
    const provider = createProvider({
      get: vi.fn(async () => pullRequest),
      checkPinnedMerge: async () => null,
    });

    await scheduleEntry(db, { adminSecret: ADMIN_SECRET, provider, request, userId: null });

    expect(await getScheduleRow(db, request.key)).toMatchObject({ status: 'pending' });
  });
});
