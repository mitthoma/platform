// The scheduled check that opens an issue for each late product, with the
// platform and GitHub replaced by a fake fetch.

import { describe, expect, test, vi } from 'vitest';
// @ts-expect-error a plain JavaScript module with no types
import { issueBody, plan, run, titleFor } from '../../scripts/stale-issues.mjs';

const product = (id: string, late: boolean, extra: Record<string, unknown> = {}) => ({
  id, name: id, repo: `https://github.com/mitthoma/${id}`, lastRun: '2026-12-16T08:17:00.000Z', expectedWithinHours: 36,
  lateSince: late ? '2026-12-17T20:17:00.000Z' : null, late, ...extra,
});
const ENV = { PLATFORM_URL: 'https://platform.example/', GITHUB_TOKEN: 'gh-token', GITHUB_REPOSITORY: 'mitthoma/platform' };

type Call = { url: string; method: string; body?: unknown; headers?: Record<string, string> };

function fakeFetch(answers: { status?: unknown; statusCode?: number; issues?: unknown[][]; failOn?: (c: Call) => number | undefined } = {}) {
  const calls: Call[] = [];
  let page = 0;
  const http = vi.fn(async (url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => {
    const call: Call = { url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers };
    calls.push(call);
    const fail = answers.failOn?.(call);
    const reply = (data: unknown, status = 200) => ({ ok: status < 300, status, json: async () => data });
    if (fail) return reply({}, fail);
    if (url.endsWith('/v1/status')) return reply(answers.status ?? [], answers.statusCode ?? 200);
    if (url.includes('/issues?state=open')) return reply(answers.issues?.[page++] ?? []);
    if (call.method === 'POST' && url.endsWith('/issues')) return reply({ number: 100 + calls.length });
    return reply({});
  });
  return { http, calls };
}

describe('titleFor and issueBody', () => {
  test('the title names the product', () => {
    expect(titleFor('grounded')).toBe('grounded is late');
  });

  test('the body carries a marker, the last run, the allowance and where to look', () => {
    expect(issueBody(product('grounded', true, { name: 'Grounded' }))).toBe([
      '<!-- stale-product:grounded -->',
      '**Grounded** has not sent a run since 2026-12-16T08:17:00.000Z. It is expected at least every 36 hours, so it has been late since 2026-12-17T20:17:00.000Z.',
      '',
      'Look at the scheduled job in https://github.com/mitthoma/grounded/actions. This issue closes itself once a new run reaches the platform.',
    ].join('\n'));
  });

  test('a product that never ran says so', () => {
    expect(issueBody(product('agent-access-audit', true, { lastRun: null, lateSince: null }))).toContain('has never sent a run, and is expected at least every 36 hours.');
  });
});

describe('plan', () => {
  test('opens one issue per late product with none open, and closes every open one for a product that caught up', () => {
    const lateA = product('a', true);
    const lateB = product('b', true);
    const fine = product('c', false);
    const issues = [
      { number: 1, title: titleFor('b'), body: '' },
      { number: 2, title: titleFor('c'), body: '' },
      { number: 3, title: 'renamed', body: `text <!-- stale-product:c --> more` },
      { number: 4, title: 'unrelated', body: null },
    ];
    expect(plan([lateA, lateB, fine], issues)).toEqual({ open: [lateA], close: [{ product: fine, issue: issues[1] }, { product: fine, issue: issues[2] }] });
  });

  test('a marker for a product whose name starts the same is not mistaken for it', () => {
    expect(plan([product('pq', true)], [{ number: 1, title: 'x', body: '<!-- stale-product:pq-tracker -->' }]).open).toHaveLength(1);
  });

  test('nothing to do with nothing late and nothing open', () => {
    expect(plan([product('a', false)], [])).toEqual({ open: [], close: [] });
    expect(plan([], [{ number: 1, title: titleFor('a') }])).toEqual({ open: [], close: [] });
  });
});

describe('run', () => {
  test('does nothing, and calls nothing, without PLATFORM_URL', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { http } = fakeFetch();
    expect(await run({}, http)).toEqual({ open: [], close: [] });
    expect(await run({ PLATFORM_URL: '' }, http)).toEqual({ open: [], close: [] });
    expect(http).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('PLATFORM_URL is not set. Nothing to check.');
  });

  test('stops when the platform does not answer well', async () => {
    await expect(run(ENV, fakeFetch({ statusCode: 503 }).http)).rejects.toThrow('The platform answered 503 for /v1/status.');
    await expect(run(ENV, fakeFetch({ status: { not: 'a list' } }).http)).rejects.toThrow('/v1/status did not answer with a list.');
  });

  test('needs the repository and a token for GitHub', async () => {
    await expect(run({ PLATFORM_URL: 'https://p.example' }, fakeFetch().http)).rejects.toThrow('GITHUB_REPOSITORY and GITHUB_TOKEN are needed.');
    await expect(run({ PLATFORM_URL: 'https://p.example', GITHUB_REPOSITORY: 'a/b' }, fakeFetch().http)).rejects.toThrow('GITHUB_REPOSITORY and GITHUB_TOKEN are needed.');
  });

  test('opens an issue for a newly late product, with GitHub\'s headers, and skips pull requests when reading what is open', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { http, calls } = fakeFetch({
      status: [product('pq-tracker', true), product('grounded', true), product('nightshift', false)],
      issues: [[{ number: 3, title: titleFor('grounded'), body: '' }, { number: 4, title: titleFor('pq-tracker'), pull_request: {} }]],
    });
    const out = await run(ENV, http);
    expect(out.open.map((p: { id: string }) => p.id)).toEqual(['pq-tracker']);
    expect(calls[0]).toMatchObject({ url: 'https://platform.example/v1/status', method: 'GET', headers: { accept: 'application/json' } });
    expect(calls[1].url).toBe('https://api.github.com/repos/mitthoma/platform/issues?state=open&per_page=100&page=1');
    expect(calls[1].headers).toEqual({ accept: 'application/vnd.github+json', authorization: 'Bearer gh-token', 'x-github-api-version': '2022-11-28', 'content-type': 'application/json' });
    const opened = calls.filter((c) => c.method === 'POST');
    expect(opened).toEqual([expect.objectContaining({ url: 'https://api.github.com/repos/mitthoma/platform/issues', body: { title: 'pq-tracker is late', body: issueBody(product('pq-tracker', true)) } })]);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^Opened #\d+: pq-tracker is late\.$/));
  });

  test('reads every page of open issues', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const full = Array.from({ length: 100 }, (_, i) => ({ number: i + 10, title: `other ${i}`, body: '' }));
    const { http, calls } = fakeFetch({ status: [product('grounded', true)], issues: [full, [{ number: 500, title: titleFor('grounded'), body: '' }]] });
    expect((await run(ENV, http)).open).toEqual([]);
    expect(calls.filter((c) => c.url.includes('state=open')).map((c) => c.url.at(-1))).toEqual(['1', '2']);
  });

  test('comments on and closes the issue of a product that caught up', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { http, calls } = fakeFetch({ status: [product('grounded', false), product('nightshift', false, { lastRun: null })], issues: [[{ number: 7, title: titleFor('grounded'), body: '' }, { number: 8, title: titleFor('nightshift'), body: '' }]] });
    await run(ENV, http);
    const writes = calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.url.replace('https://api.github.com/repos/mitthoma/platform', ''), c.body]);
    expect(writes).toEqual([
      ['POST', '/issues/7/comments', { body: 'Caught up. Last run: 2026-12-16T08:17:00.000Z.' }],
      ['PATCH', '/issues/7', { state: 'closed', state_reason: 'completed' }],
      ['POST', '/issues/8/comments', { body: 'Caught up. Last run: none on record.' }],
      ['PATCH', '/issues/8', { state: 'closed', state_reason: 'completed' }],
    ]);
    expect(log).toHaveBeenCalledWith('Closed #7: grounded caught up.');
  });

  test('says when there is nothing to open or close', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await run(ENV, fakeFetch({ status: [product('grounded', false)] }).http);
    expect(log).toHaveBeenCalledWith('Nothing to open or close.');
  });

  test('a GitHub error stops the run and names the call', async () => {
    const { http } = fakeFetch({ status: [product('grounded', true)], failOn: (c) => (c.method === 'POST' ? 403 : undefined) });
    await expect(run(ENV, http)).rejects.toThrow('GitHub answered 403 for POST /issues.');
    const reading = fakeFetch({ status: [product('grounded', true)], failOn: (c) => (c.url.includes('state=open') ? 500 : undefined) });
    await expect(run(ENV, reading.http)).rejects.toThrow('GitHub answered 500 for GET /issues?state=open&per_page=100&page=1.');
  });
});
