// Reports, against a real Postgres. Each test gets its own schema.

import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { connect, migrate } from '../src/db.ts';
import { createApi } from '../src/api.ts';
import { vercelHandler } from '../src/vercel.ts';
import { parseTokens, products, reports, saveReport, validateReport } from '../src/reports.ts';

const URL_ = process.env.DATABASE_URL;
if (!URL_) throw new Error('Set DATABASE_URL to a Postgres database the tests may create schemas in.');

let counter = 0;
async function fresh(t: { after: (fn: () => Promise<void>) => void }): Promise<pg.Pool> {
  const schema = `r_${process.pid}_${Date.now()}_${counter++}`;
  const admin = connect(URL_);
  await admin.query(`create schema ${schema}`);
  const pool = connect(URL_, { options: `-c search_path=${schema}` });
  await migrate(pool);
  t.after(async () => { await pool.end(); await admin.query(`drop schema ${schema} cascade`); await admin.end(); });
  return pool;
}

const NOW = new Date('2026-12-18T12:00:00Z');
const GROUNDED = 'g'.repeat(32);
const NIGHTSHIFT = 'n'.repeat(32);
const tokens = new Map([['grounded', GROUNDED], ['nightshift', NIGHTSHIFT]]);
const evalRun = (at: string, extra: Record<string, unknown> = {}) => ({
  kind: 'eval', ranAt: at, ok: true, commit: 'af3b1e0', url: 'https://github.com/mitthoma/grounded/actions/runs/1',
  figures: { recallAt1: 0.973, declined: 1 }, ...extra,
});
const post = (api: ReturnType<typeof createApi>, product: string, body: unknown, token?: string) =>
  api({ method: 'POST', path: `/v1/products/${product}/reports`, headers: token ? { authorization: `Bearer ${token}` } : {}, body: typeof body === 'string' ? body : JSON.stringify(body) });
const get = async (api: ReturnType<typeof createApi>, path: string) => {
  const out = await api({ method: 'GET', path, headers: {} });
  return { ...out, data: out.body ? JSON.parse(out.body) : null };
};

test('a report is checked field by field, and each refusal says what is wrong', () => {
  const good = validateReport(evalRun('2026-12-18T08:17:00Z', { costUsd: 0.43219, note: 'first run' }), NOW);
  assert.deepEqual(good, { kind: 'eval', ranAt: '2026-12-18T08:17:00.000Z', ok: true, commit: 'af3b1e0', url: 'https://github.com/mitthoma/grounded/actions/runs/1', costUsd: 0.4322, figures: { recallAt1: 0.973, declined: 1 }, note: 'first run' });
  assert.deepEqual(validateReport({ kind: 'refresh', ranAt: '2026-12-18T08:17:00Z', ok: false }, NOW), { kind: 'refresh', ranAt: '2026-12-18T08:17:00.000Z', ok: false, commit: null, url: null, costUsd: null, figures: {}, note: null });

  const bad: [unknown, RegExp][] = [
    [null, /is an object/],
    [[], /is an object/],
    [evalRun('2026-12-18T08:17:00Z', { kind: 'Eval Run' }), /kind must be/],
    [evalRun('yesterday'), /ranAt must be a UTC time/],
    [evalRun('2026-12-18T08:17:00+01:00'), /ranAt must be a UTC time/],
    [evalRun('2026-13-45T08:17:00Z'), /ranAt must be a UTC time/],
    [evalRun('2026-12-18T12:30:00Z'), /in the future/],
    [evalRun('2026-12-18T08:17:00Z', { ok: 'yes' }), /ok must be true or false/],
    [evalRun('2026-12-18T08:17:00Z', { commit: 'not-hex' }), /commit must be/],
    [evalRun('2026-12-18T08:17:00Z', { url: 'http://example.com' }), /url must be https/],
    [evalRun('2026-12-18T08:17:00Z', { url: 'javascript:alert(1)' }), /url must be https/],
    [evalRun('2026-12-18T08:17:00Z', { costUsd: -1 }), /costUsd must be/],
    [evalRun('2026-12-18T08:17:00Z', { costUsd: '0.43' }), /costUsd must be/],
    [evalRun('2026-12-18T08:17:00Z', { figures: [1, 2] }), /figures must be an object/],
    [evalRun('2026-12-18T08:17:00Z', { figures: { 'bad name': 1 } }), /not a usable name/],
    [evalRun('2026-12-18T08:17:00Z', { figures: { score: 'high' } }), /figures.score must be a number/],
    [evalRun('2026-12-18T08:17:00Z', { figures: { score: Number.NaN } }), /figures.score must be a number/],
    [evalRun('2026-12-18T08:17:00Z', { figures: Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`f${i}`, i])) }), /more than 40/],
    [evalRun('2026-12-18T08:17:00Z', { note: 'x'.repeat(301) }), /note is longer/],
  ];
  for (const [input, message] of bad) assert.throws(() => validateReport(input, NOW), message);
  // A clock a few minutes fast is let through.
  assert.equal(validateReport(evalRun('2026-12-18T12:05:00Z'), NOW).ranAt, '2026-12-18T12:05:00.000Z');
});

