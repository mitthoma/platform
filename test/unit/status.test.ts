// Whether each product is late, with the database replaced.

import { describe, expect, test, vi } from 'vitest';
import { EXPECTED_HOURS, judge, status } from '../../src/status.ts';

const NOW = new Date('2026-12-18T12:00:00Z');
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3600 * 1000);

describe('judge', () => {
  test('on time up to and including the allowed hours, late a millisecond after', () => {
    expect(judge(ago(36), 36, NOW)).toEqual({ late: false, lateSince: null });
    expect(judge(new Date(ago(36).getTime() - 1), 36, NOW)).toEqual({ late: true, lateSince: new Date(NOW.getTime() - 1).toISOString() });
  });

  test('lateSince is the last run plus the allowance', () => {
    expect(judge(ago(100), 36, NOW)).toEqual({ late: true, lateSince: ago(64).toISOString() });
    expect(judge(ago(2), 1, NOW)).toEqual({ late: true, lateSince: ago(1).toISOString() });
  });

  test('a fractional allowance works', () => {
    expect(judge(ago(0.4), 0.5, NOW).late).toBe(false);
    expect(judge(ago(0.6), 0.5, NOW).late).toBe(true);
  });

  test('a run in the future is not late', () => {
    expect(judge(ago(-5), 36, NOW)).toEqual({ late: false, lateSince: null });
  });

  test('scheduled and never run is late with no date; unscheduled is never late', () => {
    expect(judge(null, 36, NOW)).toEqual({ late: true, lateSince: null });
    expect(judge(null, null, NOW)).toEqual({ late: false, lateSince: null });
    expect(judge(ago(10_000), null, NOW)).toEqual({ late: false, lateSince: null });
  });

  test('an allowance of zero hours is late as soon as any time passes', () => {
    expect(judge(NOW, 0, NOW).late).toBe(false);
    expect(judge(ago(0.001), 0, NOW).late).toBe(true);
  });
});

describe('EXPECTED_HOURS', () => {
  test('lists the three daily products at 36 hours and nothing else', () => {
    expect(EXPECTED_HOURS).toEqual({ 'pq-tracker': 36, grounded: 36, 'agent-access-audit': 36 });
  });
});

describe('status', () => {
  test('asks for every product\'s newest run, counting the tracker\'s scans', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    expect(await status({ query } as never, NOW)).toEqual([]);
    expect(query.mock.calls[0][0]).toMatch(/greatest\(/);
    expect(query.mock.calls[0][1]).toEqual(['pq-tracker', 'pq-key-exchange']);
  });

  test('judges each product by its own allowance', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        { id: 'agent-access-audit', name: 'agent-access-audit', repo: 'r1', last_run: null },
        { id: 'grounded', name: 'Grounded', repo: 'r2', last_run: ago(3) },
        { id: 'nightshift', name: 'nightshift', repo: 'r3', last_run: ago(24 * 30) },
        { id: 'pq-tracker', name: 'Post-Quantum Tracker', repo: 'r4', last_run: ago(40).toISOString() },
        { id: 'made-up', name: 'x', repo: 'r5', last_run: null },
      ],
    });
    expect(await status({ query } as never, NOW)).toEqual([
      { id: 'agent-access-audit', name: 'agent-access-audit', repo: 'r1', lastRun: null, expectedWithinHours: 36, late: true, lateSince: null },
      { id: 'grounded', name: 'Grounded', repo: 'r2', lastRun: ago(3).toISOString(), expectedWithinHours: 36, late: false, lateSince: null },
      { id: 'nightshift', name: 'nightshift', repo: 'r3', lastRun: ago(720).toISOString(), expectedWithinHours: null, late: false, lateSince: null },
      { id: 'pq-tracker', name: 'Post-Quantum Tracker', repo: 'r4', lastRun: ago(40).toISOString(), expectedWithinHours: 36, late: true, lateSince: ago(4).toISOString() },
      { id: 'made-up', name: 'x', repo: 'r5', lastRun: null, expectedWithinHours: null, late: false, lateSince: null },
    ]);
  });

  test('uses the real clock when none is given', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: 'grounded', name: 'G', repo: 'r', last_run: new Date('2000-01-01T00:00:00Z') }] });
    expect((await status({ query } as never))[0].late).toBe(true);
  });
});
