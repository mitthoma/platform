// The two commands that load the tracker's committed history: one straight
// into the database (import-tracker), one through a running API
// (send-history). git, the network and the database are replaced.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const execFileSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync, default: { execFileSync } }));

const tracker = vi.hoisted(() => ({ saveScan: vi.fn(), saveDisputes: vi.fn(), history: vi.fn(), changes: vi.fn() }));
vi.mock('../../src/tracker.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), ...tracker }));

/** Pretends to be `git -C <repo> ...` over a list of commits, each with its own data/latest.json. */
function fakeGit(versions: Array<[string, unknown]>) {
  execFileSync.mockImplementation((cmd: string, args: string[]) => {
    expect(cmd).toBe('git');
    const [, , sub, ...rest] = args;
    if (sub === 'log') {
      expect(rest).toEqual(['--reverse', '--format=%H', '--', 'data/latest.json']);
      return `${versions.map(([sha]) => sha).join('\n')}\n`;
    }
    if (sub === 'show') {
      const sha = rest[0].replace(/:data\/latest\.json$/, '');
      const found = versions.find(([s]) => s === sha);
      if (!found) throw new Error(`no such commit ${sha}`);
      return JSON.stringify(found[1]);
    }
    throw new Error(`unexpected git ${sub}`);
  });
}

const placeholder = { scannedAt: null, results: [] };
const scanAt = (at: string) => ({ scannedAt: at, results: [{ sector: 'banks', name: 'a', host: 'a.example', status: 'pq' }] });

beforeEach(() => {
  vi.resetModules();
  execFileSync.mockReset();
  for (const fn of Object.values(tracker)) fn.mockReset();
});

describe('send-history', () => {
  const argv = process.argv;
  let exit: ReturnType<typeof vi.spyOn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('PLATFORM_URL', 'https://platform.example//');
    vi.stubEnv('INGEST_TOKEN', 'tok');
    process.argv = ['node', 'send-history.ts', '/repo'];
  });
  afterEach(() => { process.argv = argv; });

  const run = () => import('../../src/send-history.ts');

  test.each([
    ['no repo', () => { process.argv = ['node', 'send-history.ts']; }],
    ['no address', () => vi.stubEnv('PLATFORM_URL', '')],
    ['no token', () => vi.stubEnv('INGEST_TOKEN', '')],
  ])('with %s it prints the usage and exits 2', async (_name, setup) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    setup();
    await expect(run()).rejects.toThrow('exit 2');
    expect(err).toHaveBeenCalledWith('Usage: PLATFORM_URL=... INGEST_TOKEN=... node src/send-history.ts /path/to/pq-tracker');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('posts every committed scan oldest first, skips the placeholder, and counts what was new', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    fakeGit([['c0', placeholder], ['c1', scanAt('2026-12-01T00:00:00Z')], ['c2', scanAt('2026-12-02T00:00:00Z')]]);
    fetchMock.mockResolvedValueOnce({ status: 200 }).mockResolvedValueOnce({ status: 201 });
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://platform.example/v1/checks/pq-key-exchange/runs');
    expect(init).toEqual({ method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify(scanAt('2026-12-01T00:00:00Z')) });
    expect(log.mock.calls.map((c) => c[0])).toEqual(['had     2026-12-01T00:00:00Z', 'saved   2026-12-02T00:00:00Z', '1 new of 3 committed scans.']);
    expect(execFileSync.mock.calls[0][1].slice(0, 2)).toEqual(['-C', '/repo']);
    expect(exit).not.toHaveBeenCalled();
  });

  test('stops with exit 1 at the first scan the API does not take', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeGit([['c1', scanAt('2026-12-01T00:00:00Z')], ['c2', scanAt('2026-12-02T00:00:00Z')]]);
    fetchMock.mockResolvedValueOnce({ status: 422, text: async () => `{"error":"${'x'.repeat(300)}"}` });
    await expect(run()).rejects.toThrow('exit 1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const message = err.mock.calls[0][0] as string;
    expect(message.startsWith('2026-12-01T00:00:00Z: the API answered 422 {"error":"xxx')).toBe(true);
    expect(message.length).toBeLessThan(260);
  });

  test('with no commits it says so', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    fakeGit([]);
    await run();
    expect(log).toHaveBeenCalledWith('0 new of 0 committed scans.');
  });
});

