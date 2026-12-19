import { changedCount, excludedSet, toCount, toNullableNumber } from './query-helpers.js';

/**
 * Storage of the rebuilds scheduled for entries dated in the future (`scheduled_build`).
 * @import { Database } from '../../types.js';
 */

/**
 * Most values bound to one statement. A Durable Object’s SQLite storage takes up to 100, so the
 * statements on many entries are split into chunks.
 */
const MAX_BOUND_VALUES = 90;

/**
 * Split a list into chunks.
 * @template T
 * @param {T[]} items Items.
 * @param {number} size Most items in a chunk.
 * @returns {T[][]} Chunks.
 */
const chunk = (items, size) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );

/**
 * A scheduled rebuild, as stored.
 * @typedef {object} BuildRow
 * @property {string} entry_key Entry key.
 * @property {number} build_at When to rebuild the site.
 * @property {number | null} [failed_at] When the deploy hook last failed for it, while it’s being
 * tried again.
 * @property {number} updated_at When it last changed.
 */

/**
 * List every scheduled rebuild, soonest first.
 * @param {Database} db Database.
 * @returns {Promise<BuildRow[]>} Rebuilds.
 */
export const listBuildRows = (db) =>
  db.selectFrom('scheduled_build').selectAll().orderBy('build_at').orderBy('entry_key').execute();

/**
 * Get which of some entries have a rebuild scheduled.
 * @param {Database} db Database.
 * @param {string[]} keys Entry keys.
 * @returns {Promise<string[]>} Keys of those that do.
 */
export const listBuildKeys = async (db, keys) =>
  (
    await Promise.all(
      chunk(keys, MAX_BOUND_VALUES).map((part) =>
        db
          .selectFrom('scheduled_build')
          .select('entry_key')
          .where('entry_key', 'in', part)
          .execute(),
      ),
    )
  )
    .flat()
    .map(({ entry_key: key }) => key);

/**
 * Count the scheduled rebuilds.
 * @param {Database} db Database.
 * @returns {Promise<number>} Count.
 */
export const countBuildRows = async (db) =>
  toCount(
    await db
      .selectFrom('scheduled_build')
      .select(({ fn }) => fn.countAll().as('count'))
      .executeTakeFirst(),
  );

/**
 * Get when the next rebuild that hasn’t been tried yet is due.
 * @param {Database} db Database.
 * @returns {Promise<number | null>} Time, if any is scheduled.
 */
export const getNextBuildAt = async (db) => {
  const row = await db
    .selectFrom('scheduled_build')
    .select(({ fn }) => fn.min('build_at').as('next'))
    .where('failed_at', 'is', null)
    .executeTakeFirst();

  return toNullableNumber(row?.next);
};

/**
 * Check whether a rebuild has come due that hasn’t been tried yet.
 * @param {Database} db Database.
 * @param {number} now Current time.
 * @returns {Promise<boolean>} Result.
 */
export const hasUntriedDueBuild = async (db, now) =>
  !!(await db
    .selectFrom('scheduled_build')
    .select('entry_key')
    .where('build_at', '<=', now)
    .where('failed_at', 'is', null)
    .limit(1)
    .executeTakeFirst());

/**
 * Record that the deploy hook failed for the rebuilds due by a given time.
 * @param {Database} db Database.
 * @param {number} now Time.
 * @returns {Promise<void>}
 */
export const markDueBuildsFailed = async (db, now) => {
  await db
    .updateTable('scheduled_build')
    .set({ failed_at: now })
    .where('build_at', '<=', now)
    .execute();
};

/**
 * Get the earliest rebuild that’s due.
 * @param {Database} db Database.
 * @param {number} now Current time.
 * @returns {Promise<number | null>} Time, if any is due.
 */
export const getEarliestDueBuildAt = async (db, now) => {
  const row = await db
    .selectFrom('scheduled_build')
    .select(({ fn }) => fn.min('build_at').as('earliest'))
    .where('build_at', '<=', now)
    .executeTakeFirst();

  return toNullableNumber(row?.earliest);
};

/**
 * Save the rebuilds of some entries, replacing any they had.
 * @param {Database} db Database.
 * @param {BuildRow[]} rows Rebuilds.
 * @returns {Promise<void>}
 */
export const putBuildRows = async (db, rows) => {
  // Four values a row. One moved since its deploy hook failed is tried afresh
  // eslint-disable-next-line no-restricted-syntax
  for (const part of chunk(rows, Math.floor(MAX_BOUND_VALUES / 4))) {
    // eslint-disable-next-line no-await-in-loop
    await db
      .insertInto('scheduled_build')
      .values(part.map((row) => ({ ...row, failed_at: null })))
      .onConflict((oc) =>
        oc
          .column('entry_key')
          .doUpdateSet((eb) => excludedSet(eb, ['build_at', 'failed_at', 'updated_at'])),
      )
      .execute();
  }
};

/**
 * Delete the rebuilds of some entries.
 * @param {Database} db Database.
 * @param {string[]} keys Entry keys.
 * @returns {Promise<number>} Number deleted.
 */
export const deleteBuildRows = async (db, keys) => {
  let deleted = 0;

  // eslint-disable-next-line no-restricted-syntax
  for (const part of chunk(keys, MAX_BOUND_VALUES)) {
    deleted += changedCount(
      // eslint-disable-next-line no-await-in-loop
      await db.deleteFrom('scheduled_build').where('entry_key', 'in', part).executeTakeFirst(),
    );
  }

  return deleted;
};

/**
 * Delete the rebuilds due by a given time, once the site has been rebuilt for them, or they have
 * been tried for long enough.
 * @param {Database} db Database.
 * @param {number} now Time.
 * @returns {Promise<void>}
 */
export const deleteDueBuildRows = async (db, now) => {
  await db.deleteFrom('scheduled_build').where('build_at', '<=', now).execute();
};
