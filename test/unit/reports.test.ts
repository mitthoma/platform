// Reports without a database: the checks on what a job sends, the token
// setting, and how rows are shaped on the way out.

import { describe, expect, test, vi } from 'vitest';
import { isSlug, MAX_LISTED, parseTokens, productExists, products, reports, saveReport, validateReport } from '../../src/reports.ts';

const NOW = new Date('2026-12-18T12:00:00Z');
const base = { kind: 'eval', ranAt: '2026-12-18T08:17:00Z', ok: true };
const valid = (extra: Record<string, unknown>) => validateReport({ ...base, ...extra }, NOW);
const refused = (extra: Record<string, unknown>) => () => validateReport({ ...base, ...extra }, NOW);

describe('isSlug', () => {
  test.each([
    ['ab', true], ['grounded', true], ['pq-tracker', true], ['a1', true], [`a${'b'.repeat(39)}`, true],
    ['a', false], [`a${'b'.repeat(40)}`, false], ['1a', false], ['-a', false], ['Ab', false], ['a_b', false], ['a b', false], ['', false],
  ])('%j is %s', (text, expected) => expect(isSlug(text)).toBe(expected));
});

describe('validateReport', () => {
  test('the smallest report gets every optional field as null', () => {
    expect(validateReport(base, NOW)).toEqual({ kind: 'eval', ranAt: '2026-12-18T08:17:00.000Z', ok: true, commit: null, url: null, costUsd: null, figures: {}, note: null });
  });

  test('explicit nulls are the same as leaving a field out', () => {
    expect(valid({ commit: null, url: null, costUsd: null, figures: null, note: null })).toEqual(validateReport(base, NOW));
  });

  test('uses the real clock when none is given', () => {
    expect(validateReport({ ...base, ranAt: '2020-01-01T00:00:00Z' }).ranAt).toBe('2020-01-01T00:00:00.000Z');
    expect(() => validateReport({ ...base, ranAt: '2999-01-01T00:00:00Z' })).toThrow('ranAt is in the future.');
  });

  test.each([null, undefined, 1, 'text', [], true])('%j is not a report', (input) => {
    expect(() => validateReport(input, NOW)).toThrow('A report is an object.');
  });

  test.each(['Eval', 'e', `e${'x'.repeat(40)}`, 'eval run', '', 1, null])('kind %j is refused', (kind) => {
    expect(refused({ kind })).toThrow('kind must be a short lowercase name, like "eval".');
  });

  test.each([
    '2026-12-18T08:17:00Z', '2026-12-18T08:17:00.1Z', '2026-12-18T08:17:00.12Z', '2026-12-18T08:17:00.123Z',
  ])('ranAt %s is a UTC time', (ranAt) => {
    expect(valid({ ranAt }).ranAt).toBe(new Date(ranAt).toISOString());
  });

  test.each([
    'yesterday', '2026-12-18', '2026-12-18T08:17Z', '2026-12-18T08:17:00', '2026-12-18T08:17:00.1234Z', '2026-12-18 08:17:00Z',
    '2026-12-18T08:17:00+00:00', '2026-13-45T08:17:00Z', '2026-12-18T25:00:00Z', 1734500000000, null,
  ])('ranAt %j is refused', (ranAt) => {
    expect(refused({ ranAt })).toThrow('ranAt must be a UTC time like 2026-12-17T08:17:00Z.');
  });

  test('a clock up to ten minutes fast is allowed, and no more', () => {
    expect(valid({ ranAt: '2026-12-18T12:10:00Z' }).ranAt).toBe('2026-12-18T12:10:00.000Z');
    expect(refused({ ranAt: '2026-12-18T12:10:00.001Z' })).toThrow('ranAt is in the future.');
  });

  test.each(['yes', 1, 0, null, 'true'])('ok %j is refused', (ok) => {
    expect(refused({ ok })).toThrow('ok must be true or false.');
  });

  test('commit is 7 to 40 lowercase hex characters', () => {
    expect(valid({ commit: 'abcdef0' }).commit).toBe('abcdef0');
    expect(valid({ commit: 'a'.repeat(40) }).commit).toBe('a'.repeat(40));
    expect(refused({ commit: 'abcdef' })).toThrow('commit must be 7 to 40 hex characters.');
    expect(refused({ commit: 'ABCDEF0' })).toThrow('commit must be 7 to 40 hex characters.');
    expect(refused({ commit: 'g'.repeat(7) })).toThrow('commit must be 7 to 40 hex characters.');
    expect(refused({ commit: 'a'.repeat(41) })).toThrow('commit is longer than 40 characters.');
    expect(refused({ commit: 1234567 })).toThrow('commit must be text.');
    expect(refused({ commit: '   ' })).toThrow('commit must be text.');
  });

  test('url is an https address of at most 500 characters', () => {
    expect(valid({ url: 'https://github.com/x' }).url).toBe('https://github.com/x');
    const long = `https://e.com/${'a'.repeat(500 - 14)}`;
    expect(long).toHaveLength(500);
    expect(valid({ url: long }).url).toBe(long);
    expect(refused({ url: `${long}a` })).toThrow('url is longer than 500 characters.');
    expect(refused({ url: 'not an address' })).toThrow('url is not an address.');
    expect(refused({ url: 'http://github.com/x' })).toThrow('url must be https.');
    expect(refused({ url: 'ftp://github.com/x' })).toThrow('url must be https.');
    expect(refused({ url: 'javascript:alert(1)' })).toThrow('url must be https.');
    expect(refused({ url: '' })).toThrow('url must be text.');
  });

  test('costUsd is dollars from 0 to 100,000, kept to four places', () => {
    expect(valid({ costUsd: 0 }).costUsd).toBe(0);
    expect(valid({ costUsd: 100000 }).costUsd).toBe(100000);
    expect(valid({ costUsd: 0.43215 }).costUsd).toBe(0.4322);
    expect(valid({ costUsd: 0.00004 }).costUsd).toBe(0);
    for (const costUsd of [-0.01, 100000.01, Number.POSITIVE_INFINITY, Number.NaN, '1', true]) {
      expect(refused({ costUsd }), String(costUsd)).toThrow('costUsd must be a number of dollars, zero or more.');
    }
  });

  test('figures are up to 40 named finite numbers, kept in the order sent', () => {
    const forty = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, i]));
    expect(Object.keys(valid({ figures: forty }).figures)).toEqual(Object.keys(forty));
    expect(valid({ figures: { 'a.b_c-d': -1.5, Z9: 0 } }).figures).toEqual({ 'a.b_c-d': -1.5, Z9: 0 });
    expect(valid({ figures: { [`a${'b'.repeat(59)}`]: 1 } }).figures).toHaveProperty(`a${'b'.repeat(59)}`);
    expect(refused({ figures: { ...forty, extra: 1 } })).toThrow('figures has more than 40 entries.');
    expect(refused({ figures: [1] })).toThrow('figures must be an object of named numbers.');
    expect(refused({ figures: 'x' })).toThrow('figures must be an object of named numbers.');
    expect(refused({ figures: { '1st': 1 } })).toThrow('figures: "1st" is not a usable name.');
    expect(refused({ figures: { [`a${'b'.repeat(60)}`]: 1 } })).toThrow('is not a usable name.');
    expect(refused({ figures: { 'has space': 1 } })).toThrow('figures: "has space" is not a usable name.');
    expect(refused({ figures: { score: Number.POSITIVE_INFINITY } })).toThrow('figures.score must be a number.');
    expect(refused({ figures: { score: null } })).toThrow('figures.score must be a number.');
  });

  test('a bad figure name is quoted, cut to 60 characters', () => {
    const name = `!${'x'.repeat(100)}`;
    expect(refused({ figures: { [name]: 1 } })).toThrow(`figures: ${JSON.stringify(name.slice(0, 60))} is not a usable name.`);
  });

  test('note is text of at most 300 characters', () => {
    expect(valid({ note: 'n'.repeat(300) }).note).toHaveLength(300);
    expect(refused({ note: 'n'.repeat(301) })).toThrow('note is longer than 300 characters.');
    expect(refused({ note: 5 })).toThrow('note must be text.');
    expect(refused({ note: '\n\t ' })).toThrow('note must be text.');
  });

  test('fields it does not know are dropped', () => {
    expect(valid({ secret: 'x', product: 'other' })).not.toHaveProperty('secret');
  });
});