describe('importTracker', () => {
  let repo: string;
  const write = (name: string, data: unknown) => fs.writeFileSync(path.join(repo, 'data', name), JSON.stringify(data));

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-tracker-'));
    fs.mkdirSync(path.join(repo, 'data'));
    write('sites.json', { sectors: [{ id: 'banks', name: 'Banks', extra: 'ignored' }, { id: 'retail', name: 'Retail' }] });
    write('history.json', [
      { date: '2026-12-01', total: 1, pq: 1, classical: 0, unreachable: 0 },
      { date: '2026-12-02', total: 1, pq: 0, classical: 1, unreachable: 0 },
    ]);
    write('changes.json', [{ date: '2026-12-02', host: 'a.example', from: 'pq', to: 'classical' }]);
    fakeGit([['aaaaaaa1', placeholder], ['bbbbbbb2', scanAt('2026-12-01T00:00:00Z')], ['ccccccc3', scanAt('2026-12-02T00:00:00Z')]]);
    tracker.saveScan.mockResolvedValueOnce({ runId: 1, saved: true, results: 1 }).mockResolvedValueOnce({ runId: 2, saved: false, results: 0 });
    tracker.history.mockResolvedValue([
      { date: '2026-12-01T00:00:00.000Z', total: 1, pq: 1, classical: 0, unreachable: 0 },
      { date: '2026-12-02T00:00:00.000Z', total: 1, pq: 0, classical: 1, unreachable: 0 },
    ]);
    tracker.changes.mockResolvedValue([
      // Before the tracker's history starts, so not compared.
      { date: '2026-11-30T00:00:00.000Z', host: 'old.example', from: 'classical', to: 'pq' },
      { date: '2026-12-02T00:00:00.000Z', host: 'a.example', from: 'pq', to: 'classical' },
    ]);
    tracker.saveDisputes.mockResolvedValue({ saved: 1, unknownHosts: [] });
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  const load = async () => (await import('../../src/import-tracker.ts')).importTracker;

  test('saves each committed scan with the tracker\'s sector names, skipping the placeholder, and finds no problems when the two agree', async () => {
    const lines: string[] = [];
    const importTracker = await load();
    const out = await importTracker({} as never, repo, (line) => lines.push(line));
    expect(out).toEqual({ commits: 3, saved: 1, disputes: { saved: 0, unknownHosts: [] }, checkedDays: 2, checkedChanges: 1, problems: [] });
    expect(tracker.saveScan).toHaveBeenCalledTimes(2);
    expect(tracker.saveScan).toHaveBeenCalledWith({}, scanAt('2026-12-01T00:00:00Z'), { vantage: 'github-actions', source: 'import', sectors: [{ id: 'banks', name: 'Banks' }, { id: 'retail', name: 'Retail' }] });
    expect(lines).toEqual(['skipped placeholder (aaaaaaa)', 'saved   2026-12-01T00:00:00Z  1 results  (bbbbbbb)']);
    expect(tracker.saveDisputes).not.toHaveBeenCalled();
  });

  test('loads the hand-kept disputes when the tracker has them', async () => {
    write('disputed.json', [{ host: 'a.example', seen: 'pq', from: 'x', date: '2026-12-01', note: 'n' }]);
    const importTracker = await load();
    const out = await importTracker({} as never, repo, () => {});
    expect(out.disputes).toEqual({ saved: 1, unknownHosts: [] });
    expect(tracker.saveDisputes).toHaveBeenCalledWith({}, [{ host: 'a.example', seen: 'pq', from: 'x', date: '2026-12-01', note: 'n' }]);
  });

  test('a scan with a null date but some results is not taken for the placeholder', async () => {
    fakeGit([['ddddddd4', { scannedAt: null, results: [{}] }]]);
    tracker.saveScan.mockReset().mockRejectedValue(new Error('scannedAt is not a date.'));
    const importTracker = await load();
    await expect(importTracker({} as never, repo, () => {})).rejects.toThrow('scannedAt is not a date.');
  });

  test('names every way the database and the tracker disagree', async () => {
    tracker.history.mockResolvedValue([{ date: '2026-12-01T00:00:00.000Z', total: 2, pq: 1, classical: 0, unreachable: 1 }]);
    tracker.changes.mockResolvedValue([{ date: '2026-12-02T00:00:00.000Z', host: 'b.example', from: 'pq', to: 'classical' }]);
    const importTracker = await load();
    const { problems } = await importTracker({} as never, repo, () => {});
    expect(problems).toEqual([
      'history 2026-12-01: total is 2 here and 1 in the tracker',
      'history 2026-12-01: unreachable is 1 here and 0 in the tracker',
      'history: no run for 2026-12-02',
      'changes differ. tracker: ["2026-12-02T00:00:00.000Z a.example pq>classical"] here: ["2026-12-02T00:00:00.000Z b.example pq>classical"]',
    ]);
  });

  test('with an empty history every change is compared', async () => {
    write('history.json', []);
    write('changes.json', []);
    const importTracker = await load();
    const { problems, checkedDays } = await importTracker({} as never, repo, () => {});
    expect(checkedDays).toBe(0);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^changes differ\. tracker: \[\] here: \[.*old\.example.*a\.example.*\]$/);
  });

  test('logs with console.log by default', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const importTracker = await load();
    await importTracker({} as never, repo);
    expect(log).toHaveBeenCalledWith('skipped placeholder (aaaaaaa)');
  });
});
