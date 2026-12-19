import { requireEditor, requireSessionUnder } from '../auth/session.js';
import { validateKey } from '../comments.js';
import { readJson } from '../http/body.js';
import { consumeUserRateLimit } from '../rate-limit.js';
import {
  assertNotPublishing,
  getScheduleNotFoundError,
  scheduleEntry,
  toPublicSchedule,
  validateScheduleRequest,
} from '../schedules.js';
import { deleteScheduleRow, getScheduleRow, listScheduleRows } from '../store/schedules.js';

import { recheckRuleMember } from './provider-auth.js';

/**
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 */

/**
 * Rate limit on scheduling, rescheduling and canceling, per user. Scheduling asks the Git provider.
 */
const WRITE_LIMIT = { limit: 30, windowSeconds: 60 };

/**
 * Register the scheduled publishing endpoints. Everyone can see what’s scheduled, while only
 * editors and admins, who can publish, can schedule. The service merges the pull request itself, so
 * someone a sign-up rule let in is checked against it again, as before they’re handed a Git token.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerScheduleRoutes = (app, platform) => {
  requireSessionUnder(app, '/v1/schedules', platform);

  /**
   * Count a write against the user’s rate limit.
   * @param {Context<AppEnv>} c Hono context.
   * @returns {Promise<void>}
   */
  const limitWrites = async (c) => {
    await consumeUserRateLimit(platform, c, 'schedules', WRITE_LIMIT);
  };

  /**
   * Tell every open CMS tab what an entry’s schedule is now.
   * @param {Context<AppEnv>} c Hono context.
   * @param {string} key Entry key.
   * @returns {Promise<void>}
   */
  const announce = async (c, key) => {
    const row = await getScheduleRow(c.get('db'), key);

    await platform.realtime?.broadcast(c.env, {
      type: 'schedule',
      key,
      schedule: row ? toPublicSchedule(row) : null,
    });
  };

  app.get('/v1/schedules', async (c) =>
    c.json({ schedules: (await listScheduleRows(c.get('db'))).map(toPublicSchedule) }),
  );

  // Schedules an entry, or reschedules it, e.g. at another time or after it was saved again
  app.put('/v1/schedules', requireEditor, async (c) => {
    const request = validateScheduleRequest(await readJson(c), Date.now());

    await limitWrites(c);
    await recheckRuleMember(c, platform, c.get('user').id);

    const schedule = await scheduleEntry(c.get('db'), {
      adminSecret: c.env.ADMIN_SECRET,
      provider: c.get('gitProvider'),
      request,
      userId: c.get('user').id,
    });

    await platform.scheduler.wakeAt(c.env, request.publishAt);
    await announce(c, request.key);

    return c.json({ schedule });
  });

  app.delete('/v1/schedules', requireEditor, async (c) => {
    const db = c.get('db');
    const key = validateKey(c.req.query('key'));

    await limitWrites(c);
    await recheckRuleMember(c, platform, c.get('user').id);

    if (!(await deleteScheduleRow(db, key))) {
      assertNotPublishing(await getScheduleRow(db, key));

      throw getScheduleNotFoundError();
    }

    await announce(c, key);

    return c.json({ deleted: true });
  });
};