test('the token setting is read strictly', () => {
  assert.deepEqual([...parseTokens(undefined)], []);
  assert.deepEqual([...parseTokens('')], []);
  assert.deepEqual([...parseTokens(` grounded=${GROUNDED} , nightshift=${NIGHTSHIFT}`)], [['grounded', GROUNDED], ['nightshift', NIGHTSHIFT]]);
  // A token may itself contain an equals sign.
  assert.equal(parseTokens(`grounded=${'a'.repeat(30)}==`).get('grounded'), `${'a'.repeat(30)}==`);
  assert.throws(() => parseTokens('grounded=short'), /shorter than 24/);
  assert.throws(() => parseTokens(GROUNDED), /product=token/);
  assert.throws(() => parseTokens(`Grounded!=${GROUNDED}`), /product=token/);
  assert.throws(() => parseTokens(`grounded=${GROUNDED},grounded=${NIGHTSHIFT}`), /listed twice/);
  // The message never repeats a token.
  try { parseTokens('grounded=tooshorttoken'); } catch (err) { assert.ok(!(err as Error).message.includes('tooshorttoken')); }
});

test('the products are there from the migrations, with no reports', async (t) => {
  const pool = await fresh(t);
  const list = await products(pool);
  assert.deepEqual(list.map((p) => p.id), ['agent-access-audit', 'datacentersnearme', 'grounded', 'nightshift', 'platform', 'pq-tracker']);
  assert.ok(list.every((p) => p.latest.length === 0 && p.repo.startsWith('https://github.com/mitthoma/')));
});

