import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { listEndedClients } from '../../core/locks.js';
import {
  ADMIN_SECRET,
  createAdmin,
  getDefaultTenantObject,
  request,
  requestJson,
  resetState,
  signIn,
} from '../../test/helpers.js';

import { createLockSockets, SWEEP_INTERVAL } from './lock-sockets.js';

vi.mock('../../core/locks.js', async (importOriginal) => {
  const original = /** @type {typeof import('../../core/locks.js')} */ (await importOriginal());

  return {
    ...original,
    listEndedClients: vi.fn(original.listEndedClients),
    orphanLocks: vi.fn(original.orphanLocks),
  };
});

const ORIGIN = 'https://cms.example';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the sweep before a broadcast', () => {
  /**
   * Create a stand-in for a connection, which records what it receives.
   * @param {string} sessionId Session ID.
   * @returns {any} Connection.
   */
  const createSocket = (sessionId) => {
    let attachment = { connection: `c-${sessionId}`, userId: 'u', sessionId };

    return {
      received: /** @type {any[]} */ ([]),
      send(/** @type {string} */ data) {
        this.received.push(JSON.parse(data));
      },
      close: vi.fn(),
      serializeAttachment: (/** @type {any} */ value) => {
        attachment = value;
      },
      deserializeAttachment: () => attachment,
    };
  };

  /**
   * Create lock connections over stand-ins.
   * @param {any[]} connections Connections.
   * @returns {ReturnType<typeof createLockSockets>} Lock connections.
   */
  const createSockets = (connections) =>
    createLockSockets({
      ctx: /** @type {any} */ ({ getWebSockets: () => connections }),
      getDb: () => /** @type {any} */ ({}),
      wakeAt: async () => {},
      prepareStorage: async () => true,
    });

  beforeEach(() => {
    vi.mocked(listEndedClients).mockReset();
    vi.mocked(listEndedClients).mockResolvedValue([]);
  });

  test('runs at most once a minute, with one check for every connection', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    const connections = [createSocket('a'), createSocket('b')];
    const { broadcast } = createSockets(connections);

    await broadcast({ n: 1 });
    await broadcast({ n: 2 });
    vi.setSystemTime(Date.now() + SWEEP_INTERVAL - 1);
    await broadcast({ n: 3 });

    expect(listEndedClients).toHaveBeenCalledTimes(1);
    expect(vi.mocked(listEndedClients).mock.calls[0][1]).toHaveLength(2);

    vi.setSystemTime(Date.now() + 1);
    await broadcast({ n: 4 });

    expect(listEndedClients).toHaveBeenCalledTimes(2);
    expect(connections[0].received.map(({ n }) => n)).toEqual([1, 2, 3, 4]);
  });

  test('keeps the order of messages broadcast while it runs', async () => {
    const connections = [createSocket('a')];
    const { broadcast } = createSockets(connections);

    await Promise.all([broadcast({ n: 1 }), broadcast({ n: 2 })]);

    expect(connections[0].received.map(({ n }) => n)).toEqual([1, 2]);
  });

  test('sends all the same if the check fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const connections = [createSocket('a')];
    const { broadcast } = createSockets(connections);

    vi.mocked(listEndedClients).mockRejectedValue(new Error('unavailable'));
    await broadcast({ n: 1 });

    expect(connections[0].received).toEqual([{ n: 1 }]);
    expect(connections[0].close).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });
});

describe('a lock connection whose session has ended', () => {
  /** @type {WebSocket[]} */
  const opened = [];
  /** @type {string} */
  let token;
  /** @type {string} */
  let adminPrehash;
  let cases = 0;

  /**
   * Open a lock connection, and record what it receives.
   * @returns {Promise<{ messages: any[], closed: Promise<number> }>} Connection.
   */
  const connect = async () => {
    const { ticket } = await (
      await requestJson('POST', '/v1/socket/ticket', { token, origin: ORIGIN })
    ).json();

    const response = await request(`/v1/socket?ticket=${ticket}`, {
      headers: { Upgrade: 'websocket', Origin: ORIGIN },
    });

    const ws = /** @type {WebSocket} */ (response.webSocket);
    /** @type {any[]} */
    const messages = [];
    /** @type {Promise<number>} */
    const closed = new Promise((resolve) => {
      ws.addEventListener('close', ({ code }) => resolve(code));
    });

    ws.accept();
    ws.addEventListener('message', ({ data }) => {
      messages.push(JSON.parse(/** @type {string} */ (data)));
    });
    opened.push(ws);
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    return { messages, closed };
  };

  beforeEach(async () => {
    // Back to the real one
    vi.mocked(listEndedClients).mockReset();
    await resetState();

    const { prehash } = await createAdmin();

    await requestJson('POST', '/v1/setup/admin', {
      body: { username: 'admin', prehash, allow_origin: true },
      token: ADMIN_SECRET,
      origin: ORIGIN,
    });
    adminPrehash = prehash;
    token = await signIn('admin', prehash);
  });

  afterEach(() => {
    opened.splice(0).forEach((ws) => ws.close());
  });

  test.each([
    ['deleted', 'DELETE FROM session WHERE id = ?'],
    ['expired', "UPDATE session SET expiresAt = '2000-01-01T00:00:00.000Z' WHERE id = ?"],
  ])(
    'is closed at the next broadcast, and gets nothing, once the session is %s',
    async (_, sql) => {
      const idle = await connect();
      const ended = await runInDurableObject(getDefaultTenantObject(), (_instance, state) =>
        state.storage.sql.exec('SELECT id FROM session').toArray(),
      );

      // Another session of the same user, which stays
      token = await signIn('admin', adminPrehash);

      const live = await connect();

      // Past the last sweep of the instance, which the previous case may have made
      vi.useFakeTimers({ toFake: ['Date'] });
      cases += 2;
      vi.setSystemTime(Date.now() + SWEEP_INTERVAL * cases);

      await runInDurableObject(getDefaultTenantObject(), async (instance, state) => {
        ended.forEach(({ id }) => state.storage.sql.exec(sql, id));
        await /** @type {any} */ (instance).broadcast({ type: 'credentials' });
      });

      await expect(idle.closed).resolves.toBe(1008);
      expect(idle.messages.map(({ type }) => type)).toEqual(['snapshot']);
      await vi.waitFor(() =>
        expect(live.messages.map(({ type }) => type)).toEqual(['snapshot', 'credentials']),
      );
    },
  );
});
