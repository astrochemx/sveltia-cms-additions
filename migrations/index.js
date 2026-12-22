/**
 * Rebuild a table with a new definition, as SQLite can’t change a column’s type, copying the rows
 * and converting the dates stored as ISO 8601 strings to milliseconds since the epoch.
 * @param {object} args Arguments.
 * @param {string} args.table Table name.
 * @param {string} args.columns Column definitions, as in `CREATE TABLE`.
 * @param {string[]} args.names Column names.
 * @param {string[]} args.dates Names of the date columns to convert.
 * @param {string[]} [args.indexes] `CREATE INDEX` statements to run again.
 * @returns {string[]} Statements.
 */
const rebuildTable = ({ table, columns, names, dates, indexes = [] }) => [
  `CREATE TABLE ${table}_new (${columns})`,
  `INSERT INTO ${table}_new (${names.join(', ')}) SELECT ${names
    .map((name) =>
      dates.includes(name) ? `CAST(ROUND(unixepoch(${name}, 'subsec') * 1000) AS INTEGER)` : name,
    )
    .join(', ')} FROM ${table}`,
  `DROP TABLE ${table}`,
  `ALTER TABLE ${table}_new RENAME TO ${table}`,
  ...indexes,
];

/**
 * Get the triggers that refuse a value encrypted with a data key older than the stored one, e.g.
 * written by a request that read the key before it was rotated.
 * @param {string} table Table name.
 * @param {string} column Name of the column with the ciphertext.
 * @returns {string[]} Statements.
 */
const getStaleWriteTriggers = (table, column) =>
  [
    ['insert', 'INSERT'],
    ['update', `UPDATE OF ${column}`],
  ].map(
    ([name, event]) =>
      `CREATE TRIGGER ${table}_stale_${name} BEFORE ${event} ON ${table} ` +
      `WHEN NEW.${column} GLOB '[0-9]*' AND ` +
      `CAST(NEW.${column} AS INTEGER) < (SELECT version FROM data_key WHERE id = 1) ` +
      "BEGIN SELECT RAISE(ABORT, 'data_key_stale'); END",
  );

/**
 * Get the trigger that applies a rotation of the data key.
 * @returns {string} Statement.
 */
const getRotationTrigger = () => {
  // The tables with a ciphertext: how a staged value’s `row_id2` is matched, and what discards a
  // value that can’t be decrypted
  const tables = [
    {
      table: 'setting',
      column: 'ciphertext',
      id: 'key',
      id2: "''",
      discard: 'DELETE FROM setting',
    },
    {
      table: 'issued_token',
      column: 'token_ciphertext',
      id: 'id',
      id2: "''",
      discard: 'DELETE FROM issued_token',
    },
    {
      table: 'provider_account',
      column: 'refresh_token_ciphertext',
      id: 'user_id',
      id2: 'provider_account.provider',
      discard:
        'UPDATE provider_account SET refresh_token_ciphertext = NULL, ' +
        'refresh_token_expires_at = NULL',
    },
    {
      table: 'auth_code',
      column: 'link_ciphertext',
      id: 'code_hash',
      id2: "''",
      discard: 'DELETE FROM auth_code',
    },
  ];

  return [
    'CREATE TRIGGER data_key_rotation_apply AFTER INSERT ON data_key_rotation BEGIN',
    // The key is still the one the values were re-encrypted from
    "SELECT RAISE(ABORT, 'data_key_rotation_conflict') WHERE NOT EXISTS (SELECT 1 FROM data_key " +
      'WHERE id = 1 AND version = NEW.from_version AND wrapped = NEW.from_wrapped);',
    // First, so the new values pass the checks for stale ones
    'UPDATE data_key SET version = NEW.version, wrapped = NEW.wrapped, ' +
      "updated_at = CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) WHERE id = 1;",
    ...tables.flatMap(({ table, column, id, id2, discard }) => {
      // The staged value for a row, while the row still holds what was re-encrypted
      const staged =
        `FROM data_key_rotation_value AS v WHERE v.rotation_id = NEW.id AND v.kind = '${table}' ` +
        `AND v.row_id = ${table}.${id} AND v.row_id2 = ${id2} ` +
        `AND v.old_ciphertext = ${table}.${column}`;

      return [
        `${discard} WHERE EXISTS (SELECT 1 ${staged} AND v.new_ciphertext IS NULL);`,
        `UPDATE ${table} SET ${column} = (SELECT v.new_ciphertext ${staged}) ` +
          `WHERE EXISTS (SELECT 1 ${staged} AND v.new_ciphertext IS NOT NULL);`,
      ];
    }),
    // A value written or changed since the values were read would be left unreadable
    ...tables.map(
      ({ table, column }) =>
        `SELECT RAISE(ABORT, 'data_key_rotation_conflict') WHERE EXISTS (SELECT 1 FROM ${table} ` +
        `WHERE ${column} IS NOT NULL AND CAST(${column} AS INTEGER) <> NEW.version);`,
    ),
    // Sessions are signed with a key derived from the old data key
    'DELETE FROM session;',
    'DELETE FROM data_key_rotation_value WHERE rotation_id = NEW.id;',
    'DELETE FROM data_key_rotation WHERE id = NEW.id;',
    'END',
  ].join(' ');
};

