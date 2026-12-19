import { describe, expect, test } from 'vitest';

import { getRetryDelay, parseDateTime } from './time.js';

describe('getRetryDelay', () => {
  test('doubles the wait from 30 seconds up to 10 minutes', () => {
    expect([0, 1, 4, 5, 100].map(getRetryDelay)).toEqual([30000, 60000, 480000, 600000, 600000]);
  });
});

describe('parseDateTime', () => {
  test('reads a date and time with a time zone', () => {
    expect(parseDateTime('2026-12-20T09:00:00.000Z')).toBe(Date.UTC(2026, 11, 20, 9));
    expect(parseDateTime('2026-12-20T09:00:00-05:00')).toBe(Date.UTC(2026, 11, 20, 14));
  });

  test.each(['2026-12-20', '2026-12-20T09:00:00', '2026-13-40T09:00:00Z', 1797757200000, null])(
    'refuses %s',
    (value) => {
      expect(parseDateTime(value)).toBeNaN();
    },
  );
});
