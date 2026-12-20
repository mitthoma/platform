// The commands that talk to a running API: send-history, which loads a
// tracker's committed scans through it, and the late-product check, which
// reads /v1/status. Both are run as their own processes, as they are used.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { result, scan } from './data.ts';
import { INGEST_TOKEN, LOCKED_URL, PORT } from './env.ts';

const API = `http://127.0.0.1:${PORT}`;

function node(args: string[], env: Record<string, string | undefined>) {
  const clean: Record<string, string | undefined> = { ...process.env, PLATFORM_URL: undefined, INGEST_TOKEN: undefined, GITHUB_TOKEN: undefined, GITHUB_REPOSITORY: undefined, ...env };
  const out = spawnSync('node', args, { env: clean as NodeJS.ProcessEnv, encoding: 'utf8' });
  return { code: out.status, stdout: out.stdout, stderr: out.stderr };
}

/** A git repository holding data/latest.json at three commits: the empty placeholder, then two scans. */
function trackerRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-tracker-e2e-'));
  const git = (...args: string[]) => {
    const out = spawnSync('git', ['-C', repo, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    if (out.status !== 0) throw new Error(out.stderr);
  };
  git('init', '--quiet');
  fs.mkdirSync(path.join(repo, 'data'));
  const commit = (data: unknown, message: string) => {
    fs.writeFileSync(path.join(repo, 'data/latest.json'), JSON.stringify(data));
    git('add', 'data/latest.json');
    git('commit', '--quiet', '-m', message);
  };
  commit({ scannedAt: null, results: [] }, 'placeholder');
  commit(scan('2026-09-01T00:00:00Z', [result('cli.example', 'classical', { sector: 'cli' })]), 'first scan');
  commit(scan('2026-09-02T00:00:00Z', [result('cli.example', 'pq', { sector: 'cli' })]), 'second scan');
  return repo;
}

test.describe('send-history', () => {
  let repo: string;
  test.beforeAll(() => { repo = trackerRepo(); });
  test.afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

  test('without its settings it prints the usage and exits 2', () => {
    for (const env of [{}, { PLATFORM_URL: API }, { INGEST_TOKEN }]) {
      const out = node(['src/send-history.ts', repo], env);
      expect(out.code, JSON.stringify(env)).toBe(2);
      expect(out.stderr).toContain('Usage: PLATFORM_URL=... INGEST_TOKEN=... node src/send-history.ts /path/to/pq-tracker');
    }
    expect(node(['src/send-history.ts'], { PLATFORM_URL: API, INGEST_TOKEN }).code).toBe(2);
  });

  test('sends every committed scan once, and a second run finds them all already there', async ({ request }) => {
    const first = node(['src/send-history.ts', repo], { PLATFORM_URL: `${API}/`, INGEST_TOKEN });
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout.trim().split('\n')).toEqual(['saved   2026-09-01T00:00:00Z', 'saved   2026-09-02T00:00:00Z', '2 new of 3 committed scans.']);

    const second = node(['src/send-history.ts', repo], { PLATFORM_URL: API, INGEST_TOKEN });
    expect(second.code).toBe(0);
    expect(second.stdout.trim().split('\n')).toEqual(['had     2026-09-01T00:00:00Z', 'had     2026-09-02T00:00:00Z', '0 new of 3 committed scans.']);

    const host = await (await request.get('/v1/hosts/cli.example')).json();
    expect(host.answers.map((a: { status: string }) => a.status)).toEqual(['classical', 'pq']);
    const changes = (await (await request.get('/v1/checks/pq-key-exchange/changes')).json()).filter((c: { host: string }) => c.host === 'cli.example');
    expect(changes).toEqual([expect.objectContaining({ date: '2026-09-02T00:00:00.000Z', from: 'classical', to: 'pq' })]);
  });

  test('stops with exit 1 when the API refuses a scan', () => {
    const out = node(['src/send-history.ts', repo], { PLATFORM_URL: LOCKED_URL, INGEST_TOKEN });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain('2026-09-01T00:00:00Z: the API answered 503 {"error":"Saving scans is switched off here."}');
  });

  test('stops with exit 1 on a wrong token', () => {
    const out = node(['src/send-history.ts', repo], { PLATFORM_URL: API, INGEST_TOKEN: 'wrong-token' });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain('the API answered 401');
  });
});

test.describe('late-product check', () => {
  test('without PLATFORM_URL it does nothing and exits 0', () => {
    const out = node(['scripts/stale-issues.mjs'], {});
    expect(out.code).toBe(0);
    expect(out.stdout.trim()).toBe('PLATFORM_URL is not set. Nothing to check.');
  });

  test('reads /v1/status from the running API, then needs GitHub settings to go further', () => {
    const out = node(['scripts/stale-issues.mjs'], { PLATFORM_URL: API });
    expect(out.code).toBe(1);
    expect(out.stderr.trim()).toBe('GITHUB_REPOSITORY and GITHUB_TOKEN are needed.');
  });

  test('says so when the platform does not answer /v1/status', () => {
    const out = node(['scripts/stale-issues.mjs'], { PLATFORM_URL: `${API}/nowhere` });
    expect(out.code).toBe(1);
    expect(out.stderr.trim()).toBe('The platform answered 404 for /v1/status.');
  });
});