/**
 * SQLite migrations of a tenant’s database, which each tenant’s Durable Object applies to its own
 * storage on its first request after a deploy. Within a major version, migrations only add tables
 * and columns, so the previous release still runs against the newer schema after a rollback. The
 * exceptions are versions 7 and 9, which change the date columns and rename the GitHub accounts,
 * released before 1.0.
 *
 * The data itself has one exception too: a data key created or replaced since it was bound to the
 * site (on a new site, or by a re-key or a rotation; see `SITE_BOUND_VERSION` in
 * `../lib/core/crypto/data-key.js`) can’t be unlocked by an older release, which reports it as
 * locked. Starting over there would discard the stored secrets.
 * @import { Migration } from '../lib/types.js';
 * @type {Migration[]}
 */
export const migrations = [
  {
    version: 1,
    name: 'init',
    statements: [
      // Settings managed in the CMS. A secret setting is stored in `ciphertext`, encrypted with the
      // data key, and `value` is `NULL`
      'CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT, ciphertext TEXT, ' +
        'updated_by TEXT, updated_at TEXT NOT NULL)',
      // The data key, wrapped with a key derived from `ADMIN_SECRET`. There is only ever one row
      'CREATE TABLE data_key (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, ' +
        'wrapped TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
      'CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ' +
        'actor_id TEXT, action TEXT NOT NULL, target TEXT, meta TEXT)',
      'CREATE INDEX audit_log_at ON audit_log (at)',
    ],
  },
  {
    version: 2,
    name: 'better-auth',
    // Generated with `node scripts/print-auth-schema.js` for Better Auth 1.7.7
    statements: [
      'create table "user" ("id" text not null primary key, "name" text not null, ' +
        '"email" text not null unique, "emailVerified" integer not null, "image" text, ' +
        '"createdAt" date not null, "updatedAt" date not null, "role" text, "banned" integer, ' +
        '"banReason" text, "banExpires" date, "username" text unique, "displayUsername" text, ' +
        '"mustChangePassword" integer)',
      'create table "session" ("id" text not null primary key, "expiresAt" date not null, ' +
        '"token" text not null unique, "createdAt" date not null, "updatedAt" date not null, ' +
        '"ipAddress" text, "userAgent" text, ' +
        '"userId" text not null references "user" ("id") on delete cascade, "impersonatedBy" text)',
      'create table "account" ("id" text not null primary key, "accountId" text not null, ' +
        '"providerId" text not null, ' +
        '"userId" text not null references "user" ("id") on delete cascade, "accessToken" text, ' +
        '"refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, ' +
        '"refreshTokenExpiresAt" date, "scope" text, "password" text, ' +
        '"createdAt" date not null, "updatedAt" date not null)',
      'create table "verification" ("id" text not null primary key, ' +
        '"identifier" text not null, "value" text not null, "expiresAt" date not null, ' +
        '"createdAt" date not null, "updatedAt" date not null)',
      'create index "session_userId_idx" on "session" ("userId")',
      'create index "account_userId_idx" on "account" ("userId")',
      'create index "verification_identifier_idx" on "verification" ("identifier")',
    ],
  },
  {
    version: 3,
    name: 'github-app',
    statements: [
      // GitHub tokens handed to users, encrypted, so they can be revoked before they expire. Rows
      // are deleted once the token has expired
      'CREATE TABLE issued_token (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_id TEXT, ' +
        'kind TEXT NOT NULL, role TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, ' +
        'token_ciphertext TEXT NOT NULL, issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, ' +
        'revoke_requested_at TEXT, revoked_at TEXT)',
      'CREATE INDEX issued_token_user_id ON issued_token (user_id)',
      'CREATE INDEX issued_token_session_id ON issued_token (session_id)',
      // Short-lived records of GitHub App setup runs, which carry the `state` of the manifest and
      // installation flows
      'CREATE TABLE setup_state (state TEXT PRIMARY KEY, stage TEXT NOT NULL, repo TEXT NOT NULL, ' +
        'return_url TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL)',
    ],
  },
  {
    version: 4,
    name: 'sign-in-with-github',
    statements: [
      // The GitHub identity a user signs in with, keyed on GitHub’s immutable user ID. An admin can
      // record it before the first sign-in, from the GitHub username. The refresh token of the
      // user-to-server token is kept encrypted, so the CMS gets a new token without signing in again
      'CREATE TABLE github_account (user_id TEXT PRIMARY KEY REFERENCES "user" ("id") ' +
        'ON DELETE CASCADE, github_id TEXT NOT NULL UNIQUE, login TEXT NOT NULL, ' +
        'refresh_token_ciphertext TEXT, refresh_token_expires_at TEXT, created_at TEXT NOT NULL, ' +
        'first_signed_in_at TEXT)',
      // A sign-in through a provider in progress, from the CMS’s request to the provider’s callback
      'CREATE TABLE auth_flow (state TEXT PRIMARY KEY, provider TEXT NOT NULL, ' +
        'redirect_uri TEXT NOT NULL, client_state TEXT NOT NULL, code_challenge TEXT NOT NULL, ' +
        'link_user_id TEXT, expires_at TEXT NOT NULL)',
      // One-time codes the CMS exchanges, with the PKCE verifier, for a session
      'CREATE TABLE auth_code (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, ' +
        'code_challenge TEXT NOT NULL, redirect_uri TEXT NOT NULL, expires_at TEXT NOT NULL)',
      // Users created by a sign-up rule, who are checked against it again at every sign-in until an
      // admin adopts them
      'CREATE TABLE rule_member (user_id TEXT PRIMARY KEY REFERENCES "user" ("id") ' +
        'ON DELETE CASCADE, rule_id TEXT NOT NULL, created_at TEXT NOT NULL)',
    ],
  },
  {
    version: 5,
    name: 'comments',
    statements: [
      // Comments on entries, private to the CMS’s users. The key names the entry, not a file or a
      // branch, so every locale of an entry and every branch share one conversation. A deleted
      // user’s comments stay, without an author
      'CREATE TABLE comment (id TEXT PRIMARY KEY, entry_key TEXT NOT NULL, ' +
        'user_id TEXT REFERENCES "user" ("id") ON DELETE SET NULL, body TEXT NOT NULL, ' +
        'created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
      'CREATE INDEX comment_entry ON comment (entry_key, created_at)',
    ],
  },
  {
    version: 6,
    name: 'pending-link',
    statements: [
      // The GitHub identity and tokens of a link, encrypted, which only take effect once the code is
      // exchanged with the PKCE verifier, so a link can’t be completed by someone else’s browser
      'ALTER TABLE auth_code ADD COLUMN link_ciphertext TEXT',
    ],
  },
  {
    version: 7,
    name: 'integer-dates',
    // Dates are stored as milliseconds since the epoch rather than ISO 8601 strings, so they compare
    // and sort the same on every database. Better Auth’s tables keep its own format. Unlike the
    // others, this migration changes columns, so the releases before it can’t run against the
    // database once it has been applied
    statements: [
      ...rebuildTable({
        table: 'setting',
        columns:
          'key TEXT PRIMARY KEY, value TEXT, ciphertext TEXT, updated_by TEXT, ' +
          'updated_at INTEGER NOT NULL',
        names: ['key', 'value', 'ciphertext', 'updated_by', 'updated_at'],
        dates: ['updated_at'],
      }),
      ...rebuildTable({
        table: 'data_key',
        columns:
          'id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, ' +
          'wrapped TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL',
        names: ['id', 'version', 'wrapped', 'created_at', 'updated_at'],
        dates: ['created_at', 'updated_at'],
      }),
      ...rebuildTable({
        table: 'audit_log',
        columns:
          'id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor_id TEXT, ' +
          'action TEXT NOT NULL, target TEXT, meta TEXT',
        names: ['id', 'at', 'actor_id', 'action', 'target', 'meta'],
        dates: ['at'],
        indexes: ['CREATE INDEX audit_log_at ON audit_log (at)'],
      }),
      ...rebuildTable({
        table: 'issued_token',
        columns:
          'id TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_id TEXT, kind TEXT NOT NULL, ' +
          'role TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, token_ciphertext TEXT NOT NULL, ' +
          'issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ' +
          'revoke_requested_at INTEGER, revoked_at INTEGER',
        names: [
          'id',
          'user_id',
          'session_id',
          'kind',
          'role',
          'token_hash',
          'token_ciphertext',
          'issued_at',
          'expires_at',
          'revoke_requested_at',
          'revoked_at',
        ],
        dates: ['issued_at', 'expires_at', 'revoke_requested_at', 'revoked_at'],
        indexes: [
          'CREATE INDEX issued_token_user_id ON issued_token (user_id)',
          'CREATE INDEX issued_token_session_id ON issued_token (session_id)',
        ],
      }),
      ...rebuildTable({
        table: 'setup_state',
        columns:
          'state TEXT PRIMARY KEY, stage TEXT NOT NULL, repo TEXT NOT NULL, ' +
          'return_url TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL',
        names: ['state', 'stage', 'repo', 'return_url', 'created_at', 'expires_at'],
        dates: ['created_at', 'expires_at'],
      }),
      ...rebuildTable({
        table: 'github_account',
        columns:
          'user_id TEXT PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE, ' +
          'github_id TEXT NOT NULL UNIQUE, login TEXT NOT NULL, refresh_token_ciphertext TEXT, ' +
          'refresh_token_expires_at INTEGER, created_at INTEGER NOT NULL, ' +
          'first_signed_in_at INTEGER',
        names: [
          'user_id',
          'github_id',
          'login',
          'refresh_token_ciphertext',
          'refresh_token_expires_at',
          'created_at',
          'first_signed_in_at',
        ],
        dates: ['refresh_token_expires_at', 'created_at', 'first_signed_in_at'],
      }),
      ...rebuildTable({
        table: 'auth_flow',
        columns:
          'state TEXT PRIMARY KEY, provider TEXT NOT NULL, redirect_uri TEXT NOT NULL, ' +
          'client_state TEXT NOT NULL, code_challenge TEXT NOT NULL, link_user_id TEXT, ' +
          'expires_at INTEGER NOT NULL',
        names: [
          'state',
          'provider',
          'redirect_uri',
          'client_state',
          'code_challenge',
          'link_user_id',
          'expires_at',
        ],
        dates: ['expires_at'],
      }),
      ...rebuildTable({
        table: 'auth_code',
        columns:
          'code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, code_challenge TEXT NOT NULL, ' +
          'redirect_uri TEXT NOT NULL, expires_at INTEGER NOT NULL, link_ciphertext TEXT',
        names: [
          'code_hash',
          'user_id',
          'code_challenge',
          'redirect_uri',
          'expires_at',
          'link_ciphertext',
        ],
        dates: ['expires_at'],
      }),
      ...rebuildTable({
        table: 'rule_member',
        columns:
          'user_id TEXT PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE, ' +
          'rule_id TEXT NOT NULL, created_at INTEGER NOT NULL',
        names: ['user_id', 'rule_id', 'created_at'],
        dates: ['created_at'],
      }),
      ...rebuildTable({
        table: 'comment',
        columns:
          'id TEXT PRIMARY KEY, entry_key TEXT NOT NULL, ' +
          'user_id TEXT REFERENCES "user" ("id") ON DELETE SET NULL, body TEXT NOT NULL, ' +
          'created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL',
        names: ['id', 'entry_key', 'user_id', 'body', 'created_at', 'updated_at'],
        dates: ['created_at', 'updated_at'],
        indexes: ['CREATE INDEX comment_entry ON comment (entry_key, created_at)'],
      }),
    ],
  },
  {
    version: 8,
    name: 'locks-jobs-and-presence',
    statements: [
      // Entry locks and the tickets that open a tab’s connection, which a Durable Object used to
      // create for itself in the same storage, hence `IF NOT EXISTS`
      'CREATE TABLE IF NOT EXISTS lock (key TEXT PRIMARY KEY, user_id TEXT NOT NULL, ' +
        'name TEXT NOT NULL, since INTEGER NOT NULL, connection TEXT NOT NULL, ' +
        'orphaned_at INTEGER)',
      'CREATE TABLE IF NOT EXISTS lock_ticket (ticket TEXT PRIMARY KEY, user_id TEXT NOT NULL, ' +
        'name TEXT NOT NULL, role TEXT NOT NULL, expires_at INTEGER NOT NULL)',
      // Background jobs waiting to run, e.g. a retry of the token revocations
      'CREATE TABLE scheduled_job (name TEXT PRIMARY KEY, due_at INTEGER NOT NULL, ' +
        'attempts INTEGER NOT NULL)',
      // Who has which entries open, where each CMS tab sends a heartbeat instead of keeping a
      // connection open, i.e. without live updates
      'CREATE TABLE presence (connection TEXT PRIMARY KEY, user_id TEXT NOT NULL, ' +
        'name TEXT NOT NULL, open TEXT NOT NULL, seen_at INTEGER NOT NULL)',
    ],
  },
  {
    version: 9,
    name: 'provider-accounts',
    statements: [
      // The identities users sign in with, on any Git provider, keyed on the provider and the
      // user’s immutable ID there. One per provider and user
      'CREATE TABLE provider_account (user_id TEXT NOT NULL REFERENCES "user" ("id") ' +
        'ON DELETE CASCADE, provider TEXT NOT NULL, external_id TEXT NOT NULL, ' +
        'login TEXT NOT NULL, refresh_token_ciphertext TEXT, refresh_token_expires_at INTEGER, ' +
        'created_at INTEGER NOT NULL, first_signed_in_at INTEGER, ' +
        'PRIMARY KEY (user_id, provider), UNIQUE (provider, external_id))',
      'INSERT INTO provider_account (user_id, provider, external_id, login, ' +
        'refresh_token_ciphertext, refresh_token_expires_at, created_at, first_signed_in_at) ' +
        "SELECT user_id, 'github', github_id, login, refresh_token_ciphertext, " +
        'refresh_token_expires_at, created_at, first_signed_in_at FROM github_account',
      'DROP TABLE github_account',
    ],
  },
  {
    version: 10,
    name: 'rule-checks-and-sign-in-index',
    statements: [
      // When a member a sign-up rule let in was last found to still belong to the organization
      'ALTER TABLE rule_member ADD COLUMN checked_at INTEGER',
      // The user list’s last sign-in times, which otherwise scan the whole log
      'CREATE INDEX audit_log_actor ON audit_log (action, actor_id, at)',
    ],
  },
  {
    version: 11,
    name: 'email-codes',
    statements: [
      // The short code a link sent by email carries too, for signing in on another device, hashed,
      // and the guesses at it so far
      'ALTER TABLE auth_code ADD COLUMN otp_hash TEXT',
      'ALTER TABLE auth_code ADD COLUMN otp_attempts INTEGER NOT NULL DEFAULT 0',
      // A typed code is found by the PKCE challenge of the browser that asked for it
      'CREATE INDEX auth_code_challenge ON auth_code (code_challenge)',
    ],
  },
  {
    version: 12,
    name: 'scheduled-publishing',
    statements: [
      // Entries to publish, or delete, at a set time, one per entry: the pull request to merge,
      // pinned to the commit its branch pointed at when it was scheduled, what merging it does, and
      // how the attempts are going. The
      // version goes up on every change, so a run of the jobs can tell its row hasn’t changed
      'CREATE TABLE scheduled_publish (entry_key TEXT PRIMARY KEY, ' +
        'pull_request INTEGER NOT NULL, branch TEXT NOT NULL, head_sha TEXT NOT NULL, ' +
        'base_branch TEXT NOT NULL, action TEXT NOT NULL, merge_method TEXT NOT NULL, ' +
        'title TEXT NOT NULL, ' +
        'publish_at INTEGER NOT NULL, user_id TEXT REFERENCES "user" ("id") ON DELETE SET NULL, ' +
        'status TEXT NOT NULL, error TEXT, merge_sha TEXT, attempts INTEGER NOT NULL, ' +
        'next_attempt_at INTEGER NOT NULL, version INTEGER NOT NULL, ' +
        'created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
      'CREATE INDEX scheduled_publish_due ON scheduled_publish (status, next_attempt_at)',
    ],
  },
  {
    version: 13,
    name: 'scheduled-builds',
    statements: [
      // When to rebuild the site for an entry dated in the future, which a site builder leaves out
      // until then, one per entry, and when the deploy hook last failed for it
      'CREATE TABLE scheduled_build (entry_key TEXT PRIMARY KEY, build_at INTEGER NOT NULL, ' +
        'failed_at INTEGER, updated_at INTEGER NOT NULL)',
      'CREATE INDEX scheduled_build_at ON scheduled_build (build_at)',
    ],
  },
  {
    version: 14,
    name: 'lock-ticket-sessions',
    statements: [
      // The session a ticket was issued to, without which it can’t open a connection
      'ALTER TABLE lock_ticket ADD COLUMN session_id TEXT',
    ],
  },
  {
    version: 15,
    name: 'data-key-rotation',
    // Rotating the data key re-encrypts every value at once. Kysely on a Durable Object has no
    // interactive transactions, so the new values are staged first, and one `INSERT` into
    // `data_key_rotation` has a trigger apply them all, which SQLite does entirely or not at all.
    // Rebuilding one of the tables with a ciphertext drops its triggers, so a migration that does
    // has to create them again. A new ciphertext column needs them from a new migration, and an entry
    // in `lib/core/crypto/encrypted-columns.js`
    statements: [
      // The re-encrypted values, `new_ciphertext` being `NULL` for one that can’t be decrypted.
      // `row_id2` is the second part of a row’s key, or empty
      'CREATE TABLE data_key_rotation_value (rotation_id TEXT NOT NULL, kind TEXT NOT NULL, ' +
        'row_id TEXT NOT NULL, row_id2 TEXT NOT NULL, old_ciphertext TEXT NOT NULL, ' +
        'new_ciphertext TEXT, PRIMARY KEY (rotation_id, kind, row_id, row_id2))',
      'CREATE TABLE data_key_rotation (id TEXT PRIMARY KEY, from_version INTEGER NOT NULL, ' +
        'from_wrapped TEXT NOT NULL, version INTEGER NOT NULL, wrapped TEXT NOT NULL)',
      getRotationTrigger(),
      ...[
        ['setting', 'ciphertext'],
        ['issued_token', 'token_ciphertext'],
        ['provider_account', 'refresh_token_ciphertext'],
        ['auth_code', 'link_ciphertext'],
      ].flatMap(([table, column]) => getStaleWriteTriggers(table, column)),
    ],
  },
  {
    version: 16,
    name: 'provider-access-rejection',
    statements: [
      // When the provider refused the user’s own token or refresh token, which counts as no access
      // until they sign in with it again
      'ALTER TABLE provider_account ADD COLUMN access_rejected_at INTEGER',
    ],
  },
];

/**
 * Latest schema version.
 */
export const LATEST_SCHEMA_VERSION = migrations.at(-1)?.version ?? 0;
