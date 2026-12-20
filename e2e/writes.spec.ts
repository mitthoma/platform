// The two write addresses: tokens, checks on the body, and saving twice.
// Everything written here uses its own hosts, kinds and dates, so the seeded
// answers the read specs check are left as they were.

import { expect, test } from '@playwright/test';
import { result, scan } from './data.ts';
import { GHOST_TOKEN, GROUNDED_TOKEN, INGEST_TOKEN, LOCKED_URL, NIGHTSHIFT_TOKEN } from './env.ts';

const RUNS = '/v1/checks/pq-key-exchange/runs';
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const noStore = (headers: Record<string, string>) => {
  expect(headers['cache-control']).toBe('no-store');
  expect(headers.etag).toBeUndefined();
  expect(headers['access-control-allow-origin']).toBeUndefined();
};

test.describe('POST /v1/checks/pq-key-exchange/runs', () => {
  const body = scan('2026-11-01T00:00:00Z', [result('w1.example', 'pq', { sector: 'writes' }), result('w2.example', 'classical', { sector: 'writes' })]);

  test('without the right token nothing is saved', async ({ request }) => {
    for (const headers of [{}, bearer('wrong'), bearer(`${INGEST_TOKEN}x`), bearer(GROUNDED_TOKEN), { authorization: `Basic ${INGEST_TOKEN}` }]) {
      const out = await request.post(RUNS, { headers, data: body });
      expect(out.status(), JSON.stringify(headers)).toBe(401);
      expect(await out.json()).toEqual({ error: 'Missing or wrong token.' });
      noStore(out.headers());
    }
    expect((await request.get('/v1/hosts/w1.example')).status()).toBe(404);
  });

  // A body that is not JSON is sent as bytes: Playwright would encode a string as a JSON string.
  test('a body that is not JSON is a 400, an empty one a 413', async ({ request }) => {
    const notJson = await request.post(RUNS, { headers: { ...bearer(INGEST_TOKEN), 'content-type': 'application/json' }, data: Buffer.from('{not json') });
    expect([notJson.status(), await notJson.json()]).toEqual([400, { error: 'The body is not JSON.' }]);
    const empty = await request.post(RUNS, { headers: bearer(INGEST_TOKEN) });
    expect([empty.status(), await empty.json()]).toEqual([413, { error: 'The scan is missing or larger than 2 MB.' }]);
  });

  test('a body over 2 MB is refused before it is read in full', async ({ request }) => {
    const out = await request.post(RUNS, { headers: bearer(INGEST_TOKEN), data: 'x'.repeat(2 * 1024 * 1024 + 1) });
    expect([out.status(), await out.json()]).toEqual([413, { error: 'The request is larger than 2 MB.' }]);
    noStore(out.headers());
  });

  test('a scan that fails a check is a 422 that says what is wrong, and nothing is saved', async ({ request }) => {
    const cases: Array<[unknown, string]> = [
      [{ ...body, scannedAt: 'yesterday' }, 'scannedAt is not a date.'],
      [{ ...body, scannedAt: '2999-01-01T00:00:00Z' }, 'scannedAt is in the future.'],
      [{ ...body, results: [] }, 'A scan needs at least one result.'],
      [scan('2026-11-01T00:00:00Z', [result('w1.example', 'maybe' as 'pq')]), 'results[0]: "maybe" is not a status.'],
      [scan('2026-11-01T00:00:00Z', [result("w1.example'; drop table runs;--", 'pq')]), 'results[0]: "w1.example\'; drop table runs;--" is not a host name.'],
      [scan('2026-11-01T00:00:00Z', [result('w1.example', 'pq'), result('W1.Example', 'pq')]), 'results[1]: w1.example appears twice.'],
      [scan('2026-11-01T00:00:00Z', [result('w1.example', 'pq', { sector: 'Not A Sector' })]), 'results[0]: "Not A Sector" is not a sector id.'],
      [null, 'A scan is an object.'],
    ];
    for (const [data, error] of cases) {
      const out = await request.post(RUNS, { headers: { ...bearer(INGEST_TOKEN), 'content-type': 'application/json' }, data: JSON.stringify(data) });
      expect([out.status(), await out.json()], error).toEqual([422, { error }]);
    }
    expect((await request.get('/v1/hosts/w1.example')).status()).toBe(404);
  });

  test('a new scan is a 201, the same scan again a 200, and the scan shows up in the reads', async ({ request }) => {
    const first = await request.post(RUNS, { headers: bearer(INGEST_TOKEN), data: body });
    expect(first.status()).toBe(201);
    expect(await first.json()).toEqual({ runId: expect.any(Number), saved: true, results: 2 });
    noStore(first.headers());
    const again = await request.post(RUNS, { headers: { authorization: `bearer ${INGEST_TOKEN}` }, data: body });
    expect(again.status()).toBe(200);
    expect(await again.json()).toMatchObject({ saved: false, results: 0 });

    const host = await (await request.get('/v1/hosts/W2.example')).json();
    expect(host).toMatchObject({ host: 'w2.example', sector: 'writes', answers: [{ date: '2026-11-01T00:00:00.000Z', status: 'classical' }] });
    const history = await (await request.get('/v1/checks/pq-key-exchange/history')).json();
    expect(history).toContainEqual({ date: '2026-11-01T00:00:00.000Z', total: 2, pq: 1, classical: 1, unreachable: 0, sectors: { writes: { total: 2, pq: 1 } } });
  });

  test('an older scan that arrives late still leaves the changes right', async ({ request }) => {
    const save = (at: string, status: 'pq' | 'classical') => request.post(RUNS, { headers: bearer(INGEST_TOKEN), data: scan(at, [result('late.example', status, { sector: 'writes' })]) });
    expect((await save('2026-11-10T00:00:00Z', 'classical')).status()).toBe(201);
    expect((await save('2026-11-12T00:00:00Z', 'classical')).status()).toBe(201);
    expect((await save('2026-11-11T00:00:00Z', 'pq')).status()).toBe(201);
    const changes = (await (await request.get('/v1/checks/pq-key-exchange/changes')).json()).filter((c: { host: string }) => c.host === 'late.example');
    expect(changes.map((c: { date: string; from: string; to: string }) => `${c.date.slice(0, 10)} ${c.from}>${c.to}`)).toEqual(['2026-11-11 classical>pq', '2026-11-12 pq>classical']);
  });

  test('on a server with no scan token, saving is switched off', async ({ request }) => {
    const out = await request.post(`${LOCKED_URL}${RUNS}`, { headers: bearer(INGEST_TOKEN), data: body });
    expect([out.status(), await out.json()]).toEqual([503, { error: 'Saving scans is switched off here.' }]);
    expect((await request.get(`${LOCKED_URL}/health`)).status()).toBe(200);
  });
});

