// Every public read, against the seeded data.

import { expect, test } from '@playwright/test';
import { S1, S2, SEEDED_HOSTS } from './data.ts';

const READ_HEADERS = {
  'access-control-allow-origin': '*',
  'cache-control': 'public, max-age=60',
  'cdn-cache-control': 'public, max-age=300, stale-while-revalidate=300',
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
};

test('GET /health says the database answers, and is never cached', async ({ request }) => {
  const out = await request.get('/health');
  expect(out.status()).toBe(200);
  expect(await out.json()).toEqual({ ok: true });
  expect(out.headers()['cache-control']).toBe('no-store');
  expect(out.headers().etag).toBeUndefined();
});

test('GET /v1/checks lists both checks, and the scan check has the seeded runs', async ({ request }) => {
  const out = await request.get('/v1/checks');
  expect(out.headers()).toMatchObject(READ_HEADERS);
  const checks = await out.json();
  expect(checks.map((c: { id: string }) => c.id)).toEqual(['agent-access', 'pq-key-exchange']);
  const pq = checks[1];
  expect(pq).toMatchObject({ layer: expect.any(String), assetKind: 'host', title: expect.any(String), question: expect.any(String) });
  expect(pq.runs).toBeGreaterThanOrEqual(3);
  expect(Date.parse(pq.lastRun)).toBeGreaterThan(Date.parse(S2));
  expect(checks[0]).toMatchObject({ runs: 0, lastRun: null });
});

test('GET latest is the newest scan, ordered by organization name, with what each host answered', async ({ request }) => {
  const out = await request.get('/v1/checks/pq-key-exchange/latest');
  expect(out.status()).toBe(200);
  expect(out.headers()).toMatchObject(READ_HEADERS);
  const latest = await out.json();
  expect(latest.vantage).toBe('github-actions');
  expect(latest.scanner).toEqual({ node: 'v22', tool: 'e2e' });
  expect(Date.parse(latest.scannedAt)).toBeGreaterThan(Date.now() - 2 * 3600 * 1000);
  expect(latest.results).toEqual([
    { sector: 'banks', name: 'A', host: 'a.example', status: 'pq', groups: ['X25519MLKEM768'], protocol: 'TLSv1.3', refusal: null, error: null },
    { sector: 'banks', name: 'B', host: 'b.example', status: 'classical', groups: [], protocol: 'TLSv1.3', refusal: 'ERR_SSL_ALERT', error: null },
    { sector: 'banks', name: 'C', host: 'c.example', status: 'classical', groups: [], protocol: 'TLSv1.3', refusal: 'ERR_SSL_ALERT', error: null },
    { sector: 'retail', name: 'D', host: 'd.example', status: 'unreachable', groups: [], protocol: null, refusal: null, error: 'ETIMEDOUT', lastKnown: 'classical' },
  ]);
});

test('GET history has one line of totals per seeded scan, with sectors', async ({ request }) => {
  const history = await (await request.get('/v1/checks/pq-key-exchange/history')).json();
  const latest = await (await request.get('/v1/checks/pq-key-exchange/latest')).json();
  const byDate = Object.fromEntries(history.map((d: { date: string }) => [d.date, d]));
  expect(byDate[S1]).toEqual({ date: S1, total: 4, pq: 1, classical: 2, unreachable: 1, sectors: { banks: { total: 3, pq: 1 }, retail: { total: 1, pq: 0 } } });
  expect(byDate[S2]).toEqual({ date: S2, total: 4, pq: 2, classical: 2, unreachable: 0, sectors: { banks: { total: 3, pq: 2 }, retail: { total: 1, pq: 0 } } });
  expect(byDate[latest.scannedAt]).toMatchObject({ total: 4, pq: 1, classical: 2, unreachable: 1 });
  const dates = history.map((d: { date: string }) => d.date);
  expect(dates).toEqual([...dates].sort());
});

test('GET changes lists only settled answers that changed', async ({ request }) => {
  const changes = await (await request.get('/v1/checks/pq-key-exchange/changes')).json();
  const latest = await (await request.get('/v1/checks/pq-key-exchange/latest')).json();
  const seeded = changes.filter((c: { host: string }) => SEEDED_HOSTS.includes(c.host));
  expect(seeded).toEqual([
    { date: S2, sector: 'banks', name: 'A', host: 'a.example', from: 'classical', to: 'pq' },
    { date: latest.scannedAt, sector: 'banks', name: 'B', host: 'b.example', from: 'pq', to: 'classical' },
  ]);
});

test('GET a host gives everything on record for it, oldest first, in any case', async ({ request }) => {
  for (const path of ['/v1/hosts/a.example', '/v1/hosts/A.EXAMPLE']) {
    const out = await request.get(path);
    expect(out.status(), path).toBe(200);
    expect(out.headers()).toMatchObject(READ_HEADERS);
    const host = await out.json();
    expect(host).toMatchObject({ host: 'a.example', name: 'A', sector: 'banks' });
    expect(host.answers.slice(0, 3).map((a: { status: string }) => a.status)).toEqual(['classical', 'pq', 'pq']);
    expect(host.answers[1]).toEqual({ date: S2, vantage: 'github-actions', status: 'pq', groups: ['X25519MLKEM768'], protocol: 'TLSv1.3', refusal: null });
  }
});

