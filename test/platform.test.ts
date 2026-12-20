// Every test here runs against a real Postgres. Each test gets its own
// schema, so they do not see each other's rows.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { connect, keepFullVerification, migrate } from '../src/db.ts';
import http from 'node:http';
import { createApi, sameTag } from '../src/api.ts';
import { listener } from '../src/http.ts';
import { vercelHandler } from '../src/vercel.ts';
import { changes, history, hostHistory, latestScan, saveDisputes, saveScan, validateScan } from '../src/tracker.ts';

const URL_ = process.env.DATABASE_URL;
if (!URL_) throw new Error('Set DATABASE_URL to a Postgres database the tests may create schemas in.');

let counter = 0;
async function fresh(t: { after: (fn: () => Promise<void>) => void }): Promise<pg.Pool> {
  const schema = `t_${process.pid}_${Date.now()}_${counter++}`;
  const admin = connect(URL_);
  await admin.query(`create schema ${schema}`);
  const pool = connect(URL_, { options: `-c search_path=${schema}` });
  await migrate(pool);
  t.after(async () => { await pool.end(); await admin.query(`drop schema ${schema} cascade`); await admin.end(); });
  return pool;
}

const row = (host: string, status: string, extra: Record<string, unknown> = {}) => ({ sector: 'banks', name: host.split('.')[0], host, status, groups: status === 'pq' ? ['X25519MLKEM768'] : [], protocol: status === 'unreachable' ? null : 'TLSv1.3', refusal: status === 'classical' ? 'ERR_SSL_ALERT' : null, error: status === 'unreachable' ? 'ETIMEDOUT' : null, ...extra });
const scan = (at: string, rows: unknown[]) => ({ scannedAt: at, scanner: { node: 'v24' }, results: rows });
const opts = { vantage: 'github-actions', source: 'scan' as const, sectors: [{ id: 'banks', name: 'Banks' }] };

