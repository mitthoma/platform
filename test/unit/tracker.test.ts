// The tracker layer with the database replaced: every check on an uploaded
// scan, the statements a save makes, and how rows are shaped on the way out.
// What those statements do to real tables is covered by test/platform.test.ts.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CHECK, changes, checks, history, hostHistory, latestScan, saveDisputes, saveScan, validateScan } from '../../src/tracker.ts';

const AT = '2026-12-01T00:00:00Z';
const row = (host: string, extra: Record<string, unknown> = {}) => ({ sector: 'banks', name: 'Bank', host, status: 'pq', groups: ['X25519MLKEM768'], protocol: 'TLSv1.3', refusal: null, error: null, ...extra });
const scan = (results: unknown[], extra: Record<string, unknown> = {}) => ({ scannedAt: AT, scanner: { node: 'v24' }, results, ...extra });
const first = (r: Record<string, unknown>) => validateScan(scan([row('a.example', r)])).results[0];

describe('validateScan', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-18T12:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  test('returns the scan cleaned and in one shape', () => {
    expect(validateScan(scan([row('A.Example', { name: '  Bank  ', lastKnown: 'classical' })]))).toEqual({
      scannedAt: '2026-12-01T00:00:00.000Z',
      scanner: { node: 'v24' },
      results: [{ sector: 'banks', name: 'Bank', host: 'a.example', status: 'pq', groups: ['X25519MLKEM768'], protocol: 'TLSv1.3', refusal: null, error: null, lastKnown: 'classical' }],
    });
  });

  test.each([null, undefined, 'scan', 5, true])('%j is not a scan', (input) => {
    expect(() => validateScan(input)).toThrow('A scan is an object.');
  });

  test.each([undefined, null, 'yesterday', 1733011200000, '', []])('scannedAt %j is not a date', (scannedAt) => {
    expect(() => validateScan(scan([row('a.example')], { scannedAt }))).toThrow('scannedAt is not a date.');
    expect(() => validateScan([])).toThrow('scannedAt is not a date.');
  });

  test('a clock up to five minutes fast is allowed, and no more', () => {
    expect(validateScan(scan([row('a.example')], { scannedAt: '2026-12-18T12:05:00Z' })).scannedAt).toBe('2026-12-18T12:05:00.000Z');
    expect(() => validateScan(scan([row('a.example')], { scannedAt: '2026-12-18T12:05:00.001Z' }))).toThrow('scannedAt is in the future.');
  });

  test('any date format Date understands is normalized to ISO', () => {
    expect(validateScan(scan([row('a.example')], { scannedAt: '2026-12-01T01:00:00+01:00' })).scannedAt).toBe('2026-12-01T00:00:00.000Z');
  });

  test('a scan needs between 1 and 5000 results', () => {
    for (const results of [[], undefined, 'x', {}]) expect(() => validateScan(scan(results as unknown[]))).toThrow('A scan needs at least one result.');
    const many = Array.from({ length: 5000 }, (_, i) => row(`h${i}.example`));
    expect(validateScan(scan(many)).results).toHaveLength(5000);
    expect(() => validateScan(scan([...many, row('one-more.example')]))).toThrow('A scan may hold at most 5000 results.');
  });

  test.each([
    'xn--bcher-kva.example', 'a.co', 'sub.domain.example.com', `${'a'.repeat(63)}.example`, 'a-b.example', '1.example',
  ])('host %s is a host name', (host) => {
    expect(first({ host }).host).toBe(host);
  });

  test.each([
    'localhost', 'a.b', '-a.example', 'a-.example', `${'a'.repeat(64)}.example`, 'a..example', 'a.example.', 'a_b.example', 'a.example/x',
    '192.168.0.1', '', 42, null, `${'a.'.repeat(126)}example`,
  ])('host %j is refused', (host) => {
    expect(() => validateScan(scan([row('ok.example', { host })]))).toThrow(`results[0]: ${JSON.stringify(host)} is not a host name.`);
  });

  test('a row that is not an object is refused as having no host', () => {
    expect(() => validateScan(scan([row('a.example'), null]))).toThrow('results[1]: undefined is not a host name.');
  });

  test('the same host twice, in any case, is refused', () => {
    expect(() => validateScan(scan([row('a.example'), row('b.example'), row('A.EXAMPLE')]))).toThrow('results[2]: a.example appears twice.');
  });

  test.each(['Banks', '1banks', 'banks & more', '', `b${'x'.repeat(40)}`, 3, null])('sector %j is refused', (sector) => {
    expect(() => first({ sector })).toThrow(`results[0]: ${JSON.stringify(sector)} is not a sector id.`);
  });

  test('a sector id of up to 40 characters is fine', () => {
    expect(first({ sector: `b${'x'.repeat(39)}` }).sector).toHaveLength(40);
    expect(first({ sector: 'b' }).sector).toBe('b');
  });

  test('a name is required, trimmed, and at most 200 characters before trimming', () => {
    expect(first({ name: 'n'.repeat(200) }).name).toHaveLength(200);
    for (const name of ['', '   ', 'n'.repeat(201), 5, null, undefined]) expect(() => first({ name }), String(name)).toThrow('results[0]: name is missing or too long.');
  });

  test.each(['yes', 'PQ', '', null, 1])('status %j is refused', (status) => {
    expect(() => first({ status })).toThrow(`results[0]: ${JSON.stringify(status)} is not a status.`);
  });

  test('every status the tracker uses is accepted', () => {
    for (const status of ['pq', 'classical', 'unreachable']) expect(first({ status }).status).toBe(status);
  });

  test('groups keep up to ten names of up to 60 characters and drop the rest', () => {
    const long = 'g'.repeat(61);
    expect(first({ groups: ['a', 1, null, long, 'g'.repeat(60), 'b'] }).groups).toEqual(['a', 'g'.repeat(60), 'b']);
    expect(first({ groups: Array.from({ length: 12 }, (_, i) => `g${i}`) }).groups).toHaveLength(10);
    expect(first({ groups: 'X25519MLKEM768' }).groups).toEqual([]);
    expect(first({ groups: undefined }).groups).toEqual([]);
  });

  test('protocol, refusal and error are kept when they are short text, and dropped otherwise', () => {
    expect(first({ protocol: 'p'.repeat(20), refusal: 'r'.repeat(200), error: 'e'.repeat(200) })).toMatchObject({ protocol: 'p'.repeat(20), refusal: 'r'.repeat(200), error: 'e'.repeat(200) });
    expect(first({ protocol: 'p'.repeat(21), refusal: 'r'.repeat(201), error: 'e'.repeat(201) })).toMatchObject({ protocol: null, refusal: null, error: null });
    expect(first({ protocol: 1.3, refusal: {}, error: ['x'] })).toMatchObject({ protocol: null, refusal: null, error: null });
  });

  test('lastKnown is kept only when it is a status', () => {
    expect(first({ lastKnown: 'pq' }).lastKnown).toBe('pq');
    expect(first({ lastKnown: 'maybe' }).lastKnown).toBeNull();
    expect(first({}).lastKnown).toBeNull();
  });

  test('scanner details are kept when they are a small object', () => {
    expect(validateScan(scan([row('a.example')], { scanner: { a: 'x'.repeat(1900) } })).scanner).toEqual({ a: 'x'.repeat(1900) });
    expect(validateScan(scan([row('a.example')], { scanner: { a: 'x'.repeat(2000) } })).scanner).toEqual({});
    expect(validateScan(scan([row('a.example')], { scanner: 'v24' })).scanner).toEqual({});
    expect(validateScan(scan([row('a.example')], { scanner: undefined })).scanner).toEqual({});
  });
});

