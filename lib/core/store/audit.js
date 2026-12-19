/**
 * Storage of the audit log (`audit_log`).
 * @import { Database } from '../../types.js';
 */

/**
 * Add an event to the audit log.
 * @param {Database} db Database.
 * @param {object} event Event.
 * @param {string} event.action What happened.
 * @param {string | null} event.actor_id ID of the user who did it.
 * @param {string | null} event.target What it happened to.
 * @param {string | null} event.meta Extra details, as JSON.
 * @returns {Promise<void>}
 */
export const insertAuditEvent = async (db, event) => {
  await db
    .insertInto('audit_log')
    .values({ at: Date.now(), ...event })
    .execute();
};

/**
 * List events of the audit log, newest first, with the user who did each, and the username
 * of a target that is a user.
 * @param {Database} db Database.
 * @param {object} options Options.
 * @param {number} options.limit Maximum number of events.
 * @param {number} [options.before] ID of an event to list the older ones of.
 * @returns {Promise<{ id: number, at: number, action: string, target: string | null, meta: string |
 * null, actorId: string | null, actorUsername: string | null, actorName: string | null,
 * targetUsername: string | null }[]>} Events.
 */
export const listAuditRows = (db, { limit, before }) => {
  let query = db
    .selectFrom('audit_log as a')
    .leftJoin('user as u', 'u.id', 'a.actor_id')
    .leftJoin('user as t', 't.id', 'a.target')
    .select([
      'a.id',
      'a.at',
      'a.action',
      'a.target',
      'a.meta',
      'a.actor_id as actorId',
      'u.username as actorUsername',
      'u.name as actorName',
      't.username as targetUsername',
    ]);

  if (before !== undefined) {
    query = query.where('a.id', '<', before);
  }

  return query.orderBy('a.id', 'desc').limit(limit).execute();
};