describe('parseTokens', () => {
  const T = 't'.repeat(24);
  test('reads an empty or missing setting as no tokens', () => {
    expect(parseTokens(undefined).size).toBe(0);
    expect(parseTokens('').size).toBe(0);
    expect(parseTokens(' , ,, ').size).toBe(0);
  });

  test('trims around entries, names and tokens', () => {
    expect([...parseTokens(` grounded = ${T} ,, nightshift=${T}x ,`)]).toEqual([['grounded', T], ['nightshift', `${T}x`]]);
  });

  test('a token of exactly 24 characters is enough, and one of 23 is not', () => {
    expect(parseTokens(`grounded=${T}`).get('grounded')).toBe(T);
    expect(() => parseTokens(`grounded=${T.slice(1)}`)).toThrow('REPORT_TOKENS: the token for grounded is shorter than 24 characters.');
  });

  test.each([T, `=${T}`, `Grounded=${T}`, `a=${T}`, `x y=${T}`])('%j is not product=token', (setting) => {
    expect(() => parseTokens(setting)).toThrow('REPORT_TOKENS: each entry is product=token, and one is not.');
  });

  test('an empty token is too short, and a repeated product is refused', () => {
    expect(() => parseTokens('grounded=')).toThrow('shorter than 24');
    expect(() => parseTokens(`grounded=${T},grounded=${T}`)).toThrow('REPORT_TOKENS: grounded is listed twice.');
  });

  test('no message repeats a token', () => {
    for (const setting of ['grounded=secretbutshort', 'secretbutshort']) {
      try { parseTokens(setting); } catch (err) { expect((err as Error).message).not.toContain('secretbutshort'); }
    }
  });
});

