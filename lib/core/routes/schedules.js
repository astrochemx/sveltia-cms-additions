import { auditRequest } from '../audit.js';
import { requireDataKeys } from '../auth/index.js';
import { requireEditor, requireSessionUnder } from '../auth/session.js';
import { validateKey } from '../comments.js';
import { getErrorCode } from '../git-provider.js';
import { readJson } from '../http/body.js';
import { HttpError } from '../http/errors.js';
import { createUserTokenRefresher } from '../provider-accounts.js';
import { consumeUserRateLimit } from '../rate-limit.js';
import {
  assertNotPublishing,
  checkProviderAccess,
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
 * someone a sign-up rule let in is checked against it again, as before they’re handed a Git token,
 * and someone who signs in with the provider must be able to push to the repository there.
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
   * Make sure the provider lets the user publish, if they sign in with it.
   * @param {Context<AppEnv>} c Hono context.
   * @returns {Promise<void>}
   * @throws {HttpError} If it doesn’t, or couldn’t tell.
   */
  const requireProviderAccess = async (c) => {
    const provider = c.get('gitProvider');
    const db = c.get('db');
    const userId = c.get('user').id;
    const access = await checkProviderAccess(db, provider, userId, () => requireDataKeys(c), {
      refreshUserToken: createUserTokenRefresher({
        platform,
        env: c.env,
        db,
        adminSecret: c.env.ADMIN_SECRET,
        provider,
        userId,
      }),
    });

    if (access === 'denied') {
      throw new HttpError(
        403,
        'provider_access_required',
        `You need write access to the repository on ${provider.label} to schedule publishing.`,
      );
    }

    if (access === 'unknown') {
      throw new HttpError(
        502,
        getErrorCode(provider, 'provider_error'),
        `${provider.label} couldn’t tell whether you have write access to the repository.`,
      );
    }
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

  /**
   * Record who set or canceled a schedule, which may be another editor’s, as the schedule itself is
   * forgotten in time.
   * @param {Context<AppEnv>} c Hono context.
   * @param {string} action What happened.
   * @param {ReturnType<typeof toPublicSchedule>} schedule Schedule.
   * @returns {Promise<void>}
   */
  const audit = async (c, action, schedule) => {
    const { key } = schedule;

    await auditRequest(c, {
      action,
      target: key,
      meta: {
        key,
        pull_request: schedule.pull_request,
        head_sha: schedule.head_sha,
        publish_at: schedule.publish_at,
      },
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
    await requireProviderAccess(c);

    const schedule = await scheduleEntry(c.get('db'), {
      adminSecret: c.env.ADMIN_SECRET,
      provider: c.get('gitProvider'),
      request,
      userId: c.get('user').id,
    });

    await audit(c, 'schedule.set', schedule);
    await platform.scheduler.wakeAt(c.env, request.publishAt);
    await announce(c, request.key);

    return c.json({ schedule });
  });

  app.delete('/v1/schedules', requireEditor, async (c) => {
    const db = c.get('db');
    const key = validateKey(c.req.query('key'));

    await limitWrites(c);
    await recheckRuleMember(c, platform, c.get('user').id);

    const row = await getScheduleRow(db, key);

    if (!(await deleteScheduleRow(db, key))) {
      assertNotPublishing(await getScheduleRow(db, key));

      throw getScheduleNotFoundError();
    }

    // Deleted just above, so it was there to be read, unless another request made it in between
    if (row) {
      await audit(c, 'schedule.cancel', toPublicSchedule(row));
    }

    await announce(c, key);

    return c.json({ deleted: true });
  });
};
