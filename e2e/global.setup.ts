// Runs before every spec: wipes the e2e schema, applies the migrations with
// the real migrate command, checks the empty state, then saves the seed data
// through the API itself.

import { execFileSync } from 'node:child_process';
import { expect, test as setup } from '@playwright/test';
import pg from 'pg';
import { report, S1, S2, secondsAgo, seedScans } from './data.ts';
import { BASE_URL, e2eDatabaseUrl, GROUNDED_TOKEN, INGEST_TOKEN, NIGHTSHIFT_TOKEN, SCHEMA } from './env.ts';

setup('wipe, migrate and seed the e2e schema', async ({ request }) => {
  const admin = new pg.Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`drop schema if exists ${SCHEMA} cascade`);
    await admin.query(`create schema ${SCHEMA}`);
  } finally {
    await admin.end();
  }

  const env = { ...process.env, DATABASE_URL: e2eDatabaseUrl() };
  expect(execFileSync('node', ['src/migrate.ts'], { env, encoding: 'utf8' })).toMatch(/^Applied: 001_init\.sql, 002_totals_and_changes\.sql/);
  expect(execFileSync('node', ['src/migrate.ts'], { env, encoding: 'utf8' }).trim()).toBe('Nothing to apply.');

  // Before anything is saved.
  const empty = await request.get('/v1/checks/pq-key-exchange/latest');
  expect(empty.status()).toBe(404);
  expect(await empty.json()).toEqual({ error: 'No scan has been saved yet.' });
  expect(await (await request.get('/v1/checks/pq-key-exchange/history')).json()).toEqual([]);
  expect(await (await request.get('/v1/checks/pq-key-exchange/changes')).json()).toEqual([]);
  const status = await (await request.get('/v1/status')).json();
  expect(status.find((p: { id: string }) => p.id === 'pq-tracker')).toMatchObject({ lastRun: null, late: true, lateSince: null });

  const newest = secondsAgo(3600);
  for (const body of seedScans(newest)) {
    const saved = await request.post('/v1/checks/pq-key-exchange/runs', { headers: { authorization: `Bearer ${INGEST_TOKEN}` }, data: body });
    expect(saved.status(), body.scannedAt).toBe(201);
  }
  const reports: Array<[string, string, object]> = [
    ['grounded', GROUNDED_TOKEN, report('refresh', secondsAgo(50 * 3600), { ok: false, note: 'one document could not be fetched' })],
    ['grounded', GROUNDED_TOKEN, report('eval', secondsAgo(3 * 3600), { commit: 'af3b1e0', url: 'https://github.com/mitthoma/grounded/actions/runs/1', costUsd: 0.4321, figures: { recallAt1: 0.973, declined: 1 } })],
    ['nightshift', NIGHTSHIFT_TOKEN, report('agent-run', secondsAgo(7 * 24 * 3600), { costUsd: 0.31 })],
  ];
  for (const [product, token, body] of reports) {
    const saved = await request.post(`/v1/products/${product}/reports`, { headers: { authorization: `Bearer ${token}` }, data: body });
    expect(saved.status(), `${product} ${JSON.stringify(body)}`).toBe(201);
  }

  const latest = await (await request.get('/v1/checks/pq-key-exchange/latest')).json();
  expect([latest.scannedAt, latest.results.length]).toEqual([newest, 4]);
  expect((await (await request.get('/v1/checks/pq-key-exchange/history')).json()).map((d: { date: string }) => d.date)).toEqual([S1, S2, newest]);
});