test('GET a host that is not tracked, or is not a host name, is a 404', async ({ request }) => {
  const missing = await request.get('/v1/hosts/nobody.example');
  expect([missing.status(), await missing.json()]).toEqual([404, { error: 'That host is not tracked.' }]);
  expect(missing.headers()['cache-control']).toBe('no-store');
  for (const path of ['/v1/hosts/a_b.example', `/v1/hosts/${'a'.repeat(254)}`, "/v1/hosts/a.example';select"]) {
    const out = await request.get(path);
    expect(out.status(), path).toBe(404);
  }
});

test('GET /v1/products lists every product with its newest report of each kind', async ({ request }) => {
  const out = await request.get('/v1/products');
  expect(out.headers()).toMatchObject(READ_HEADERS);
  const products = await out.json();
  expect(products.map((p: { id: string }) => p.id)).toEqual(['agent-access-audit', 'datacentersnearme', 'grounded', 'nightshift', 'platform', 'pq-tracker']);
  const grounded = products.find((p: { id: string }) => p.id === 'grounded');
  expect(grounded).toMatchObject({ name: 'Grounded', repo: 'https://github.com/mitthoma/grounded', liveUrl: expect.stringMatching(/^https:\/\//) });
  expect(grounded.latest.map((r: { kind: string; ok: boolean }) => [r.kind, r.ok])).toEqual([['eval', true], ['refresh', false]]);
  const evalRun = grounded.latest[0];
  expect(evalRun).toMatchObject({ commit: 'af3b1e0', url: 'https://github.com/mitthoma/grounded/actions/runs/1', costUsd: 0.4321, figures: { recallAt1: 0.973, declined: 1 }, note: null });
  expect(products.find((p: { id: string }) => p.id === 'platform').latest).toEqual([]);
});

test('GET a product\'s reports, of all kinds or one, newest first', async ({ request }) => {
  const all = await (await request.get('/v1/products/grounded/reports')).json();
  const kinds = all.map((r: { kind: string }) => r.kind);
  expect(kinds.slice(-2)).toEqual(['eval', 'refresh']);
  const times = all.map((r: { ranAt: string }) => r.ranAt);
  expect(times).toEqual([...times].sort().reverse());
  const refreshes = await (await request.get('/v1/products/grounded/reports/refresh')).json();
  expect(refreshes).toEqual([expect.objectContaining({ kind: 'refresh', ok: false, note: 'one document could not be fetched' })]);
  expect(await (await request.get('/v1/products/platform/reports/anything')).json()).toEqual([]);
});

test('GET reports for no such product, or a name that cannot be one, is a 404', async ({ request }) => {
  for (const path of ['/v1/products/no-such-product/reports', '/v1/products/Grounded/reports', '/v1/products/grounded/reports/Eval']) {
    const out = await request.get(path);
    expect(out.status(), path).toBe(404);
  }
  expect(await (await request.get('/v1/products/no-such-product/reports')).json()).toEqual({ error: 'There is no such product.' });
});

test('GET /v1/status says who is late', async ({ request }) => {
  const out = await request.get('/v1/status');
  expect(out.headers()).toMatchObject(READ_HEADERS);
  const byId = Object.fromEntries((await out.json()).map((p: { id: string }) => [p.id, p]));
  expect(byId['pq-tracker']).toMatchObject({ expectedWithinHours: 36, late: false, lateSince: null });
  expect(byId.grounded).toMatchObject({ expectedWithinHours: 36, late: false });
  expect(byId['agent-access-audit']).toMatchObject({ lastRun: null, expectedWithinHours: 36, late: true, lateSince: null });
  expect(byId.nightshift).toMatchObject({ expectedWithinHours: null, late: false });
  expect(Date.parse(byId.nightshift.lastRun)).toBeLessThan(Date.now() - 6 * 24 * 3600 * 1000);
  expect(byId.datacentersnearme).toMatchObject({ lastRun: null, late: false });
});

test('unknown addresses are a 404 that is never cached', async ({ request }) => {
  for (const path of ['/', '/nowhere', '/v1', '/v2/checks', '/v1/checks/agent-access/latest', '/v1/products/grounded']) {
    const out = await request.get(path);
    expect(out.status(), path).toBe(404);
    expect(await out.json()).toEqual({ error: 'No such address.' });
    expect(out.headers()['cache-control']).toBe('no-store');
  }
});

test('a trailing slash and a query string do not change the address', async ({ request }) => {
  const plain = await (await request.get('/v1/checks')).json();
  expect(await (await request.get('/v1/checks/')).json()).toEqual(plain);
  expect(await (await request.get('/v1/checks?x=1&y=2')).json()).toEqual(plain);
  expect((await request.get('/v1/hosts/a.example/?ref=e2e')).status()).toBe(200);
});
