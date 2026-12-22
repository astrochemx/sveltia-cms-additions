import { Hono } from 'hono';
import { describe, expect, test, vi } from 'vitest';

import { migrations } from '../../../migrations/index.js';
import { getTestDatabase } from '../../test/helpers.js';
import { getDataKeys } from '../crypto/data-key.js';
import { rotateDataKey } from '../crypto/rotation.js';
import { migrate } from '../db/migrate.js';
import { sealIssuedToken } from '../issued-tokens.js';
import { insertToken } from '../store/tokens.js';

import { useJsonErrors } from './errors.js';

const SECRET = 'first-secret-0123456789abcdefghijklmnop';

/**
 * Answer a request whose handler does the given thing.
 * @param {() => Promise<void>} action Action.
 * @returns {Promise<Response>} Response.
 */
const answer = async (action) => {
  const app = new Hono();

  useJsonErrors(app);
  app.get('/', async (c) => {
    await action();

    return c.json({});
  });

  return app.request('/');
};

describe('useJsonErrors()', () => {
  test('asks to try again after a write with a data key replaced meanwhile', async () => {
    const db = getTestDatabase('errors');

    await migrate(db, migrations);

    const state = await getDataKeys(db, SECRET);
    const { keys } = /** @type {{ keys: import('../../types.js').DataKeys }} */ (state);
    // Sealed before the rotation, stored after it
    const sealed = await sealIssuedToken(keys, 't1', 'token');

    await rotateDataKey(db, SECRET);

    const response = await answer(() =>
      insertToken(db, {
        id: 't1',
        user_id: 'u1',
        session_id: 's1',
        kind: 'installation',
        role: 'editor',
        ...sealed,
        issued_at: Date.now(),
        expires_at: Date.now() + 60_000,
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'data_key_changed' } });
  });

  test('keeps other database errors internal', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await answer(async () => {
      throw new Error('D1_ERROR: UNIQUE constraint failed: user.id');
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'internal_error' } });
    log.mockRestore();
  });
});
