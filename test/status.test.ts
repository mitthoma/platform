// Status, and the issue check that reads it. The database tests get their own schema each.

import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { connect, migrate } from '../src/db.ts';
import { createApi } from '../src/api.ts';
import { saveReport } from '../src/reports.ts';
import { EXPECTED_HOURS, judge, status } from '../src/status.ts';
import { saveScan } from '../src/tracker.ts';
// @ts-expect-error a plain JavaScript module with no types
import { issueBody, plan, run, titleFor } from '../scripts/stale-issues.mjs';

const URL_ = process.env.DATABASE_URL;
if (!URL_) throw new Error('Set DATABASE_URL to a Postgres database the tests may create schemas in.');

let counter = 0;
async function fresh(t: { after: (fn: () => Promise<void>) => void }): Promise<pg.Pool> {
  const schema = `s_${process.pid}_${Date.now()}_${counter++}`;
  const admin = connect(URL_);
  await admin.query(`create schema ${schema}`);
  const pool = connect(URL_, { options: `-c search_path=${schema}` });
  await migrate(pool);
  t.after(async () => { await pool.end(); await admin.query(`drop schema ${schema} cascade`); await admin.end(); });
  return pool;
}

const NOW = new Date('2026-12-18T12:00:00Z');
const hoursBefore = (date: Date, hours: number) => new Date(date.getTime() - hours * 3600 * 1000);
const scan = (at: Date) => ({ scannedAt: at.toISOString(), scanner: { node: 'v24' }, results: [{ sector: 'banks', name: 'a', host: 'a.example', status: 'pq', groups: ['X25519MLKEM768'], protocol: 'TLSv1.3', refusal: null, error: null }] });
const scanOpts = { vantage: 'github-actions', source: 'scan' as const, sectors: [{ id: 'banks', name: 'Banks' }] };

test('a run is late once more than its allowed hours have passed, and not a moment before', () => {
  const ran = hoursBefore(NOW, 36);
  assert.deepEqual(judge(ran, 36, NOW), { late: false, lateSince: null }, 'exactly 36 hours is still on time');
  assert.deepEqual(judge(hoursBefore(NOW, 36.01), 36, NOW).late, true);
  assert.deepEqual(judge(hoursBefore(NOW, 40), 36, NOW), { late: true, lateSince: '2026-12-18T08:00:00.000Z' });
  assert.deepEqual(judge(hoursBefore(NOW, 2), 36, NOW), { late: false, lateSince: null });
  assert.deepEqual(judge(null, 36, NOW), { late: true, lateSince: null }, 'expected and never seen is late');
  assert.deepEqual(judge(null, null, NOW), { late: false, lateSince: null }, 'no schedule is never late');
  assert.deepEqual(judge(hoursBefore(NOW, 1000), null, NOW), { late: false, lateSince: null });
  assert.equal(EXPECTED_HOURS['pq-tracker'], 36, 'the tracker scans daily');
});

test('status takes the newest of a product\'s reports and, for the tracker, its scans', async (t) => {
  const pool = await fresh(t);
  // The tracker's scan is 40 hours old: late.
  await saveScan(pool, scan(hoursBefore(NOW, 40)), scanOpts);
  // grounded's newest report is recent, even though an older one failed.
  await saveReport(pool, 'grounded', { kind: 'refresh', ranAt: hoursBefore(NOW, 50).toISOString(), ok: false }, NOW);
  await saveReport(pool, 'grounded', { kind: 'eval', ranAt: hoursBefore(NOW, 3).toISOString(), ok: true }, NOW);
  // nightshift has no schedule, so a week of quiet is fine.
  await saveReport(pool, 'nightshift', { kind: 'agent-run', ranAt: hoursBefore(NOW, 24 * 7).toISOString(), ok: true }, NOW);

  const byId = Object.fromEntries((await status(pool, NOW)).map((p) => [p.id, p]));
  assert.deepEqual(byId['pq-tracker'], {
    id: 'pq-tracker', name: 'Post-Quantum Tracker', repo: 'https://github.com/mitthoma/pq-tracker',
    lastRun: hoursBefore(NOW, 40).toISOString(), expectedWithinHours: 36, late: true, lateSince: hoursBefore(NOW, 4).toISOString(),
  });
  assert.deepEqual([byId.grounded.lastRun, byId.grounded.late], [hoursBefore(NOW, 3).toISOString(), false]);
  assert.deepEqual([byId.nightshift.late, byId.nightshift.expectedWithinHours], [false, null]);
  assert.deepEqual([byId['agent-access-audit'].lastRun, byId['agent-access-audit'].late], [null, true], 'scheduled and never heard from');
  assert.deepEqual([byId.datacentersnearme.late, byId.platform.late], [false, false]);

  // A newer report from the tracker counts as much as a scan.
  await pool.query(`insert into reports (product_id, kind, ran_at, ok) values ('pq-tracker', 'scan', $1, true)`, [hoursBefore(NOW, 1)]);
  assert.equal((await status(pool, NOW)).find((p) => p.id === 'pq-tracker')!.late, false);
});