type Responder = (sql: string, params: unknown[] | undefined) => { rows?: unknown[]; rowCount?: number } | undefined;

function fakePool(respond: Responder = () => undefined) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      return { rows: [], rowCount: 0, ...respond(sql, params) };
    }),
    release: vi.fn(),
  };
  return { pool: { connect: vi.fn(async () => client), query: client.query }, calls, client };
}
const sqls = (calls: Array<{ sql: string }>) => calls.map((c) => c.sql);

describe('saveScan', () => {
  const opts = { vantage: 'github-actions', source: 'scan' as const, sectors: [{ id: 'retail', name: 'Retail' }, { id: 'banks', name: 'Banks' }] };

  test('a scan already held is found and nothing is written', async () => {
    const { pool, calls } = fakePool((sql) => (sql.startsWith('select id from runs') ? { rows: [{ id: '9' }] } : undefined));
    expect(await saveScan(pool as never, scan([row('a.example')]), opts)).toEqual({ runId: 9, saved: false, results: 0 });
    expect(sqls(calls)).toEqual(['begin', 'select id from runs where check_id = $1 and started_at = $2 and vantage = $3', 'commit']);
    expect(calls[1].params).toEqual([CHECK, '2026-12-01T00:00:00.000Z', 'github-actions']);
  });

  test('a bad scan is refused before the database is touched', async () => {
    const { pool } = fakePool();
    await expect(saveScan(pool as never, { scannedAt: AT, results: [] }, opts)).rejects.toThrow('at least one result');
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('a new scan writes sectors, organizations, assets, the run, its results, totals and changes, in one transaction', async () => {
    const { pool, calls } = fakePool((sql) => {
      if (sql.startsWith('insert into runs')) return { rows: [{ id: '7' }] };
      if (sql.includes('insert into results')) return { rowCount: 2 };
      return undefined;
    });
    const out = await saveScan(pool as never, scan([row('a.example'), row('b.example', { sector: 'unlisted', status: 'classical', lastKnown: 'pq' }), row('c.example')]), opts);
    expect(out).toEqual({ runId: 7, saved: true, results: 2 });

    const sectorCalls = calls.filter((c) => c.sql.startsWith('insert into sectors'));
    expect(sectorCalls.map((c) => c.params)).toEqual([['banks', 'Banks', 1, true], ['unlisted', 'unlisted', 0, false]]);

    const incoming = calls.find((c) => c.sql.startsWith('insert into incoming'))!;
    expect(incoming.params).toEqual([
      ['banks', 'unlisted', 'banks'],
      ['Bank', 'Bank', 'Bank'],
      ['a.example', 'b.example', 'c.example'],
      ['pq', 'classical', 'pq'],
      [
        JSON.stringify({ groups: ['X25519MLKEM768'], protocol: 'TLSv1.3', refusal: null, error: null, lastKnown: null }),
        JSON.stringify({ groups: ['X25519MLKEM768'], protocol: 'TLSv1.3', refusal: null, error: null, lastKnown: 'pq' }),
        JSON.stringify({ groups: ['X25519MLKEM768'], protocol: 'TLSv1.3', refusal: null, error: null, lastKnown: null }),
      ],
    ]);
    const run = calls.find((c) => c.sql.startsWith('insert into runs'))!;
    expect(run.params).toEqual([CHECK, '2026-12-01T00:00:00.000Z', 'github-actions', 'scan', '{"node":"v24"}']);

    const order = sqls(calls).map((s) => s.split(' ').slice(0, 3).join(' '));
    expect(order[0]).toBe('begin');
    expect(order.at(-1)).toBe('commit');
    expect(order.indexOf('insert into organizations')).toBeLessThan(order.indexOf('insert into assets'));
    expect(order.indexOf('delete from organizations')).toBeLessThan(order.indexOf('insert into runs'));
    expect(sqls(calls)).toContain('select write_run_totals($1)');
    // Nothing newer and nothing unsummarized, so the changes are added, not rebuilt.
    expect(sqls(calls).some((s) => s.startsWith('insert into changes'))).toBe(true);
    expect(sqls(calls)).not.toContain('select rebuild_changes($1)');
    const added = calls.find((c) => c.sql.startsWith('insert into changes'))!;
    expect(added.params).toEqual([7, CHECK, '2026-12-01T00:00:00.000Z']);
  });

  test('with no sector list, each sector is named after its id', async () => {
    const { pool, calls } = fakePool((sql) => (sql.startsWith('insert into runs') ? { rows: [{ id: 1 }] } : undefined));
    await saveScan(pool as never, scan([row('a.example')]), { vantage: 'laptop', source: 'upload' });
    expect(calls.filter((c) => c.sql.startsWith('insert into sectors')).map((c) => c.params)).toEqual([['banks', 'banks', 0, false]]);
  });

  test('the result count is zero when the driver reports none', async () => {
    const { pool } = fakePool((sql) => (sql.startsWith('insert into runs') ? { rows: [{ id: 1 }] } : sql.includes('insert into results') ? { rowCount: undefined } : undefined));
    expect((await saveScan(pool as never, scan([row('a.example')]), opts)).results).toBe(0);
  });

  test('a scan older than one already stored rebuilds the changes', async () => {
    const { pool, calls } = fakePool((sql) => {
      if (sql.startsWith('insert into runs')) return { rows: [{ id: 2 }] };
      if (sql.startsWith('select 1 from runs')) return { rows: [{ '?column?': 1 }] };
      return undefined;
    });
    await saveScan(pool as never, scan([row('a.example')]), opts);
    expect(sqls(calls)).toContain('select rebuild_changes($1)');
    expect(sqls(calls).some((s) => s.startsWith('insert into changes'))).toBe(false);
  });

  test('a run found without totals is filled in, and the changes rebuilt', async () => {
    const { pool, calls } = fakePool((sql) => {
      if (sql.startsWith('insert into runs')) return { rows: [{ id: 3 }] };
      if (sql.trim().startsWith('select write_run_totals(ru.id)')) return { rows: [{ write_run_totals: '' }] };
      return undefined;
    });
    await saveScan(pool as never, scan([row('a.example')]), opts);
    expect(sqls(calls)).toContain('select rebuild_changes($1)');
  });

  test('a failure part way rolls the whole scan back', async () => {
    const { pool, calls, client } = fakePool((sql) => {
      if (sql.startsWith('insert into runs')) throw new Error('insert failed');
      return undefined;
    });
    await expect(saveScan(pool as never, scan([row('a.example')]), opts)).rejects.toThrow('insert failed');
    expect(sqls(calls).at(-1)).toBe('rollback');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});

describe('saveDisputes', () => {
  test('replaces the list, lowercases hosts, and reports the ones that are not tracked', async () => {
    const { pool, calls } = fakePool((sql, params) => (sql.startsWith('select id from assets') ? { rows: params?.[0] === 'a.example' ? [{ id: 5 }] : [] } : undefined));
    const out = await saveDisputes(pool as never, [
      { host: 'A.Example', seen: 'pq', from: 'second network', date: '2026-12-01', note: 'saw pq' },
      { host: 'gone.example', seen: 'pq', from: 'x', date: '2026-12-01', note: 'n' },
    ]);
    expect(out).toEqual({ saved: 1, unknownHosts: ['gone.example'] });
    expect(sqls(calls)[1]).toBe('delete from disputes where check_id = $1');
    const insert = calls.find((c) => c.sql.startsWith('insert into disputes'))!;
    expect(insert.params).toEqual([5, CHECK, 'pq', 'second network', '2026-12-01', 'saw pq']);
    expect(sqls(calls).at(-1)).toBe('commit');
  });

  test('an empty list clears every dispute', async () => {
    const { pool, calls } = fakePool();
    expect(await saveDisputes(pool as never, [])).toEqual({ saved: 0, unknownHosts: [] });
    expect(sqls(calls)).toEqual(['begin', 'delete from disputes where check_id = $1', 'commit']);
  });
});

describe('checks', () => {
  test('lists every check with its last run and run count, in one query', async () => {
    const rows = [{ id: CHECK, layer: 'public-surface', assetKind: 'host', title: 't', question: 'q', lastRun: null, runs: 0 }];
    const query = vi.fn().mockResolvedValue({ rows });
    expect(await checks({ query } as never)).toBe(rows);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toMatch(/from checks c order by c\.id/);
  });
});

describe('latestScan', () => {
  const run = { id: 1, started_at: new Date(AT), vantage: 'github-actions', tool: { node: 'v24' } };
  const result = (extra: Record<string, unknown>) => ({ sector: 'banks', name: 'Bank', host: 'a.example', status: 'pq', detail: { groups: ['g'], protocol: 'TLSv1.3', refusal: null, error: null }, dispute_note: null, dispute_seen: null, ...extra });

  test('is null before the first scan, and can be asked for one vantage', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    expect(await latestScan({ query } as never)).toBeNull();
    expect(query.mock.calls[0][1]).toEqual([CHECK, null]);
    await latestScan({ query } as never, 'laptop');
    expect(query.mock.calls[1][1]).toEqual([CHECK, 'laptop']);
  });

  test('is shaped like the tracker\'s data/latest.json, with disputes flagged and nothing rewritten', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [run] }).mockResolvedValueOnce({
      rows: [
        result({}),
        result({ host: 'b.example', status: 'classical', dispute_note: 'saw pq', dispute_seen: 'pq' }),
        result({ host: 'c.example', status: 'pq', dispute_note: 'saw pq too', dispute_seen: 'pq' }),
        result({ host: 'd.example', status: 'unreachable', dispute_note: 'saw pq', dispute_seen: 'pq', detail: { lastKnown: 'pq' } }),
        result({ host: 'e.example', detail: null }),
      ],
    });
    const out = await latestScan({ query } as never);
    expect(out).toEqual({
      scannedAt: '2026-12-01T00:00:00.000Z',
      vantage: 'github-actions',
      scanner: { node: 'v24' },
      results: [
        { sector: 'banks', name: 'Bank', host: 'a.example', status: 'pq', groups: ['g'], protocol: 'TLSv1.3', refusal: null, error: null },
        { sector: 'banks', name: 'Bank', host: 'b.example', status: 'classical', groups: ['g'], protocol: 'TLSv1.3', refusal: null, error: null, disputed: 'saw pq' },
        { sector: 'banks', name: 'Bank', host: 'c.example', status: 'pq', groups: ['g'], protocol: 'TLSv1.3', refusal: null, error: null },
        { sector: 'banks', name: 'Bank', host: 'd.example', status: 'unreachable', groups: [], protocol: null, refusal: null, error: null, lastKnown: 'pq' },
        { sector: 'banks', name: 'Bank', host: 'e.example', status: 'pq', groups: [], protocol: null, refusal: null, error: null },
      ],
    });
    expect(query.mock.calls[1][1]).toEqual([1]);
  });
});

