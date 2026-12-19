import { changed, toCount, toNullableNumber } from './query-helpers.js';

/**
 * Storage of the entries scheduled to be published (`scheduled_publish`), joined with the users who
 * scheduled them.
 * @import { Database } from '../../types.js';
 */

/**
 * Where a scheduled publish stands: `pending` until it’s done, `publishing` while a run of the jobs
 * is merging the pull request, `published` once it’s merged, `failed` if it couldn’t be, and `held`
 * while the person who scheduled it may no longer publish.
 * @typedef {'pending' | 'publishing' | 'published' | 'failed' | 'held'} ScheduleStatus
 */

/**
 * What merging a scheduled pull request does: `publish` an entry, or `delete` one, as a pull
 * request that removes an entry is published to delete it.
 * @typedef {'publish' | 'delete'} ScheduleAction
 */

/**
 * A scheduled publish, as stored.
 * @typedef {object} ScheduleRow
 * @property {string} entry_key Entry key.
 * @property {number} pull_request Number of the pull request to merge.
 * @property {string} branch Its branch.
 * @property {string} head_sha Commit its branch must still point at.
 * @property {string} base_branch Branch it goes to.
 * @property {ScheduleAction} action What merging it does.
 * @property {'merge' | 'squash'} merge_method How to merge it.
 * @property {string} title Title of the merge commit.
 * @property {number} publish_at When to publish it.
 * @property {string | null} user_id Who scheduled it, or `null` once deleted.
 * @property {ScheduleStatus} status Status.
 * @property {string | null} error Error code of the last failed attempt.
 * @property {string | null} merge_sha Commit the merge made.
 * @property {number} attempts Number of attempts so far.
 * @property {number} next_attempt_at When to try next, or, while it’s being published, when the
 * run doing so is taken to have stopped, e.g. as the platform restarted.
 * @property {number} version Number of changes so far.
 * @property {number} created_at When it was first scheduled.
 * @property {number} updated_at When it last changed.
 */

/**
 * A scheduled publish with the name of the user who scheduled it, read live.
 * @typedef {ScheduleRow & { name: string | null }} ScheduleRowWithUser
 */

/**
 * Start a query of scheduled publishes joined with their users.
 * @param {Database} db Database.
 * @returns {import('kysely').SelectQueryBuilder<any, any, ScheduleRowWithUser>} Query.
 */
const selectSchedules = (db) =>
  db
    .selectFrom('scheduled_publish as s')
    .leftJoin('user as u', 'u.id', 's.user_id')
    .selectAll('s')
    .select(['u.name']);

/**
 * Get an entry’s scheduled publish.
 * @param {Database} db Database.
 * @param {string} key Entry key.
 * @returns {Promise<ScheduleRowWithUser | undefined>} Schedule.
 */
export const getScheduleRow = (db, key) =>
  selectSchedules(db).where('s.entry_key', '=', key).executeTakeFirst();

/**
 * List every scheduled publish, soonest first.
 * @param {Database} db Database.
 * @returns {Promise<ScheduleRowWithUser[]>} Schedules.
 */
export const listScheduleRows = (db) =>
  selectSchedules(db).orderBy('s.publish_at').orderBy('s.entry_key').execute();

/**
 * List the publishes due to be tried, soonest first: those pending, and those a run of the jobs
 * started but didn’t finish.
 * @param {Database} db Database.
 * @param {{ now: number, limit: number }} options Options.
 * @returns {Promise<ScheduleRowWithUser[]>} Schedules.
 */
export const listDueScheduleRows = (db, { now, limit }) =>
  selectSchedules(db)
    .where('s.status', 'in', ['pending', 'publishing'])
    .where('s.next_attempt_at', '<=', now)
    .orderBy('s.next_attempt_at')
    .limit(limit)
    .execute();

/**
 * Count the pending publishes.
 * @param {Database} db Database.
 * @returns {Promise<number>} Count.
 */
export const countPendingScheduleRows = async (db) =>
  toCount(
    await db
      .selectFrom('scheduled_publish')
      .select(({ fn }) => fn.countAll().as('count'))
      .where('status', '=', 'pending')
      .executeTakeFirst(),
  );

/**
 * Get when the next publish is due to be tried.
 * @param {Database} db Database.
 * @returns {Promise<number | null>} Time, if any is pending.
 */
export const getNextScheduleAttemptAt = async (db) => {
  const row = await db
    .selectFrom('scheduled_publish')
    .select(({ fn }) => fn.min('next_attempt_at').as('next'))
    .where('status', 'in', ['pending', 'publishing'])
    .executeTakeFirst();

  return toNullableNumber(row?.next);
};

/**
 * Save an entry’s scheduled publish, replacing any it had, unless that one is being published. A
 * replaced one keeps counting its versions, whatever `version` says.
 * @param {Database} db Database.
 * @param {ScheduleRow} row Schedule.
 * @returns {Promise<boolean>} Whether it was saved.
 */
export const putScheduleRow = async (db, row) =>
  changed(
    await db
      .insertInto('scheduled_publish')
      .values(row)
      .onConflict((oc) => {
        const { entry_key: _key, created_at: _created, version: _version, ...rest } = row;

        // Counted from the stored row, which may have changed since the caller read it
        return oc
          .column('entry_key')
          .doUpdateSet((eb) => ({
            ...rest,
            version: eb('scheduled_publish.version', '+', 1),
          }))
          .where('scheduled_publish.status', '!=', 'publishing');
      })
      .executeTakeFirst(),
  );

/**
 * Update an entry’s scheduled publish, unless it has changed since it was read, e.g. as it was
 * rescheduled while an attempt was being made.
 * @param {Database} db Database.
 * @param {Pick<ScheduleRow, 'entry_key' | 'version'>} row Schedule as it was read.
 * @param {Partial<ScheduleRow>} changes Changes.
 * @returns {Promise<boolean>} Whether it was updated.
 */
export const updateScheduleRow = async (db, { entry_key: key, version }, changes) =>
  changed(
    await db
      .updateTable('scheduled_publish')
      .set({ ...changes, version: version + 1 })
      .where('entry_key', '=', key)
      .where('version', '=', version)
      .executeTakeFirst(),
  );

/**
 * Delete an entry’s scheduled publish, unless it’s being published.
 * @param {Database} db Database.
 * @param {string} key Entry key.
 * @returns {Promise<boolean>} Whether it was deleted.
 */
export const deleteScheduleRow = async (db, key) =>
  changed(
    await db
      .deleteFrom('scheduled_publish')
      .where('entry_key', '=', key)
      .where('status', '!=', 'publishing')
      .executeTakeFirst(),
  );

/**
 * Delete the publishes that are done, or that have failed or are held, past a given age, which are
 * only kept for a while so the CMS can tell what became of them.
 * @param {Database} db Database.
 * @param {{ publishedBefore: number, failedBefore: number }} times Times they last changed before.
 * @returns {Promise<string[]>} Keys of the deleted ones.
 */
export const deleteOldScheduleRows = async (db, { publishedBefore, failedBefore }) => {
  const rows = await db
    .deleteFrom('scheduled_publish')
    .where(({ or, and, eb }) =>
      or([
        and([eb('status', '=', 'published'), eb('updated_at', '<', publishedBefore)]),
        and([eb('status', 'in', ['failed', 'held']), eb('updated_at', '<', failedBefore)]),
      ]),
    )
    .returning('entry_key')
    .execute();

  return rows.map(({ entry_key: key }) => key);
};