test.describe('POST /v1/products/<product>/reports', () => {
  const path = (product: string) => `/v1/products/${product}/reports`;
  const body = { kind: 'e2e-write', ranAt: '2026-12-10T08:00:00Z', ok: true, figures: { written: 1 } };

  test('needs that product\'s own token, and says nothing about the product without one', async ({ request }) => {
    const cases: Array<[string, Record<string, string>]> = [
      ['grounded', {}],
      ['grounded', bearer('wrong')],
      ['grounded', bearer(NIGHTSHIFT_TOKEN)],
      ['grounded', bearer(INGEST_TOKEN)],
      ['pq-tracker', bearer(GROUNDED_TOKEN)],
      ['no-such-product', bearer(GROUNDED_TOKEN)],
    ];
    for (const [product, headers] of cases) {
      const out = await request.post(path(product), { headers, data: body });
      expect([out.status(), await out.json()], `${product} ${JSON.stringify(headers)}`).toEqual([401, { error: 'Missing or wrong token for this product.' }]);
      noStore(out.headers());
    }
    // The scan token does not save reports, and a report token does not save scans.
    expect((await request.post(RUNS, { headers: bearer(GROUNDED_TOKEN), data: {} })).status()).toBe(401);
  });

  test('a token for a name with no product behind it gets a 404', async ({ request }) => {
    const out = await request.post(path('ghost'), { headers: bearer(GHOST_TOKEN), data: body });
    expect([out.status(), await out.json()]).toEqual([404, { error: 'There is no such product.' }]);
  });

  test('refuses an empty body, one over 16 KB, and one that is not JSON', async ({ request }) => {
    const empty = await request.post(path('grounded'), { headers: bearer(GROUNDED_TOKEN) });
    expect([empty.status(), await empty.json()]).toEqual([413, { error: 'The report is missing or larger than 16 KB.' }]);
    const big = await request.post(path('grounded'), { headers: bearer(GROUNDED_TOKEN), data: { ...body, note: 'x'.repeat(17_000) } });
    expect(big.status()).toBe(413);
    const notJson = await request.post(path('grounded'), { headers: { ...bearer(GROUNDED_TOKEN), 'content-type': 'application/json' }, data: Buffer.from('{') });
    expect([notJson.status(), await notJson.json()]).toEqual([400, { error: 'The body is not JSON.' }]);
  });

  test('a report that fails a check is a 422 that says what is wrong', async ({ request }) => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...body, kind: 'Not A Kind' }, 'kind must be a short lowercase name, like "eval".'],
      [{ ...body, ranAt: '2026-12-10' }, 'ranAt must be a UTC time like 2026-12-17T08:17:00Z.'],
      [{ ...body, ranAt: '2999-01-01T00:00:00Z' }, 'ranAt is in the future.'],
      [{ ...body, ok: 'yes' }, 'ok must be true or false.'],
      [{ ...body, commit: 'zzz' }, 'commit must be 7 to 40 hex characters.'],
      [{ ...body, url: 'http://example.com' }, 'url must be https.'],
      [{ ...body, costUsd: -1 }, 'costUsd must be a number of dollars, zero or more.'],
      [{ ...body, figures: { score: 'high' } }, 'figures.score must be a number.'],
      [{ ...body, note: 'n'.repeat(301) }, 'note is longer than 300 characters.'],
    ];
    for (const [data, error] of cases) {
      const out = await request.post(path('grounded'), { headers: bearer(GROUNDED_TOKEN), data });
      expect([out.status(), await out.json()], error).toEqual([422, { error }]);
    }
    expect(await (await request.get('/v1/products/grounded/reports/e2e-write')).json()).toEqual([]);
  });

  test('a new report is a 201, a resend a 200, and it shows up in the reads', async ({ request }) => {
    const first = await request.post(path('nightshift'), { headers: bearer(NIGHTSHIFT_TOKEN), data: body });
    expect([first.status(), await first.json()]).toEqual([201, { saved: true, product: 'nightshift', kind: 'e2e-write', ranAt: '2026-12-10T08:00:00.000Z' }]);
    noStore(first.headers());
    const again = await request.post(path('nightshift'), { headers: bearer(NIGHTSHIFT_TOKEN), data: { ...body, ok: false } });
    expect([again.status(), (await again.json()).saved]).toEqual([200, false]);
    const listed = await (await request.get('/v1/products/nightshift/reports/e2e-write')).json();
    expect(listed).toEqual([{ kind: 'e2e-write', ranAt: '2026-12-10T08:00:00.000Z', ok: true, commit: null, url: null, costUsd: null, figures: { written: 1 }, note: null }]);
  });

  test('on a server with no report tokens, nobody can write', async ({ request }) => {
    const out = await request.post(`${LOCKED_URL}${path('grounded')}`, { headers: bearer(GROUNDED_TOKEN), data: body });
    expect(out.status()).toBe(401);
  });
});

test('any other method is a 405', async ({ request }) => {
  for (const [method, target] of [['PUT', RUNS], ['PATCH', '/v1/products/grounded/reports'], ['DELETE', '/v1/checks'], ['POST', '/v1/checks'], ['POST', '/v1/products/grounded/reports/eval'], ['OPTIONS', '/health']]) {
    const out = await request.fetch(target, { method });
    expect(out.status(), `${method} ${target}`).toBe(405);
    expect(await out.json()).toEqual({ error: 'That method is not supported here.' });
  }
});
