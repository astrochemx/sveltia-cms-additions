import { beforeAll, describe, expect, test } from 'vitest';

import { migrations } from '../../../migrations/index.js';
import { getTestDatabase } from '../../test/helpers.js';
import { migrate } from '../db/migrate.js';

import { ENCRYPTED_COLUMNS } from './encrypted-columns.js';

const db = getTestDatabase('encrypted-columns');

/**
 * Where a rotation stages the old and new values, which isn’t where any is stored.
 */
const STAGING_TABLE = 'data_key_rotation_value';

/**
 * Get the SQL of every trigger.
 * @returns {Promise<Map<string, string>>} SQL by trigger name.
 */
const getTriggers = async () =>
  new Map(
    (await db.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")).map(
      ({ name, sql }) => [String(name), String(sql)],
    ),
  );

/**
 * Name a column as `table.column`.
 * @param {{ table: string, column: string }} entry Table and column.
 * @returns {string} Name.
 */
const toName = ({ table, column }) => `${table}.${column}`;

beforeAll(async () => {
  await migrate(db, migrations);
});

describe('ENCRYPTED_COLUMNS', () => {
  test('lists every ciphertext column of the schema, and no other', async () => {
    const tables = await db.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 4) != '_cf_' " +
        'AND name != ?',
      [STAGING_TABLE],
    );
    const columns = await Promise.all(
      tables.map(async ({ name }) =>
        (await db.all('SELECT name FROM pragma_table_info(?)', [name]))
          .filter((column) => String(column.name).endsWith('ciphertext'))
          .map((column) => toName({ table: String(name), column: String(column.name) })),
      ),
    );

    expect(columns.flat().sort()).toEqual(ENCRYPTED_COLUMNS.map(toName).sort());
  });

  test('has at most one column per table', () => {
    const tables = ENCRYPTED_COLUMNS.map(({ table }) => table);

    expect(new Set(tables).size).toBe(tables.length);
  });

  test.each(ENCRYPTED_COLUMNS)('names the primary key of $table', async (entry) => {
    const rows = await db.all('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk', [
      entry.table,
    ]);

    expect(rows.map(({ name }) => name)).toEqual(entry.primaryKey);
  });

  test('is what stale writes are refused for', async () => {
    const triggers = await getTriggers();
    const names = [...triggers.keys()].filter((name) => /_stale_(insert|update)$/.test(name));

    expect(names.sort()).toEqual(
      ENCRYPTED_COLUMNS.flatMap(({ table }) => [
        `${table}_stale_insert`,
        `${table}_stale_update`,
      ]).sort(),
    );

    ENCRYPTED_COLUMNS.forEach(({ table, column }) => {
      const insert = triggers.get(`${table}_stale_insert`);
      const update = triggers.get(`${table}_stale_update`);

      expect(insert).toContain(`BEFORE INSERT ON ${table} WHEN NEW.${column} GLOB`);
      expect(update).toContain(`BEFORE UPDATE OF ${column} ON ${table} WHEN NEW.${column} GLOB`);
    });
  });

  test('is what a rotation applies, discards and checks', async () => {
    const sql = /** @type {string} */ ((await getTriggers()).get('data_key_rotation_apply'));
    const kinds = new Set([...sql.matchAll(/v\.kind = '(\w+)'/g)].map(([, kind]) => kind));

    expect([...kinds].sort()).toEqual(ENCRYPTED_COLUMNS.map(({ table }) => table).sort());

    ENCRYPTED_COLUMNS.forEach(({ table, column, primaryKey: [key], discard }) => {
      const discarding =
        discard === 'row'
          ? `DELETE FROM ${table}`
          : `UPDATE ${table} SET ${discard.map((name) => `${name} = NULL`).join(', ')}`;

      expect(sql).toContain(`v.row_id = ${table}.${key} `);
      expect(sql).toContain(`${discarding} WHERE EXISTS`);
      expect(sql).toContain(`UPDATE ${table} SET ${column} = (SELECT v.new_ciphertext`);
      expect(sql).toContain(`FROM ${table} WHERE ${column} IS NOT NULL AND`);
    });
  });
});