const row = (extra: Record<string, unknown> = {}) => ({
  product_id: 'grounded', kind: 'eval', ran_at: new Date('2026-12-17T08:17:00Z'), ok: true, commit_sha: 'abcdef0',
  url: 'https://x.example', cost_usd: '0.4300', figures: { a: 1 }, note: null, ...extra,
});
const shaped = { kind: 'eval', ranAt: '2026-12-17T08:17:00.000Z', ok: true, commit: 'abcdef0', url: 'https://x.example', costUsd: 0.43, figures: { a: 1 }, note: null };

describe('database functions, with the database replaced', () => {
  test('productExists is true for exactly one row', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [] });
    expect(await productExists({ query } as never, 'grounded')).toBe(true);
    expect(await productExists({ query } as never, 'nope')).toBe(false);
    expect(query).toHaveBeenCalledWith('select 1 from products where id = $1', ['grounded']);
  });

  test('saveReport validates first, writes every column, and says whether a row was added', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ id: 1 }] }).mockResolvedValueOnce({ rows: [] });
    const input = { ...base, commit: 'abcdef0', url: 'https://x.example', costUsd: 1.23456, figures: { a: 1 }, note: 'hi' };
    expect(await saveReport({ query } as never, 'grounded', input, NOW)).toEqual({ saved: true, product: 'grounded', kind: 'eval', ranAt: '2026-12-18T08:17:00.000Z' });
    expect(query.mock.calls[0][0]).toMatch(/on conflict \(product_id, kind, ran_at\) do nothing returning id/);
    expect(query.mock.calls[0][1]).toEqual(['grounded', 'eval', '2026-12-18T08:17:00.000Z', true, 'abcdef0', 'https://x.example', 1.2346, '{"a":1}', 'hi']);
    expect((await saveReport({ query } as never, 'grounded', input, NOW)).saved).toBe(false);
  });

  test('saveReport writes nothing when the report is bad', async () => {
    const query = vi.fn();
    await expect(saveReport({ query } as never, 'grounded', { kind: 'eval' }, NOW)).rejects.toThrow('ranAt must be');
    expect(query).not.toHaveBeenCalled();
  });

  test('products pairs each product with its newest report of each kind, turning money back into numbers', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 'grounded', name: 'Grounded', repo: 'https://github.com/mitthoma/grounded', live_url: 'https://g.example' }, { id: 'nightshift', name: 'nightshift', repo: 'https://github.com/mitthoma/nightshift', live_url: null }] })
      .mockResolvedValueOnce({ rows: [row(), row({ kind: 'refresh', cost_usd: null }), row({ product_id: 'other' })] });
    expect(await products({ query } as never)).toEqual([
      { id: 'grounded', name: 'Grounded', repo: 'https://github.com/mitthoma/grounded', liveUrl: 'https://g.example', latest: [shaped, { ...shaped, kind: 'refresh', costUsd: null }] },
      { id: 'nightshift', name: 'nightshift', repo: 'https://github.com/mitthoma/nightshift', liveUrl: null, latest: [] },
    ]);
    expect(query.mock.calls[1][0]).toMatch(/distinct on \(product_id, kind\)/);
  });

  test('reports is null for no such product, and otherwise lists at most 100, of one kind or all', async () => {
    const missing = vi.fn().mockResolvedValueOnce({ rows: [] });
    expect(await reports({ query: missing } as never, 'nope')).toBeNull();
    expect(missing).toHaveBeenCalledTimes(1);

    const query = vi.fn().mockResolvedValue({ rows: [{}] });
    query.mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [row()] });
    expect(await reports({ query } as never, 'grounded')).toEqual([shaped]);
    expect(query.mock.calls[1][0]).toContain(`limit ${MAX_LISTED}`);
    expect(query.mock.calls[1][1]).toEqual(['grounded', null]);

    query.mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [] });
    expect(await reports({ query } as never, 'grounded', 'eval')).toEqual([]);
    expect(query.mock.calls[3][1]).toEqual(['grounded', 'eval']);
    expect(MAX_LISTED).toBe(100);
  });
});