test('the status route is public and cached like the other reads', async (t) => {
  const pool = await fresh(t);
  const api = createApi({ pool });
  await saveScan(pool, scan(hoursBefore(new Date(), 2)), scanOpts);
  const out = await api({ method: 'GET', path: '/v1/status', headers: {} });
  assert.equal(out.status, 200);
  assert.equal(out.headers['access-control-allow-origin'], '*');
  assert.match(out.headers['cdn-cache-control'], /max-age=300/);
  assert.ok(out.headers.etag);
  assert.equal(JSON.parse(out.body).find((p: { id: string }) => p.id === 'pq-tracker').late, false);
  // The body holds no reading of the clock, so asking again gives the same tag.
  const again = await api({ method: 'GET', path: '/v1/status', headers: { 'if-none-match': out.headers.etag } });
  assert.deepEqual([again.status, again.body], [304, '']);
});

const product = (id: string, late: boolean, extra: Record<string, unknown> = {}) => ({ id, name: id, repo: `https://github.com/mitthoma/${id}`, lastRun: '2026-12-16T08:17:00.000Z', expectedWithinHours: 36, lateSince: late ? '2026-12-17T20:17:00.000Z' : null, late, ...extra });

test('a late product gets one issue, never a second, and it is closed when the product catches up', () => {
  const late = product('pq-tracker', true);
  assert.deepEqual(plan([late, product('grounded', false)], []), { open: [late], close: [] });

  const existing = { number: 7, title: titleFor('pq-tracker'), body: issueBody(late) };
  assert.deepEqual(plan([late], [existing]), { open: [], close: [] }, 'already open: nothing new');
  // Found by its marker when someone has renamed it.
  assert.deepEqual(plan([late], [{ ...existing, title: 'tracker scan stopped?' }]).open, []);
  // Found by its title when someone has rewritten the body.
  assert.deepEqual(plan([late], [{ ...existing, body: null }]).open, []);

  const caughtUp = product('pq-tracker', false);
  assert.deepEqual(plan([caughtUp], [existing]), { open: [], close: [{ product: caughtUp, issue: existing }] });
  // Another product's issue, and unrelated issues, are left alone.
  assert.deepEqual(plan([product('grounded', false)], [existing, { number: 9, title: 'Rate-limit the public routes', body: '' }]), { open: [], close: [] });
  assert.match(issueBody(product('agent-access-audit', true, { lastRun: null, lateSince: null })), /has never sent a run/);
});

test('the issue check does nothing without the platform address, and never opens a duplicate', async () => {
  const calls: string[] = [];
  const fake = async (url: string, init: { method?: string; body?: string } = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`);
    const answer = (data: unknown) => ({ ok: true, status: 200, json: async () => data });
    if (url.endsWith('/v1/status')) return answer([product('pq-tracker', true), product('grounded', true), product('nightshift', false)]);
    if (url.includes('/issues?state=open')) return answer([{ number: 3, title: titleFor('grounded'), body: '' }, { number: 4, title: 'a pull request', pull_request: {} }]);
    if (init.method === 'POST' && url.endsWith('/issues')) return answer({ number: 11 });
    return answer({});
  };
  assert.deepEqual(await run({}, fake), { open: [], close: [] });
  assert.equal(calls.length, 0, 'no address, no calls');

  const out = await run({ PLATFORM_URL: 'https://platform.example/', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'mitthoma/platform' }, fake);
  assert.deepEqual(out.open.map((p: { id: string }) => p.id), ['pq-tracker']);
  assert.deepEqual(calls.filter((c) => c.startsWith('POST')), ['POST https://api.github.com/repos/mitthoma/platform/issues']);
  assert.ok(calls.includes('GET https://platform.example/v1/status'));
});