describe('history', () => {
  test('adds the stored totals up per run, oldest first, with each sector\'s count and pq count', async () => {
    const d1 = new Date('2026-12-01T00:00:00Z');
    const d2 = new Date('2026-12-02T00:00:00Z');
    const query = vi.fn().mockResolvedValue({
      rows: [
        { id: 1, started_at: d1, outcome: 'pq', sector: 'banks', n: 2 },
        { id: 1, started_at: d1, outcome: 'classical', sector: 'banks', n: 1 },
        { id: 1, started_at: d1, outcome: 'unreachable', sector: 'retail', n: 4 },
        { id: 2, started_at: d2, outcome: 'pq', sector: 'retail', n: 3 },
        // Two runs at the same moment from different places are two entries.
        { id: 3, started_at: d2, outcome: 'classical', sector: 'banks', n: 1 },
      ],
    });
    expect(await history({ query } as never)).toEqual([
      { date: d1.toISOString(), total: 7, pq: 2, classical: 1, unreachable: 4, sectors: { banks: { total: 3, pq: 2 }, retail: { total: 4, pq: 0 } } },
      { date: d2.toISOString(), total: 3, pq: 3, classical: 0, unreachable: 0, sectors: { retail: { total: 3, pq: 3 } } },
      { date: d2.toISOString(), total: 1, pq: 0, classical: 1, unreachable: 0, sectors: { banks: { total: 1, pq: 0 } } },
    ]);
    expect(query.mock.calls[0][1]).toEqual([CHECK]);
  });

  test('is empty with no runs', async () => {
    expect(await history({ query: vi.fn().mockResolvedValue({ rows: [] }) } as never)).toEqual([]);
  });
});

