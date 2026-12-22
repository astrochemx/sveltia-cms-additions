import { beforeEach, describe, expect, test } from 'vitest';

import { createAdmin, db, getKeys, resetState } from '../test/helpers.js';

import { encryptValue } from './crypto/data-key.js';
import { ProviderError } from './git-provider.js';
import { getRefreshTokenAad, refreshUserToken } from './provider-accounts.js';
import {
  findProviderAccountRow,
  markAccessRejected,
  replaceProviderAccount,
  updateRefreshToken,
} from './store/provider-accounts.js';

/**
 * @import { GitProvider } from './git-provider.js';
 */

describe('refreshUserToken()', () => {
  /** @type {string} */
  let userId;

  beforeEach(async () => {
    await resetState();
    ({
      user: { id: userId },
    } = await createAdmin());

    const provider = 'gitlab';

    await replaceProviderAccount(db, { userId, provider, externalId: '1', login: 'mona' });
    await updateRefreshToken(db, provider, userId, {
      ciphertext: await encryptValue(
        await getKeys(),
        'refresh',
        getRefreshTokenAad(provider, userId),
      ),
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
  });

  /**
   * Create a provider whose refresh does what a function says.
   * @param {() => Promise<object>} refreshTokens Function that refreshes, or fails to.
   * @param {boolean} [canSignIn] Whether there’s an OAuth application.
   * @returns {GitProvider} Provider.
   */
  const createProvider = (refreshTokens, canSignIn = true) =>
    /** @type {GitProvider} */ (
      /** @type {unknown} */ ({
        id: 'gitlab',
        /**
         * Check whether people can sign in.
         * @returns {Promise<boolean>} Result.
         */
        canSignIn: async () => canSignIn,
        /**
         * Connect.
         * @returns {Promise<object>} Connection.
         */
        connect: async () => ({ signIn: { refreshTokens } }),
      })
    );

  /**
   * Get the stored account.
   * @returns {Promise<any>} Account.
   */
  const getAccount = () => findProviderAccountRow(db, 'gitlab', { userId });

  /**
   * Try to refresh the token with a provider that fails.
   * @param {number} status Status the provider responds with.
   * @param {boolean} [canSignIn] Whether there’s an OAuth application.
   * @returns {Promise<any>} Stored account.
   */
  const refreshFailingWith = async (status, canSignIn) => {
    const provider = createProvider(async () => {
      throw new ProviderError('provider_error', status, 'Failed.');
    }, canSignIn);

    await expect(refreshUserToken(db, await getKeys(), provider, userId)).resolves.toBeNull();

    return getAccount();
  };

  test.each([429, 403, 404, 500, 503])(
    'keeps the refresh token when the provider answers %i',
    async (status) => {
      await expect(refreshFailingWith(status)).resolves.toMatchObject({
        refresh_token_ciphertext: expect.any(String),
        access_rejected_at: null,
      });
    },
  );

  test.each([200, 400, 401])(
    'drops the refresh token and records the rejection when the provider answers %i',
    async (status) => {
      await expect(refreshFailingWith(status)).resolves.toMatchObject({
        refresh_token_ciphertext: null,
        access_rejected_at: expect.any(Number),
      });
    },
  );

  test('records no rejection once the OAuth application is removed', async () => {
    await expect(refreshFailingWith(401, false)).resolves.toMatchObject({
      refresh_token_ciphertext: null,
      access_rejected_at: null,
    });
  });

  test('records no rejection if the user has signed in again meanwhile', async () => {
    const provider = createProvider(async () => {
      await updateRefreshToken(db, 'gitlab', userId, {
        ciphertext: 'newer',
        expiresAt: Date.now() + 60 * 60 * 1000,
      });

      throw new ProviderError('provider_error', 400, 'Failed.');
    });

    await expect(refreshUserToken(db, await getKeys(), provider, userId)).resolves.toBeNull();
    await expect(getAccount()).resolves.toMatchObject({ access_rejected_at: null });
  });

  test('forgets a rejection once a refresh succeeds', async () => {
    const { refresh_token_ciphertext: ciphertext } = await getAccount();

    await markAccessRejected(db, 'gitlab', userId, ciphertext);
    await expect(getAccount()).resolves.toMatchObject({ access_rejected_at: expect.any(Number) });

    const provider = createProvider(async () => ({
      accessToken: 'access',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      refreshToken: 'next',
      refreshTokenExpiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    }));

    await expect(refreshUserToken(db, await getKeys(), provider, userId)).resolves.toMatchObject({
      token: 'access',
    });
    await expect(getAccount()).resolves.toMatchObject({ access_rejected_at: null });
  });
});