test('saving the same run twice keeps one row, and the newest of each kind is what a product shows', async (t) => {
  const pool = await fresh(t);
  assert.equal((await saveReport(pool, 'grounded', evalRun('2026-12-16T08:17:00Z', { figures: { recallAt1: 0.89 } }), NOW)).saved, true);
  assert.equal((await saveReport(pool, 'grounded', evalRun('2026-12-17T08:17:00Z'), NOW)).saved, true);
  assert.equal((await saveReport(pool, 'grounded', evalRun('2026-12-17T08:17:00Z', { figures: { recallAt1: 0.1 } }), NOW)).saved, false, 'a resend changes nothing');
  await saveReport(pool, 'grounded', { kind: 'refresh', ranAt: '2026-12-17T08:10:00Z', ok: false, note: 'one document could not be fetched' }, NOW);
  await saveReport(pool, 'nightshift', { kind: 'agent-run', ranAt: '2026-12-13T07:41:00Z', ok: true, costUsd: 0.31 }, NOW);

  assert.equal((await pool.query('select count(*)::int as n from reports')).rows[0].n, 4);
  const list = await products(pool);
  const grounded = list.find((p) => p.id === 'grounded')!;
  assert.deepEqual(grounded.latest.map((r) => [r.kind, r.ranAt, r.ok, r.figures.recallAt1 ?? null]), [
    ['eval', '2026-12-17T08:17:00.000Z', true, 0.973],
    ['refresh', '2026-12-17T08:10:00.000Z', false, null],
  ]);
  assert.equal(list.find((p) => p.id === 'nightshift')!.latest[0].costUsd, 0.31);
  assert.equal(list.find((p) => p.id === 'pq-tracker')!.latest.length, 0);

  assert.deepEqual((await reports(pool, 'grounded'))!.map((r) => `${r.kind} ${r.ranAt.slice(0, 10)}`), ['eval 2026-12-17', 'refresh 2026-12-17', 'eval 2026-12-16']);
  assert.deepEqual((await reports(pool, 'grounded', 'eval'))!.map((r) => r.figures.recallAt1), [0.973, 0.89]);
  assert.deepEqual(await reports(pool, 'grounded', 'nothing-sent'), []);
  assert.equal(await reports(pool, 'no-such-product'), null);
});

test('the database itself refuses what the code should never send', async (t) => {
  const pool = await fresh(t);
  const insert = (cols: string, values: string) => pool.query(`insert into reports (product_id, kind, ran_at, ok${cols}) values ('grounded', 'eval', now(), true${values})`);
  await assert.rejects(insert(', figures', `, '[1,2]'::jsonb`), /check/);
  await assert.rejects(insert(', url', `, 'http://example.com'`), /check/);
  await assert.rejects(insert(', cost_usd', ', -1'), /check/);
  await assert.rejects(pool.query(`insert into reports (product_id, kind, ran_at, ok) values ('made-up', 'eval', now(), true)`), /foreign key/);
  await assert.rejects(pool.query(`insert into products (id, name, repo) values ('x', 'x', 'https://example.com/x')`), /check/);
});

test('writing a report needs that product\'s own token', async (t) => {
  const pool = await fresh(t);
  const api = createApi({ pool, reportTokens: tokens });
  const body = evalRun('2026-12-17T08:17:00Z');

  assert.equal((await post(api, 'grounded', body)).status, 401, 'no token');
  assert.equal((await post(api, 'grounded', body, 'wrong')).status, 401);
  assert.equal((await post(api, 'grounded', body, NIGHTSHIFT)).status, 401, 'another product\'s token');
  // A product with no token, and one that does not exist, look the same to a caller without a token.
  const noToken = await post(api, 'pq-tracker', body, GROUNDED);
  const noProduct = await post(api, 'no-such-product', body, GROUNDED);
  assert.equal(noToken.status, 401);
  assert.deepEqual([noProduct.status, noProduct.body], [noToken.status, noToken.body]);
  assert.equal((await pool.query('select count(*)::int as n from reports')).rows[0].n, 0);

  const saved = await post(api, 'grounded', body, GROUNDED);
  assert.equal(saved.status, 201);
  assert.deepEqual(JSON.parse(saved.body), { saved: true, product: 'grounded', kind: 'eval', ranAt: '2026-12-17T08:17:00.000Z' });
  assert.equal(saved.headers['cache-control'], 'no-store');
  const again = await post(api, 'grounded', body, GROUNDED);
  assert.deepEqual([again.status, JSON.parse(again.body).saved], [200, false]);

  // The scan token does not write reports, and a report token does not write scans.
  const both = createApi({ pool, ingestToken: 's'.repeat(32), reportTokens: tokens });
  assert.equal((await post(both, 'grounded', body, 's'.repeat(32))).status, 401);
  assert.equal((await both({ method: 'POST', path: '/v1/checks/pq-key-exchange/runs', headers: { authorization: `Bearer ${GROUNDED}` }, body: '{}' })).status, 401);
});

