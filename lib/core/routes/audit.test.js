import { beforeEach, describe, expect, test } from 'vitest';

import {
  createAdmin,
  createPrehash,
  db,
  requestJson,
  resetState,
  signIn,
} from '../../test/helpers.js';
import { insertAuditEvent } from '../store/audit.js';

import { AUDIT_PAGE_SIZE } from './audit.js';

/** @type {string} */
let adminToken;
/** @type {any} */
let admin;

/**
 * Add events to the audit log.
 * @param {number} count Number of events.
 * @returns {Promise<void>}
 */
const addEvents = async (count) => {
  for (let i = 0; i < count; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await insertAuditEvent(db, {
      action: `test.event_${i}`,
      actor_id: null,
      target: null,
      meta: null,
    });
  }
};

beforeEach(async () => {
  await resetState();

  const created = await createAdmin();

  admin = created.user;
  adminToken = await signIn('admin', created.prehash);
  await db.run('DELETE FROM audit_log');
});

describe('GET /v1/audit', () => {
  test('requires an admin', async () => {
    const prehash = createPrehash();

    await requestJson('POST', '/v1/users', {
      body: { username: 'editor', name: 'Editor', role: 'editor', prehash },
      token: adminToken,
    });

    const token = await signIn('editor', prehash);
    const response = await requestJson('GET', '/v1/audit', { token });

    expect(response.status).toBe(403);
  });

  test('lists the newest events first, with who did them and the details', async () => {
    await insertAuditEvent(db, {
      action: 'test.first',
      actor_id: admin.id,
      target: 'target-1',
      meta: JSON.stringify({ reason: 'because' }),
    });
    await insertAuditEvent(db, { action: 'test.second', actor_id: null, target: null, meta: '{' });

    const response = await requestJson('GET', '/v1/audit', { token: adminToken });
    const { events, has_more: hasMore } = await response.json();

    expect(hasMore).toBe(false);
    expect(events.map((/** @type {any} */ event) => event.action)).toEqual([
      'test.second',
      'test.first',
    ]);
    expect(events[0]).toMatchObject({ actor: null, target: null, meta: null });
    expect(events[1]).toMatchObject({
      actor: { id: admin.id, username: 'admin' },
      target: 'target-1',
      meta: { reason: 'because' },
    });
    expect(Number.isNaN(Date.parse(events[1].at))).toBe(false);
  });

  test('names the user an event happened to', async () => {
    await insertAuditEvent(db, {
      action: 'test.user',
      actor_id: null,
      target: admin.id,
      meta: null,
    });
    await insertAuditEvent(db, { action: 'test.other', actor_id: null, target: 'x', meta: null });

    const response = await requestJson('GET', '/v1/audit', { token: adminToken });
    const { events } = await response.json();

    expect(events[0]).toMatchObject({ target: 'x', target_username: null });
    expect(events[1]).toMatchObject({ target: admin.id, target_username: 'admin' });
  });

  test('pages through the log', async () => {
    await addEvents(AUDIT_PAGE_SIZE + 5);

    const first = await (await requestJson('GET', '/v1/audit', { token: adminToken })).json();

    expect(first.events).toHaveLength(AUDIT_PAGE_SIZE);
    expect(first.has_more).toBe(true);

    const last = first.events.at(-1).id;
    const second = await (
      await requestJson('GET', `/v1/audit?before=${last}`, { token: adminToken })
    ).json();

    expect(second.events).toHaveLength(5);
    expect(second.has_more).toBe(false);
    expect(second.events.every((/** @type {any} */ event) => event.id < last)).toBe(true);
  });

  test('rejects a `before` that is not an event ID', async () => {
    const response = await requestJson('GET', '/v1/audit?before=abc', { token: adminToken });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'invalid_request' } });
  });
});
