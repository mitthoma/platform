// The API's routing, checks and headers, with the database work replaced.
// What the queries return is covered by the tests that use a real Postgres.

import { beforeEach, describe, expect, test, vi } from 'vitest';

const tracker = vi.hoisted(() => ({
  latestScan: vi.fn(),
  history: vi.fn(),
  changes: vi.fn(),
  hostHistory: vi.fn(),
  saveScan: vi.fn(),
}));
const reportsMod = vi.hoisted(() => ({
  products: vi.fn(),
  reports: vi.fn(),
  saveReport: vi.fn(),
  productExists: vi.fn(),
}));
const statusMod = vi.hoisted(() => ({ status: vi.fn() }));

vi.mock('../../src/tracker.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), ...tracker }));
vi.mock('../../src/reports.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), ...reportsMod }));
vi.mock('../../src/status.ts', () => statusMod);

const { createApi, sameTag } = await import('../../src/api.ts');
type Api = ReturnType<typeof createApi>;

const INGEST = 'i'.repeat(32);
const GROUNDED = 'g'.repeat(32);
const GHOST = 'h'.repeat(32);
const tokens = new Map([
  ['grounded', GROUNDED],
  ['ghost', GHOST],
  ['Bad', 'b'.repeat(32)],
]);

let query: ReturnType<typeof vi.fn>;
let api: Api;

beforeEach(() => {
  for (const fn of [...Object.values(tracker), ...Object.values(reportsMod), ...Object.values(statusMod)]) fn.mockReset();
  query = vi.fn().mockResolvedValue({ rows: [] });
  api = createApi({ pool: { query } as never, ingestToken: INGEST, reportTokens: tokens });
});

const get = (path: string, headers: Record<string, string> = {}, method = 'GET') => api({ method, path, headers });
const json = (out: { body: string }) => JSON.parse(out.body);
const postScan = (body: string | undefined, authorization?: string, target: Api = api) =>
  target({ method: 'POST', path: '/v1/checks/pq-key-exchange/runs', headers: authorization ? { authorization } : {}, body });
const postReport = (product: string, body: string | undefined, authorization?: string) =>
  api({ method: 'POST', path: `/v1/products/${product}/reports`, headers: authorization ? { authorization } : {}, body });

const READ = {
  'access-control-allow-origin': '*',
  'cache-control': 'public, max-age=60',
  'cdn-cache-control': 'public, max-age=300, stale-while-revalidate=300',
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
};

function expectRead(out: { status: number; headers: Record<string, string> }) {
  expect(out.status).toBe(200);
  expect(out.headers).toMatchObject(READ);
  expect(out.headers.etag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
}

function expectNotKept(out: { headers: Record<string, string> }) {
  expect(out.headers['cache-control']).toBe('no-store');
  expect(out.headers['cdn-cache-control']).toBeUndefined();
  expect(out.headers.etag).toBeUndefined();
  expect(out.headers['access-control-allow-origin']).toBeUndefined();
  expect(out.headers['x-content-type-options']).toBe('nosniff');
}

describe('sameTag', () => {
  const tag = '"abc"';
  test.each([
    [undefined, false],
    ['', false],
    ['"abc"', true],
    ['W/"abc"', true],
    ['  "abc"  ', true],
    ['"other", W/"abc"', true],
    ['"other","abc"', true],
    ['*', true],
    [' * ', true],
    ['"other"', false],
    ['abc', false],
    ['W/"abcd"', false],
  ])('If-None-Match %j against "abc" is %s', (sent, expected) => {
    expect(sameTag(sent, tag)).toBe(expected);
  });
});

describe('reads', () => {
  test('/health asks the database a trivial question and is never kept', async () => {
    const out = await get('/health');
    expect(out.status).toBe(200);
    expect(json(out)).toEqual({ ok: true });
    expect(query).toHaveBeenCalledWith('select 1');
    expectNotKept(out);
  });

  test('/v1/checks lists the checks with their run counts', async () => {
    query.mockResolvedValue({ rows: [{ id: 'pq-key-exchange', runs: 3 }] });
    const out = await get('/v1/checks');
    expectRead(out);
    expect(json(out)).toEqual([{ id: 'pq-key-exchange', runs: 3 }]);
    expect(query.mock.calls[0][0]).toMatch(/from checks c order by c.id/);
  });

  test('the latest scan, or a 404 before there is one', async () => {
    tracker.latestScan.mockResolvedValueOnce(null);
    const none = await get('/v1/checks/pq-key-exchange/latest');
    expect([none.status, json(none)]).toEqual([404, { error: 'No scan has been saved yet.' }]);
    expectNotKept(none);

    tracker.latestScan.mockResolvedValueOnce({ scannedAt: '2026-12-01T00:00:00.000Z', results: [] });
    const out = await get('/v1/checks/pq-key-exchange/latest');
    expectRead(out);
    expect(json(out).scannedAt).toBe('2026-12-01T00:00:00.000Z');
  });

  test('history and changes come from the stored tables', async () => {
    tracker.history.mockResolvedValue([{ date: 'd', total: 1 }]);
    tracker.changes.mockResolvedValue([{ host: 'a.example' }]);
    const h = await get('/v1/checks/pq-key-exchange/history');
    const c = await get('/v1/checks/pq-key-exchange/changes');
    expectRead(h);
    expectRead(c);
    expect(json(h)).toEqual([{ date: 'd', total: 1 }]);
    expect(json(c)).toEqual([{ host: 'a.example' }]);
  });

  test('an unknown check has no routes', async () => {
    for (const path of ['/v1/checks/agent-access/latest', '/v1/checks/pq-key-exchange', '/v1/checks/pq-key-exchange/other']) {
      expect((await get(path)).status, path).toBe(404);
    }
    expect(tracker.latestScan).not.toHaveBeenCalled();
  });

  test('a host is looked up only when its name is made of host characters', async () => {
    tracker.hostHistory.mockResolvedValueOnce({ host: 'a.example', answers: [] });
    expectRead(await get('/v1/hosts/a.example'));
    expect(tracker.hostHistory).toHaveBeenCalledWith(expect.anything(), 'a.example');

    tracker.hostHistory.mockResolvedValueOnce(null);
    const missing = await get('/v1/hosts/nobody.example');
    expect([missing.status, json(missing)]).toEqual([404, { error: 'That host is not tracked.' }]);

    tracker.hostHistory.mockClear();
    for (const bad of ["a.example';select", 'a_b.example', 'a.example/x', `${'a'.repeat(254)}`, '']) {
      expect((await get(`/v1/hosts/${bad}`)).status, bad).toBe(404);
    }
    expect(tracker.hostHistory).not.toHaveBeenCalled();
    tracker.hostHistory.mockResolvedValueOnce(null);
    await get(`/v1/hosts/${'a'.repeat(253)}`);
    expect(tracker.hostHistory).toHaveBeenCalledTimes(1);
  });

  test('/v1/products and /v1/status', async () => {
    reportsMod.products.mockResolvedValue([{ id: 'grounded', latest: [] }]);
    statusMod.status.mockResolvedValue([{ id: 'grounded', late: false }]);
    const p = await get('/v1/products');
    const s = await get('/v1/status');
    expectRead(p);
    expectRead(s);
    expect(json(p)).toEqual([{ id: 'grounded', latest: [] }]);
    expect(json(s)).toEqual([{ id: 'grounded', late: false }]);
  });

  test('a product\'s reports, of every kind or one, and a 404 for no such product', async () => {
    reportsMod.reports.mockResolvedValue([{ kind: 'eval' }]);
    expectRead(await get('/v1/products/grounded/reports'));
    expect(reportsMod.reports).toHaveBeenLastCalledWith(expect.anything(), 'grounded', undefined);
    expectRead(await get('/v1/products/grounded/reports/eval'));
    expect(reportsMod.reports).toHaveBeenLastCalledWith(expect.anything(), 'grounded', 'eval');

    reportsMod.reports.mockResolvedValue(null);
    const none = await get('/v1/products/nothing/reports');
    expect([none.status, json(none)]).toEqual([404, { error: 'There is no such product.' }]);

    reportsMod.reports.mockClear();
    for (const bad of ['/v1/products/Grounded/reports', '/v1/products/grounded/reports/Eval', `/v1/products/${'a'.repeat(41)}/reports`, '/v1/products/grounded/reports/eval/more', '/v1/products/grounded']) {
      expect((await get(bad)).status, bad).toBe(404);
    }
    expect(reportsMod.reports).not.toHaveBeenCalled();
  });

  test('an unknown address is a 404 that no one keeps', async () => {
    for (const path of ['/', '/nowhere', '/v2/checks', '/v1']) {
      const out = await get(path);
      expect([out.status, json(out)], path).toEqual([404, { error: 'No such address.' }]);
      expectNotKept(out);
    }
  });

  test('trailing slashes do not change the address, and the method may be any case', async () => {
    query.mockResolvedValue({ rows: [] });
    expectRead(await get('/v1/checks/'));
    expectRead(await get('/v1/checks///'));
    expectRead(await get('/v1/checks', {}, 'get'));
  });

  test('HEAD is answered like GET, body and all; the server leaves the body out', async () => {
    const out = await get('/v1/checks', {}, 'HEAD');
    expectRead(out);
    expect(out.body).toBe('[]');
  });
});

describe('conditional reads', () => {
  test('a caller holding the same body gets an empty 304 with the caching headers', async () => {
    const first = await get('/v1/checks');
    const tag = first.headers.etag;
    for (const sent of [tag, `W/${tag}`, `"x", ${tag}`, '*']) {
      const out = await get('/v1/checks', { 'if-none-match': sent });
      expect(out.status, sent).toBe(304);
      expect(out.body).toBe('');
      expect(out.headers.etag).toBe(tag);
      expect(out.headers['content-type']).toBeUndefined();
      expect(out.headers['cache-control']).toBe('public, max-age=60');
      expect(out.headers['access-control-allow-origin']).toBe('*');
    }
    expect((await get('/v1/checks', { 'if-none-match': '"x"' })).status).toBe(200);
  });

  test('the tag follows the body', async () => {
    const a = await get('/v1/checks');
    query.mockResolvedValue({ rows: [{ id: 'x' }] });
    const b = await get('/v1/checks');
    expect(a.headers.etag).not.toBe(b.headers.etag);
    expect((await get('/v1/checks', { 'if-none-match': a.headers.etag })).status).toBe(200);
  });

  test('an error, a health check and a missing thing are never turned into a 304', async () => {
    tracker.latestScan.mockResolvedValue(null);
    expect((await get('/nowhere', { 'if-none-match': '*' })).status).toBe(404);
    expect((await get('/health', { 'if-none-match': '*' })).status).toBe(200);
    expect((await get('/v1/checks/pq-key-exchange/latest', { 'if-none-match': '*' })).status).toBe(404);
  });
});

describe('failures', () => {
  test('a thrown error becomes a plain 500 and the detail goes to the log only', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    tracker.history.mockRejectedValue(Object.assign(new Error('relation "run_totals" does not exist'), { code: '42P01' }));
    const out = await get('/v1/checks/pq-key-exchange/history');
    expect([out.status, json(out)]).toEqual([500, { error: 'Something went wrong on this end.' }]);
    expectNotKept(out);
    expect(out.body).not.toMatch(/run_totals|relation/);
    expect(log).toHaveBeenCalledTimes(1);
  });

  test('/health fails the same way when the database does not answer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    query.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const out = await get('/health');
    expect(out.status).toBe(500);
    expect(out.body).not.toMatch(/ECONNREFUSED/);
  });

  test('any method other than GET, HEAD and the two POSTs is refused', async () => {
    for (const [method, path] of [['DELETE', '/v1/checks'], ['PUT', '/v1/checks/pq-key-exchange/runs'], ['PATCH', '/v1/products/grounded/reports'], ['POST', '/v1/checks'], ['POST', '/v1/products/grounded/reports/eval'], ['OPTIONS', '/health']]) {
      const out = await api({ method, path, headers: {} });
      expect([out.status, json(out)], `${method} ${path}`).toEqual([405, { error: 'That method is not supported here.' }]);
      expectNotKept(out);
    }
  });
});

describe('saving a scan', () => {
  const scan = JSON.stringify({ scannedAt: '2026-12-01T00:00:00Z', results: [] });

  test('is switched off when no token is configured', async () => {
    const off = createApi({ pool: { query } as never });
    const out = await postScan(scan, `Bearer ${INGEST}`, off);
    expect([out.status, json(out)]).toEqual([503, { error: 'Saving scans is switched off here.' }]);
    const empty = createApi({ pool: { query } as never, ingestToken: '' });
    expect((await postScan(scan, 'Bearer ', empty)).status).toBe(503);
    expect(tracker.saveScan).not.toHaveBeenCalled();
  });

  test('needs the exact token, sent as a bearer token', async () => {
    for (const auth of [undefined, '', 'Bearer', 'Bearer ', `Bearer ${INGEST}x`, `Bearer ${INGEST.slice(1)}`, `Basic ${INGEST}`, GROUNDED]) {
      const out = await postScan(scan, auth);
      expect([out.status, json(out)], String(auth)).toEqual([401, { error: 'Missing or wrong token.' }]);
      expectNotKept(out);
    }
    expect(tracker.saveScan).not.toHaveBeenCalled();
  });

  test('takes "bearer" in any case, and a bare token', async () => {
    tracker.saveScan.mockResolvedValue({ runId: 1, saved: true, results: 2 });
    expect((await postScan(scan, `bearer ${INGEST}`)).status).toBe(201);
    expect((await postScan(scan, `BEARER   ${INGEST}`)).status).toBe(201);
    expect((await postScan(scan, INGEST)).status).toBe(201);
  });

  test('refuses a missing or oversized body, and a body that is not JSON', async () => {
    const auth = `Bearer ${INGEST}`;
    expect((await postScan(undefined, auth)).status).toBe(413);
    expect((await postScan('', auth)).status).toBe(413);
    const big = await postScan('x'.repeat(2 * 1024 * 1024 + 1), auth);
    expect([big.status, json(big)]).toEqual([413, { error: 'The scan is missing or larger than 2 MB.' }]);
    const notJson = await postScan('{nope', auth);
    expect([notJson.status, json(notJson)]).toEqual([400, { error: 'The body is not JSON.' }]);
    expect(tracker.saveScan).not.toHaveBeenCalled();
  });

  test('a body of exactly 2 MB is read', async () => {
    tracker.saveScan.mockRejectedValue(new Error('A scan is an object.'));
    const body = `"${'x'.repeat(2 * 1024 * 1024 - 2)}"`;
    expect((await postScan(body, `Bearer ${INGEST}`)).status).toBe(422);
  });

  test('a validation error says what was wrong, with a 422', async () => {
    tracker.saveScan.mockRejectedValue(new Error('results[0]: "x" is not a status.'));
    const out = await postScan(scan, `Bearer ${INGEST}`);
    expect([out.status, json(out)]).toEqual([422, { error: 'results[0]: "x" is not a status.' }]);
  });

  test('a database error is a 500 and says nothing of the database', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    tracker.saveScan.mockRejectedValue(Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' }));
    const out = await postScan(scan, `Bearer ${INGEST}`);
    expect(out.status).toBe(500);
    expect(out.body).not.toMatch(/duplicate|constraint/);
  });

  test('a new scan is a 201, one already held is a 200, and it is saved as a scan from GitHub Actions', async () => {
    tracker.saveScan.mockResolvedValueOnce({ runId: 4, saved: true, results: 2 }).mockResolvedValueOnce({ runId: 4, saved: false, results: 0 });
    const first = await postScan(scan, `Bearer ${INGEST}`);
    expect([first.status, json(first)]).toEqual([201, { runId: 4, saved: true, results: 2 }]);
    expectNotKept(first);
    const again = await postScan(scan, `Bearer ${INGEST}`);
    expect([again.status, json(again)]).toEqual([200, { runId: 4, saved: false, results: 0 }]);
    expect(tracker.saveScan).toHaveBeenCalledWith(expect.anything(), JSON.parse(scan), { vantage: 'github-actions', source: 'scan' });
  });
});

describe('saving a report', () => {
  const report = JSON.stringify({ kind: 'eval', ranAt: '2026-12-17T08:17:00Z', ok: true });

  test('needs that product\'s own token, checked before anything about the product is said', async () => {
    for (const [product, auth] of [
      ['grounded', undefined],
      ['grounded', 'Bearer wrong'],
      ['grounded', `Bearer ${GHOST}`],
      ['grounded', `Bearer ${INGEST}`],
      ['pq-tracker', `Bearer ${GROUNDED}`],
      ['no-such-product', `Bearer ${GROUNDED}`],
    ] as const) {
      const out = await postReport(product, report, auth);
      expect([out.status, json(out)], `${product} ${auth}`).toEqual([401, { error: 'Missing or wrong token for this product.' }]);
    }
    expect(reportsMod.productExists).not.toHaveBeenCalled();
    expect(reportsMod.saveReport).not.toHaveBeenCalled();
  });

  test('a token for something that is not a product name, or not a product, gets a 404', async () => {
    const bad = await postReport('Bad', report, `Bearer ${'b'.repeat(32)}`);
    expect([bad.status, json(bad)]).toEqual([404, { error: 'There is no such product.' }]);
    expect(reportsMod.productExists).not.toHaveBeenCalled();

    reportsMod.productExists.mockResolvedValue(false);
    const ghost = await postReport('ghost', report, `Bearer ${GHOST}`);
    expect([ghost.status, json(ghost)]).toEqual([404, { error: 'There is no such product.' }]);
    expect(reportsMod.productExists).toHaveBeenCalledWith(expect.anything(), 'ghost');
  });

  test('refuses a missing body, one over 16 KB, and one that is not JSON', async () => {
    reportsMod.productExists.mockResolvedValue(true);
    const auth = `Bearer ${GROUNDED}`;
    for (const body of [undefined, '', 'x'.repeat(16 * 1024 + 1)]) {
      const out = await postReport('grounded', body, auth);
      expect([out.status, json(out)]).toEqual([413, { error: 'The report is missing or larger than 16 KB.' }]);
    }
    const notJson = await postReport('grounded', '{', auth);
    expect([notJson.status, json(notJson)]).toEqual([400, { error: 'The body is not JSON.' }]);
    expect(reportsMod.saveReport).not.toHaveBeenCalled();
  });

  test('a validation error is a 422 with its sentence, and a database error a 500', async () => {
    reportsMod.productExists.mockResolvedValue(true);
    reportsMod.saveReport.mockRejectedValueOnce(new Error('ok must be true or false.'));
    const bad = await postReport('grounded', report, `Bearer ${GROUNDED}`);
    expect([bad.status, json(bad)]).toEqual([422, { error: 'ok must be true or false.' }]);

    vi.spyOn(console, 'error').mockImplementation(() => {});
    reportsMod.saveReport.mockRejectedValueOnce(Object.assign(new Error('violates check constraint'), { code: '23514' }));
    const broken = await postReport('grounded', report, `Bearer ${GROUNDED}`);
    expect(broken.status).toBe(500);
    expect(broken.body).not.toMatch(/constraint/);
  });

  test('a new report is a 201, a resend a 200, and neither is kept', async () => {
    reportsMod.productExists.mockResolvedValue(true);
    const answer = { product: 'grounded', kind: 'eval', ranAt: '2026-12-17T08:17:00.000Z' };
    reportsMod.saveReport.mockResolvedValueOnce({ saved: true, ...answer }).mockResolvedValueOnce({ saved: false, ...answer });
    const first = await postReport('grounded', report, `Bearer ${GROUNDED}`);
    expect([first.status, json(first)]).toEqual([201, { saved: true, ...answer }]);
    expectNotKept(first);
    const again = await postReport('grounded', report, `bearer ${GROUNDED}`);
    expect([again.status, json(again).saved]).toEqual([200, false]);
    expect(reportsMod.saveReport).toHaveBeenCalledWith(expect.anything(), 'grounded', JSON.parse(report));
  });

  test('with no tokens configured, no product can be written to', async () => {
    const none = createApi({ pool: { query } as never });
    const out = await none({ method: 'POST', path: '/v1/products/grounded/reports', headers: { authorization: `Bearer ${GROUNDED}` }, body: report });
    expect(out.status).toBe(401);
  });
});