describe('changes', () => {
  test('is shaped like data/changes.json', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ changed_at: new Date(AT), sector: 'banks', name: 'Bank', host: 'a.example', from_outcome: 'classical', to_outcome: 'pq' }] });
    expect(await changes({ query } as never)).toEqual([{ date: '2026-12-01T00:00:00.000Z', sector: 'banks', name: 'Bank', host: 'a.example', from: 'classical', to: 'pq' }]);
  });
});

describe('hostHistory', () => {
  test('is null for a host that is not tracked, and looks it up in lowercase', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    expect(await hostHistory({ query } as never, 'NoBody.Example')).toBeNull();
    expect(query.mock.calls[0][1]).toEqual(['nobody.example']);
    expect(query).toHaveBeenCalledTimes(1);
  });

  test('lists every answer, oldest first, without the internal id', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 5, host: 'a.example', name: 'Bank', sector: 'banks' }] })
      .mockResolvedValueOnce({
        rows: [
          { started_at: new Date(AT), vantage: 'github-actions', outcome: 'classical', detail: { groups: [], protocol: 'TLSv1.3', refusal: 'ERR' } },
          { started_at: new Date('2026-12-02T00:00:00Z'), vantage: 'github-actions', outcome: 'unreachable', detail: null },
        ],
      });
    expect(await hostHistory({ query } as never, 'a.example')).toEqual({
      host: 'a.example', name: 'Bank', sector: 'banks',
      answers: [
        { date: '2026-12-01T00:00:00.000Z', vantage: 'github-actions', status: 'classical', groups: [], protocol: 'TLSv1.3', refusal: 'ERR' },
        { date: '2026-12-02T00:00:00.000Z', vantage: 'github-actions', status: 'unreachable', groups: [], protocol: null, refusal: null },
      ],
    });
    expect(query.mock.calls[1][1]).toEqual([5, CHECK]);
  });
});
