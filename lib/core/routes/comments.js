import { auditRequest } from '../audit.js';
import { requireEditor, requireSessionUnder } from '../auth/session.js';
import { toPublicUser } from '../auth/users.js';
import {
  createComment,
  listComments,
  MAX_NEW_COMMENTS_PER_USER_PER_DAY,
  renameComments,
  requireComment,
  updateComment,
  validateBody,
  validateKey,
} from '../comments.js';
import { readJson } from '../http/body.js';
import { consumeRateLimits, consumeUserRateLimit } from '../rate-limit.js';
import {
  countCommentRows,
  countCommentsByKey,
  deleteCommentRow,
  deleteEntryCommentRows,
} from '../store/comments.js';

/**
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 */

/**
 * Rate limit on adding, editing and deleting comments, per user.
 */
const WRITE_LIMIT = { limit: 30, windowSeconds: 60 };

/**
 * Rate limit on adding comments over a day, per user.
 */
const DAILY_LIMIT = { limit: MAX_NEW_COMMENTS_PER_USER_PER_DAY, windowSeconds: 24 * 60 * 60 };

/**
 * Rate limit on moving or deleting all of an entry’s comments, per user. It’s much higher than
 * {@link WRITE_LIMIT}, as the CMS sends a request for every entry renamed or deleted at once, and
 * ignores failures. Only requests that affect comments count.
 */
const BULK_LIMIT = { limit: 300, windowSeconds: 60 };

/**
 * Register the comment endpoints. Every role can read and write comments, viewers included, while
 * moving and deleting an entry’s comments follows the entry, which only editors and admins can
 * change.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerCommentRoutes = (app, platform) => {
  requireSessionUnder(app, '/v1/comments', platform);

  /**
   * Get the user asking.
   * @param {Context<AppEnv>} c Hono context.
   * @returns {{ id: string, role: string }} User.
   */
  const getViewer = (c) => toPublicUser(c.get('user'));

  /**
   * Count a write against the user’s rate limit.
   * @param {Context<AppEnv>} c Hono context.
   * @returns {Promise<void>}
   */
  const limitWrites = async (c) => {
    await consumeUserRateLimit(platform, c, 'comments', WRITE_LIMIT);
  };

  /**
   * Move or delete all of an entry’s comments, counting the request against the rate limit only if
   * any are affected. It’s counted before anything is changed, so parallel requests can’t go over
   * the limit, and taken back if nothing was.
   * @param {Context<AppEnv>} c Hono context.
   * @param {string} key Entry key.
   * @param {() => Promise<number>} change Make the change, and get the number of comments affected.
   * @returns {Promise<number>} Number of comments affected.
   * @throws {HttpError} If the limit is reached, or the change fails.
   */
  const changeAll = async (c, key, change) => {
    // Nothing to change, so nothing to count
    if (!(await countCommentRows(c.get('db'), key))) {
      return 0;
    }

    const { refund } = await consumeUserRateLimit(platform, c, 'comments-bulk', BULK_LIMIT);
    let count = 0;

    try {
      count = await change();
    } finally {
      if (!count) {
        await refund();
      }
    }

    return count;
  };

  /**
   * Tell every open CMS tab how many comments an entry has now, so an open panel can reload and a
   * badge can update.
   * @param {Context<AppEnv>} c Hono context.
   * @param {string} key Entry key.
   * @returns {Promise<void>}
   */
  const announce = async (c, key) => {
    await platform.realtime?.broadcast(c.env, {
      type: 'comments',
      key,
      count: await countCommentRows(c.get('db'), key),
    });
  };

  app.get('/v1/comments', async (c) =>
    c.json(
      await listComments(
        c.get('db'),
        validateKey(c.req.query('key')),
        getViewer(c),
        c.req.query('before'),
      ),
    ),
  );

  app.get('/v1/comments/counts', async (c) =>
    c.json({ counts: await countCommentsByKey(c.get('db')) }),
  );

  app.post('/v1/comments', async (c) => {
    const body = await readJson(c);
    const key = validateKey(body.key);
    const text = validateBody(body.body);

    const viewer = getViewer(c);
    const dailyKey = `comments-daily:user:${viewer.id}`;

    const { refund } = await consumeRateLimits(platform, c.env, [
      { key: dailyKey, ...DAILY_LIMIT },
      { key: `comments:user:${viewer.id}`, ...WRITE_LIMIT },
    ]);

    let comment;

    try {
      comment = await createComment(c.get('db'), { key, body: text, viewer });
    } catch (error) {
      // A comment that wasn’t added doesn’t count against the day
      await refund([dailyKey]);
      throw error;
    }

    await announce(c, key);

    return c.json({ comment }, 201);
  });

  app.patch('/v1/comments/:id', async (c) => {
    const db = c.get('db');
    const viewer = getViewer(c);
    const text = validateBody((await readJson(c)).body);
    const row = await requireComment(db, c.req.param('id'), viewer, 'edit');

    await limitWrites(c);

    const comment = await updateComment(db, row.id, text, viewer);

    await announce(c, row.entry_key);

    return c.json({ comment });
  });

  app.delete('/v1/comments/:id', async (c) => {
    const db = c.get('db');
    const viewer = getViewer(c);
    const row = await requireComment(db, c.req.param('id'), viewer, 'delete');

    await limitWrites(c);
    await deleteCommentRow(db, row.id);

    // An admin removing someone else’s comment is recorded
    if (row.user_id !== viewer.id) {
      await auditRequest(c, {
        action: 'comment.delete',
        target: row.user_id,
        meta: { key: row.entry_key },
      });
    }

    await announce(c, row.entry_key);

    return c.json({ deleted: true });
  });

  // After an entry’s slug or file name has changed, its comments follow it
  app.post('/v1/comments/rename', requireEditor, async (c) => {
    const db = c.get('db');
    const body = await readJson(c);
    const from = validateKey(body.from);
    const to = validateKey(body.to);

    // Nothing is moved by renaming an entry to itself
    if (from === to) {
      return c.json({ moved: await countCommentRows(db, from) });
    }

    const moved = await changeAll(c, from, () => renameComments(db, from, to));

    // An entry without comments leaves nothing worth recording or announcing
    if (moved) {
      await auditRequest(c, {
        action: 'comment.rename',
        target: from,
        meta: { from, to, count: moved },
      });
      await announce(c, from);
      await announce(c, to);
    }

    return c.json({ moved });
  });

  // After an entry has been deleted, or a draft that was never published discarded
  app.delete('/v1/comments', requireEditor, async (c) => {
    const key = validateKey(c.req.query('key'));
    const count = await changeAll(c, key, () => deleteEntryCommentRows(c.get('db'), key));

    // An entry without comments leaves nothing worth recording or announcing
    if (count) {
      await auditRequest(c, { action: 'comment.delete_all', target: key, meta: { key, count } });
      await announce(c, key);
    }

    return c.json({ deleted: true });
  });
};