test('migrations apply once and are recorded', async (t) => {
  const pool = await fresh(t);
  assert.deepEqual(await migrate(pool), [], 'a second run applies nothing');
  const names = (await pool.query('select name from schema_migrations')).rows.map((r) => r.name);
  assert.deepEqual(names, fs.readdirSync(new URL('../db/migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort());
});

test('a migration that fails leaves nothing behind', async (t) => {
  const pool = await fresh(t);
  const dir = new URL(`file://${fs.mkdtempSync('/tmp/mig-')}/`);
  fs.writeFileSync(new URL('900_bad.sql', dir), 'create table half_done (id int); select nope from nowhere;');
  await assert.rejects(migrate(pool, dir), /900_bad\.sql failed and was rolled back/);
  assert.equal((await pool.query(`select to_regclass('half_done') as t`)).rows[0].t, null);
});

test('an address that asks for SSL keeps full certificate checks, and one that does not is left alone', () => {
  const neon = 'postgresql://u:p@ep-x.neon.tech/neondb?sslmode=require&channel_binding=require';
  assert.equal(keepFullVerification(neon), 'postgresql://u:p@ep-x.neon.tech/neondb?sslmode=verify-full&channel_binding=require');
  assert.equal(keepFullVerification('postgres://u:p@h/db?sslmode=prefer'), 'postgres://u:p@h/db?sslmode=verify-full');
  assert.equal(keepFullVerification('postgres://u:p@h/db?a=1&sslmode=verify-ca'), 'postgres://u:p@h/db?a=1&sslmode=verify-full');
  for (const same of [
    'postgres://postgres:postgres@localhost:5432/platform_test',
    'postgres://u:p@h/db?sslmode=disable',
    'postgres://u:p@h/db?sslmode=verify-full',
    'postgres://u:p@h/db?sslmode=no-verify',
    'postgres://u:p@h/db?uselibpqcompat=true&sslmode=require',
  ]) assert.equal(keepFullVerification(same), same);
});

test('the database itself refuses an answer the check does not define', async (t) => {
  const pool = await fresh(t);
  await saveScan(pool, scan('2026-12-01T00:00:00Z', [row('a.example', 'pq')]), opts);
  const run = (await pool.query('select id from runs')).rows[0].id;
  const asset = (await pool.query('select id from assets')).rows[0].id;
  await assert.rejects(pool.query(`update results set outcome = 'maybe' where run_id = $1`, [run]), /foreign key/);
  await pool.query('delete from results');
  await assert.rejects(pool.query(`insert into results (run_id, check_id, asset_id, outcome) values ($1, 'agent-access', $2, 'clean')`, [run, asset]), /foreign key/, 'a result cannot claim a different check than its run');
});

test('saving a scan stores one run and one result per host, and saving it again changes nothing', async (t) => {
  const pool = await fresh(t);
  const s = scan('2026-12-01T00:00:00Z', [row('a.example', 'pq'), row('b.example', 'classical'), row('c.example', 'unreachable', { lastKnown: 'pq' })]);
  assert.deepEqual(await saveScan(pool, s, opts), { runId: 1, saved: true, results: 3 });
  assert.deepEqual(await saveScan(pool, s, opts), { runId: 1, saved: false, results: 0 });
  const latest = await latestScan(pool);
  assert.equal(latest?.scannedAt, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(latest?.results.map((r) => [r.host, r.status, r.groups.length, r.lastKnown]), [['a.example', 'pq', 1, undefined], ['b.example', 'classical', 0, undefined], ['c.example', 'unreachable', 0, 'pq']]);
});

test('a scan that fails part way saves nothing', async (t) => {
  const pool = await fresh(t);
  await pool.query(`create function boom() returns trigger language plpgsql as $$ begin if new.outcome = 'classical' then raise exception 'boom'; end if; return new; end $$`);
  await pool.query('create trigger boom before insert on results for each row execute function boom()');
  await assert.rejects(saveScan(pool, scan('2026-12-01T00:00:00Z', [row('a.example', 'pq'), row('b.example', 'classical')]), opts), /boom/);
  for (const table of ['runs', 'results', 'assets', 'organizations']) assert.equal((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n, 0, table);
});

test('a bad file is refused before anything is written', async () => {
  const good = row('a.example', 'pq');
  const cases: Array<[unknown, RegExp]> = [
    [null, /is an object/], [scan('yesterday', [good]), /not a date/], [scan('2999-01-01T00:00:00Z', [good]), /in the future/], [scan('2026-12-01T00:00:00Z', []), /at least one/],
    [scan('2026-12-01T00:00:00Z', [row("a.example'; drop table runs;--", 'pq')]), /not a host name/], [scan('2026-12-01T00:00:00Z', [row('a.example', 'yes')]), /not a status/],
    [scan('2026-12-01T00:00:00Z', [good, row('A.Example', 'classical')]), /appears twice/], [scan('2026-12-01T00:00:00Z', [{ ...good, sector: 'Banks & more' }]), /not a sector id/],
    [scan('2026-12-01T00:00:00Z', [{ ...good, name: 'x'.repeat(201) }]), /name is missing or too long/],
  ];
  for (const [input, message] of cases) assert.throws(() => validateScan(input), message);
  assert.equal(validateScan(scan('2026-12-01T00:00:00Z', [row('A.Example', 'pq')])).results[0].host, 'a.example');
});

test('a change is a settled answer that differs from the last settled answer', async (t) => {
  const pool = await fresh(t);
  const days: Array<[string, string, string]> = [
    ['2026-12-01', 'classical', 'pq'], ['2026-12-02', 'unreachable', 'pq'], ['2026-12-03', 'classical', 'unreachable'],
    ['2026-12-04', 'pq', 'pq'], ['2026-12-05', 'unreachable', 'pq'], ['2026-12-06', 'classical', 'pq'],
  ];
  for (const [day, a, b] of days) await saveScan(pool, scan(`${day}T00:00:00Z`, [row('a.example', a), row('b.example', b)]), opts);
  assert.deepEqual((await changes(pool)).map((c) => `${c.date.slice(0, 10)} ${c.host} ${c.from}>${c.to}`), ['2026-12-04 a.example classical>pq', '2026-12-06 a.example pq>classical']);
  const h = await history(pool);
  assert.deepEqual(h.map((d) => [d.total, d.pq, d.classical, d.unreachable]), [[2, 1, 1, 0], [2, 1, 0, 1], [2, 0, 1, 1], [2, 2, 0, 0], [2, 1, 0, 1], [2, 1, 1, 0]]);
  assert.deepEqual(h[3].sectors, { banks: { total: 2, pq: 2 } });
});

// What the two routes returned before the totals and changes were stored: worked out from every result, on the spot.
async function theOldWay(pool: pg.Pool) {
  const totals = await pool.query(
    `select ru.started_at, o.sector_id as sector, r.outcome, count(*)::integer as n
     from runs ru join results r on r.run_id = ru.id join assets a on a.id = r.asset_id join organizations o on o.id = a.organization_id
     where ru.check_id = 'pq-key-exchange' group by ru.id, ru.started_at, o.sector_id, r.outcome order by ru.started_at, o.sector_id, r.outcome`,
  );
  const moved = await pool.query(
    `select c.changed_at, a.identifier as host, c.from_outcome, c.to_outcome from outcome_changes c join assets a on a.id = c.asset_id
     where c.check_id = 'pq-key-exchange' order by c.changed_at, a.identifier`,
  );
  return {
    totals: totals.rows.map((r) => `${r.started_at.toISOString()} ${r.sector} ${r.outcome} ${r.n}`),
    changes: moved.rows.map((r) => `${r.changed_at.toISOString()} ${r.host} ${r.from_outcome}>${r.to_outcome}`),
  };
}
async function asStored(pool: pg.Pool) {
  const days = await history(pool);
  return {
    totals: (await pool.query(`select ru.started_at, t.sector_id as sector, t.outcome, t.assets as n from run_totals t join runs ru on ru.id = t.run_id order by ru.started_at, t.sector_id, t.outcome`)).rows.map((r) => `${r.started_at.toISOString()} ${r.sector} ${r.outcome} ${r.n}`),
    changes: (await changes(pool)).map((c) => `${c.date} ${c.host} ${c.from}>${c.to}`),
    days,
  };
}
const other = (host: string, status: string) => row(host, status, { sector: 'retail' });
const TWO_SECTORS = { ...opts, sectors: [{ id: 'banks', name: 'Banks' }, { id: 'retail', name: 'Retail' }] };

test('totals and changes stored at save are exactly what the old way works out', async (t) => {
  const pool = await fresh(t);
  const days: Array<[string, unknown[]]> = [
    ['2026-12-01T00:00:00Z', [row('a.example', 'classical'), row('b.example', 'pq'), other('c.example', 'classical')]],
    ['2026-12-02T00:00:00Z', [row('a.example', 'pq'), row('b.example', 'unreachable'), other('c.example', 'classical')]],
    ['2026-12-03T00:00:00Z', [row('a.example', 'pq'), row('b.example', 'pq'), other('c.example', 'pq'), other('d.example', 'classical')]],
    ['2026-12-04T00:00:00Z', [row('a.example', 'classical'), row('b.example', 'classical'), other('c.example', 'unreachable'), other('d.example', 'pq')]],
  ];
  for (const [at, rows] of days) {
    await saveScan(pool, scan(at, rows), TWO_SECTORS);
    const stored = await asStored(pool);
    const old = await theOldWay(pool);
    assert.deepEqual(stored.totals, old.totals, `totals after ${at}`);
    assert.deepEqual(stored.changes, old.changes, `changes after ${at}`);
  }
  const { days: out, changes: moved } = await asStored(pool);
  assert.deepEqual(out.map((d) => [d.date.slice(0, 10), d.total, d.pq, d.classical, d.unreachable]), [['2026-12-01', 3, 1, 2, 0], ['2026-12-02', 3, 1, 1, 1], ['2026-12-03', 4, 3, 1, 0], ['2026-12-04', 4, 1, 2, 1]]);
  assert.deepEqual(out[2].sectors, { banks: { total: 2, pq: 2 }, retail: { total: 2, pq: 1 } });
  // b dropped out for a day and came back the same, which is not a change. Its later switch is.
  assert.deepEqual(moved, ['2026-12-02T00:00:00.000Z a.example classical>pq', '2026-12-03T00:00:00.000Z c.example classical>pq', '2026-12-04T00:00:00.000Z a.example pq>classical', '2026-12-04T00:00:00.000Z b.example pq>classical', '2026-12-04T00:00:00.000Z d.example classical>pq']);
});

test('a scan that arrives out of order still leaves the stored changes right', async (t) => {
  const pool = await fresh(t);
  await saveScan(pool, scan('2026-12-01T00:00:00Z', [row('a.example', 'classical')]), opts);
  await saveScan(pool, scan('2026-12-05T00:00:00Z', [row('a.example', 'classical')]), opts);
  assert.deepEqual((await asStored(pool)).changes, []);
  // A scan from the 3rd turns up late. It makes two changes where there were none: one on the 3rd, one on the 5th.
  await saveScan(pool, scan('2026-12-03T00:00:00Z', [row('a.example', 'pq')]), opts);
  const stored = await asStored(pool);
  assert.deepEqual(stored.changes, ['2026-12-03T00:00:00.000Z a.example classical>pq', '2026-12-05T00:00:00.000Z a.example pq>classical']);
  assert.deepEqual(stored.changes, (await theOldWay(pool)).changes);
  assert.deepEqual(stored.totals, (await theOldWay(pool)).totals);
  assert.deepEqual(stored.days.map((d) => d.date.slice(0, 10)), ['2026-12-01', '2026-12-03', '2026-12-05'], 'history stays oldest first');
});

test('both tables can be rebuilt from the results alone, which is how the migration filled them', async (t) => {
  const pool = await fresh(t);
  await saveScan(pool, scan('2026-12-01T00:00:00Z', [row('a.example', 'classical'), other('c.example', 'pq')]), TWO_SECTORS);
  await saveScan(pool, scan('2026-12-02T00:00:00Z', [row('a.example', 'pq'), other('c.example', 'classical')]), TWO_SECTORS);
  const before = await asStored(pool);
  await pool.query('truncate run_totals, changes');
  assert.deepEqual(await history(pool), []);
  await pool.query('select write_run_totals(id) from runs');
  await pool.query('select rebuild_changes(id) from checks');
  const after = await asStored(pool);
  assert.deepEqual(after.totals, before.totals);
  assert.deepEqual(after.changes, before.changes);
  assert.equal(after.changes.length, 2);
});

test('a run that was saved without its summary is filled in by the next save', async (t) => {
  const pool = await fresh(t);
  await saveScan(pool, scan('2026-12-01T00:00:00Z', [row('a.example', 'classical')]), opts);
  await saveScan(pool, scan('2026-12-02T00:00:00Z', [row('a.example', 'pq')]), opts);
  // As if the second scan had been saved by the code from before these tables existed.
  await pool.query(`delete from run_totals where run_id = (select max(id) from runs)`);
  await pool.query('delete from changes');
  assert.equal((await history(pool)).length, 1);

  await saveScan(pool, scan('2026-12-03T00:00:00Z', [row('a.example', 'pq')]), opts);
  const stored = await asStored(pool);
  assert.deepEqual(stored.totals, (await theOldWay(pool)).totals);
  assert.deepEqual(stored.changes, ['2026-12-02T00:00:00.000Z a.example classical>pq']);
  assert.equal(stored.days.length, 3);
});

test('saving the same scan twice adds no totals and no changes, and a failed save leaves none', async (t) => {
  const pool = await fresh(t);
  await saveScan(pool, scan('2026-12-01T00:00:00Z', [row('a.example', 'classical')]), opts);
  const second = scan('2026-12-02T00:00:00Z', [row('a.example', 'pq')]);
  await saveScan(pool, second, opts);
  const before = await asStored(pool);
  assert.equal((await saveScan(pool, second, opts)).saved, false);
  assert.deepEqual((await asStored(pool)).totals, before.totals);
  assert.deepEqual((await asStored(pool)).changes, before.changes);

  // Break the totals step and the whole scan must go with it: no run, no results, no half-written summary.
  await pool.query(`create or replace function write_run_totals(the_run bigint) returns void language plpgsql as $$ begin raise exception 'totals broke'; end $$`);
  await assert.rejects(saveScan(pool, scan('2026-12-03T00:00:00Z', [row('a.example', 'classical')]), opts), /totals broke/);
  assert.equal((await pool.query('select count(*)::int as n from runs')).rows[0].n, 2);
  assert.deepEqual((await asStored(pool)).changes, before.changes);
});

test('a host keeps its history when its organization is renamed, and the old name is removed', async (t) => {
  const pool = await fresh(t);
  await saveScan(pool, scan('2026-12-01T00:00:00Z', [row('a.example', 'classical', { name: 'Old Name' })]), opts);
  await saveScan(pool, scan('2026-12-02T00:00:00Z', [row('a.example', 'pq', { name: 'New Name' })]), opts);
  const out = await hostHistory(pool, 'A.EXAMPLE');
  assert.equal(out?.name, 'New Name');
  assert.deepEqual(out?.answers.map((a) => a.status), ['classical', 'pq']);
  assert.deepEqual((await pool.query('select name from organizations')).rows, [{ name: 'New Name' }]);
  assert.equal(await hostHistory(pool, 'nobody.example'), null);
});

test('a dispute flags a result the second network contradicts and leaves the result alone', async (t) => {
  const pool = await fresh(t);
  await saveScan(pool, scan('2026-12-01T00:00:00Z', [row('a.example', 'classical'), row('b.example', 'pq'), row('c.example', 'pq')]), opts);
  const d = (host: string, seen: string) => ({ host, seen, from: 'a second network', date: '2026-12-01', note: `second network saw ${seen}` });
  assert.deepEqual(await saveDisputes(pool, [d('a.example', 'pq'), d('b.example', 'classical'), d('c.example', 'pq'), d('gone.example', 'pq')]), { saved: 3, unknownHosts: ['gone.example'] });
  const rows = (await latestScan(pool))!.results;
  assert.deepEqual(rows.map((r) => [r.host, r.status, r.disputed]), [['a.example', 'classical', 'second network saw pq'], ['b.example', 'pq', 'second network saw classical'], ['c.example', 'pq', undefined]]);
  await assert.rejects(saveDisputes(pool, [d('a.example', 'perhaps')]), /foreign key/);
});

test('the API serves what was saved, and only saves with the right token', async (t) => {
  const pool = await fresh(t);
  const api = createApi({ pool, ingestToken: 'correct-horse' });
  const get = async (path: string) => { const r = await api({ method: 'GET', path, headers: {} }); return { status: r.status, body: JSON.parse(r.body), headers: r.headers }; };
  const post = (body: string, token?: string) => api({ method: 'POST', path: '/v1/checks/pq-key-exchange/runs', headers: token ? { authorization: `Bearer ${token}` } : {}, body });

  assert.equal((await get('/health')).status, 200);
  assert.equal((await get('/v1/checks/pq-key-exchange/latest')).status, 404);

  const body = JSON.stringify(scan('2026-12-01T00:00:00Z', [row('a.example', 'pq'), row('b.example', 'classical')]));
  assert.equal((await post(body)).status, 401);
  assert.equal((await post(body, 'wrong-horse!!')).status, 401);
  assert.equal((await post('{not json', 'correct-horse')).status, 400);
  const bad = await post(JSON.stringify(scan('2026-12-01T00:00:00Z', [row('a.example', 'sure')])), 'correct-horse');
  assert.equal(bad.status, 422);
  assert.match(JSON.parse(bad.body).error, /not a status/);
  assert.equal((await post('x'.repeat(2 * 1024 * 1024 + 1), 'correct-horse')).status, 413);
  assert.equal((await post(body, 'correct-horse')).status, 201);
  assert.equal((await post(body, 'correct-horse')).status, 200, 'the same scan again is accepted and changes nothing');

  const latest = await get('/v1/checks/pq-key-exchange/latest');
  assert.equal(latest.body.results.length, 2);
  assert.equal(latest.headers['access-control-allow-origin'], '*');
  assert.equal((await get('/v1/checks/pq-key-exchange/history')).body[0].pq, 1);
  assert.deepEqual((await get('/v1/checks/pq-key-exchange/changes')).body, []);
  assert.equal((await get('/v1/hosts/a.example')).body.answers.length, 1);
  assert.equal((await get('/v1/hosts/nobody.example')).status, 404);
  assert.equal((await get("/v1/hosts/a.example';select")).status, 404);
  const checks = (await get('/v1/checks')).body;
  assert.deepEqual(checks.map((c: any) => [c.id, c.runs]), [['agent-access', 0], ['pq-key-exchange', 1]]);
  assert.equal((await api({ method: 'DELETE', path: '/v1/checks', headers: {} })).status, 405);
});

test('reads may be kept by a browser and a CDN, and everything else is kept by no one', async (t) => {
  const pool = await fresh(t);
  const api = createApi({ pool, ingestToken: 'tok' });
  await saveScan(pool, scan('2026-12-01T00:00:00Z', [row('a.example', 'pq')]), opts);
  const get = (path: string, headers: Record<string, string> = {}) => api({ method: 'GET', path, headers });
  const latest = '/v1/checks/pq-key-exchange/latest';

  for (const path of ['/v1/checks', latest, '/v1/checks/pq-key-exchange/history', '/v1/checks/pq-key-exchange/changes', '/v1/hosts/a.example']) {
    const out = await get(path);
    assert.equal(out.status, 200, path);
    assert.equal(out.headers['cache-control'], 'public, max-age=60', path);
    assert.equal(out.headers['cdn-cache-control'], 'public, max-age=300, stale-while-revalidate=300', path);
    assert.match(out.headers.etag, /^"[A-Za-z0-9_-]{27}"$/, path);
  }

  const upload = { method: 'POST', path: '/v1/checks/pq-key-exchange/runs', body: JSON.stringify(scan('2026-12-02T00:00:00Z', [row('a.example', 'classical')])) };
  const notKept = [
    await get('/health'),
    await get('/v1/hosts/nope.example'),
    await get('/nowhere'),
    await api({ ...upload, headers: {} }),
    await api({ method: 'DELETE', path: latest, headers: {} }),
    await api({ ...upload, headers: { authorization: 'Bearer tok' } }),
  ];
  assert.deepEqual(notKept.map((o) => o.status), [200, 404, 404, 401, 405, 201]);
  for (const out of notKept) {
    assert.equal(out.headers['cache-control'], 'no-store', `status ${out.status}`);
    assert.equal(out.headers['cdn-cache-control'], undefined, `status ${out.status}`);
    assert.equal(out.headers.etag, undefined, `status ${out.status}`);
  }
});

test('a caller who already holds the answer is told so, until the answer changes', async (t) => {
  const pool = await fresh(t);
  const api = createApi({ pool });
  await saveScan(pool, scan('2026-12-01T00:00:00Z', [row('a.example', 'pq')]), opts);
  const latest = (tag?: string) => api({ method: 'GET', path: '/v1/checks/pq-key-exchange/latest', headers: tag ? { 'if-none-match': tag } : {} });

  const first = await latest();
  const tag = first.headers.etag;
  assert.equal((await latest()).headers.etag, tag, 'the same body gets the same tag');

  for (const sent of [tag, `W/${tag}`, `"something-else", W/${tag}`, '*']) {
    const out = await latest(sent);
    assert.equal(out.status, 304, sent);
    assert.equal(out.body, '', sent);
    assert.equal(out.headers.etag, tag, sent);
    assert.equal(out.headers['cache-control'], 'public, max-age=60', sent);
    assert.equal(out.headers['content-type'], undefined, sent);
  }
  assert.equal((await latest('"something-else"')).status, 200);
  assert.equal((await api({ method: 'GET', path: '/nowhere', headers: { 'if-none-match': '*' } })).status, 404, 'an error is never swapped for a 304');

  await saveScan(pool, scan('2026-12-02T00:00:00Z', [row('a.example', 'classical')]), opts);
  const after = await latest(tag);
  assert.equal(after.status, 200, 'a new scan is a new body');
  assert.notEqual(after.headers.etag, tag);
  assert.equal(JSON.parse(after.body).results[0].status, 'classical');

  assert.equal(sameTag(undefined, tag), false);
  assert.equal(sameTag('', tag), false);
});

test('with no token configured, saving is switched off', async (t) => {
  const pool = await fresh(t);
  const out = await createApi({ pool })({ method: 'POST', path: '/v1/checks/pq-key-exchange/runs', headers: { authorization: 'Bearer anything' }, body: '{}' });
  assert.equal(out.status, 503);
});

test('a database error is not shown to the caller', async (t) => {
  const pool = await fresh(t);
  // The table the history route reads is gone, so the query behind it fails.
  await pool.query('drop table run_totals');
  const out = await createApi({ pool })({ method: 'GET', path: '/v1/checks/pq-key-exchange/history', headers: {} });
  assert.equal(out.status, 500);
  assert.equal(out.headers['cache-control'], 'no-store');
  assert.doesNotMatch(out.body, /run_totals|results|relation|select/i);
});

test('over HTTP: routes answer, HEAD has no body, and an oversized upload gets 413', async (t) => {
  const pool = await fresh(t);
  const server = http.createServer(listener(createApi({ pool, ingestToken: 'tok' }))).listen(0);
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  const runs = `${base}/v1/checks/pq-key-exchange/runs`;
  const auth = { authorization: 'Bearer tok' };

  assert.equal((await fetch(`${base}/health`)).status, 200);
  const saved = await fetch(runs, { method: 'POST', headers: auth, body: JSON.stringify(scan('2026-12-01T00:00:00Z', [row('a.example', 'pq')])) });
  assert.equal(saved.status, 201);
  const big = await fetch(runs, { method: 'POST', headers: auth, body: 'x'.repeat(2 * 1024 * 1024 + 10) });
  assert.equal(big.status, 413);
  const head = await fetch(`${base}/v1/checks`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await (await fetch(`${base}/v1/hosts/a.example?x=1`)).json()).answers.length, 1, 'a query string does not change the address');
  const tag = (await fetch(`${base}/v1/checks`)).headers.get('etag')!;
  const unchanged = await fetch(`${base}/v1/checks`, { headers: { 'if-none-match': tag } });
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), '');
  assert.equal(big.headers.get('cache-control'), 'no-store');
});

test('on Vercel with no database attached, every address says so with a 503, and works once it is set', async (t) => {
  const env: Record<string, string | undefined> = {};
  const server = http.createServer(vercelHandler(env)).listen(0);
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const base = `http://localhost:${(server.address() as { port: number }).port}`;

  const before = await fetch(`${base}/health`);
  assert.equal(before.status, 503);
  assert.deepEqual(await before.json(), { error: 'No database is connected to this deployment yet.' });
  const head = await fetch(`${base}/v1/checks`, { method: 'HEAD' });
  assert.equal(head.status, 503);
  assert.equal(await head.text(), '');

  env.DATABASE_URL = URL_;
  assert.equal((await fetch(`${base}/health`)).status, 200, 'the missing-database answer is not remembered');
});