test('a bad report is refused with the reason, and nothing is saved', async (t) => {
  const pool = await fresh(t);
  const api = createApi({ pool, reportTokens: tokens });
  const notJson = await post(api, 'grounded', '{not json', GROUNDED);
  assert.deepEqual([notJson.status, JSON.parse(notJson.body).error], [400, 'The body is not JSON.']);
  const wrong = await post(api, 'grounded', evalRun('2026-12-17T08:17:00Z', { figures: { score: 'high' } }), GROUNDED);
  assert.deepEqual([wrong.status, JSON.parse(wrong.body).error], [422, 'figures.score must be a number.']);
  assert.equal((await post(api, 'grounded', evalRun('2026-12-17T08:17:00Z', { note: 'x'.repeat(17000) }), GROUNDED)).status, 413);
  assert.equal((await post(api, 'grounded', '', GROUNDED)).status, 413);
  assert.equal((await pool.query('select count(*)::int as n from reports')).rows[0].n, 0);

  // With no tokens set at all, nobody can write.
  assert.equal((await post(createApi({ pool }), 'grounded', evalRun('2026-12-17T08:17:00Z'), GROUNDED)).status, 401);
});

test('reading products and reports is public, cached, and says when there is no such product', async (t) => {
  const pool = await fresh(t);
  const api = createApi({ pool, reportTokens: tokens });
  await post(api, 'grounded', evalRun('2026-12-16T08:17:00Z'), GROUNDED);
  await post(api, 'grounded', evalRun('2026-12-17T08:17:00Z', { figures: { recallAt1: 0.95 } }), GROUNDED);

  const list = await get(api, '/v1/products');
  assert.equal(list.status, 200);
  assert.equal(list.headers['access-control-allow-origin'], '*');
  assert.match(list.headers['cdn-cache-control'], /max-age=300/);
  assert.ok(list.headers.etag);
  assert.equal(list.data.find((p: { id: string }) => p.id === 'grounded').latest[0].figures.recallAt1, 0.95);
  assert.equal((await api({ method: 'GET', path: '/v1/products', headers: { 'if-none-match': list.headers.etag } })).status, 304);

  assert.deepEqual((await get(api, '/v1/products/grounded/reports')).data.map((r: { ranAt: string }) => r.ranAt.slice(0, 10)), ['2026-12-17', '2026-12-16']);
  assert.equal((await get(api, '/v1/products/grounded/reports/eval')).data.length, 2);
  assert.deepEqual((await get(api, '/v1/products/grounded/reports/refresh')).data, []);
  const none = await get(api, '/v1/products/no-such-product/reports');
  assert.deepEqual([none.status, none.headers['cache-control']], [404, 'no-store']);
  assert.equal((await get(api, '/v1/products/Grounded/reports')).status, 404);
});

test('a badly written token setting switches report writes off and leaves the rest working', async () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (message: string) => { errors.push(String(message)); };
  try {
    const handler = vercelHandler({ DATABASE_URL: URL_, REPORT_TOKENS: 'grounded=tooshort' });
    const call = (method: string, url: string, headers: Record<string, string> = {}, body = '') => new Promise<{ status: number; body: string }>((resolve) => {
      const req = Object.assign((async function* () { if (body) yield Buffer.from(body); })(), { method, url, headers });
      const res = { status: 0, writeHead(status: number) { this.status = status; return this; }, end(text?: string) { resolve({ status: this.status, body: text ?? '' }); } };
      void handler(req as never, res as never);
    });
    assert.equal((await call('GET', '/health')).status, 200);
    assert.equal((await call('POST', '/v1/products/grounded/reports', { authorization: 'Bearer tooshort' }, JSON.stringify(evalRun('2026-12-17T08:17:00Z')))).status, 401);
    assert.ok(errors.some((e) => /shorter than 24/.test(e)) && !errors.some((e) => e.includes('tooshort')));
  } finally {
    console.error = original;
  }
});
