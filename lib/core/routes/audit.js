import { requireSessionUnder } from '../auth/session.js';
import { HttpError } from '../http/errors.js';
import { listAuditRows } from '../store/audit.js';

/**
 * @import { Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 */

/** Number of events in a page of the audit log. */
export const AUDIT_PAGE_SIZE = 50;

/**
 * Parse the details of an event, which are JSON the service wrote itself.
 * @param {string | null} meta Details as stored.
 * @returns {Record<string, any> | null} Details.
 */
const parseMeta = (meta) => {
  if (!meta) {
    return null;
  }

  try {
    return JSON.parse(meta);
  } catch {
    return null;
  }
};

/**
 * Register the endpoint that lists the audit log, which only admins can use.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerAuditRoutes = (app, platform) => {
  requireSessionUnder(app, '/v1/audit', platform, { role: 'admin' });

  // The newest events first, or those older than the event with the ID `before`
  app.get('/v1/audit', async (c) => {
    const param = c.req.query('before');
    const before = param === undefined ? undefined : Number(param);

    if (before !== undefined && !Number.isSafeInteger(before)) {
      throw new HttpError(400, 'invalid_request', 'The “before” parameter must be an event ID.');
    }

    const rows = await listAuditRows(c.get('db'), { limit: AUDIT_PAGE_SIZE + 1, before });

    return c.json({
      events: rows.slice(0, AUDIT_PAGE_SIZE).map((row) => ({
        id: row.id,
        at: new Date(row.at).toISOString(),
        actor: row.actorId
          ? { id: row.actorId, username: row.actorUsername, name: row.actorName }
          : null,
        action: row.action,
        target: row.target,
        // Only while the target is a user who still exists
        target_username: row.targetUsername,
        meta: parseMeta(row.meta),
      })),
      has_more: rows.length > AUDIT_PAGE_SIZE,
    });
  });
};
