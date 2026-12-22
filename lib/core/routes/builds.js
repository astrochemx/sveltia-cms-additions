import { requireEditor, requireSessionUnder } from '../auth/session.js';
import { applyBuildChanges, validateBuildChanges } from '../builds.js';
import { getDeployHook } from '../credentials.js';
import { readJson } from '../http/body.js';
import { consumeUserRateLimit } from '../rate-limit.js';
import { listBuildRows } from '../store/builds.js';

/**
 * @import { Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 */

/**
 * Rate limit on changing the rebuilds, per user.
 */
const WRITE_LIMIT = { limit: 60, windowSeconds: 60 };

/**
 * Largest body of a change to the rebuilds: the most changes at once, with the longest entry keys.
 */
const MAX_REQUEST_BYTES = 1024 * 1024;

/**
 * Register the scheduled rebuild endpoints, which the CMS keeps in step with the future dates of
 * its entries. Only editors and admins, who change entries, change them.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerBuildRoutes = (app, platform) => {
  requireSessionUnder(app, '/v1/builds', platform);

  app.get('/v1/builds', async (c) => {
    const db = c.get('db');
    const hook = await getDeployHook(db, c.env.ADMIN_SECRET);

    return c.json({
      builds: (await listBuildRows(db)).map((row) => ({
        key: row.entry_key,
        build_at: new Date(row.build_at).toISOString(),
      })),
      // Whether there’s a deploy hook to call, unknown while the data key is locked
      deploy_hook: hook === undefined ? null : !!hook,
    });
  });

  app.patch('/v1/builds', requireEditor, async (c) => {
    const changes = validateBuildChanges(
      await readJson(c, { maxBytes: MAX_REQUEST_BYTES }),
      Date.now(),
    );

    await consumeUserRateLimit(platform, c, 'builds', WRITE_LIMIT);

    const next = await applyBuildChanges(c.get('db'), changes);

    if (next !== null) {
      await platform.scheduler.wakeAt(c.env, next);
    }

    return c.json({ updated: changes.length });
  });
};
