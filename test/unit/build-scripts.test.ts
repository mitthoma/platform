// The Vercel build script and the rule it uses for migrations, with esbuild,
// the file system and child processes replaced. test/build.test.ts runs the
// real script against a real Postgres.

import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, test, vi } from 'vitest';
// @ts-expect-error a plain JavaScript module with no types
import { mayMigrate } from '../../scripts/may-migrate.mjs';

const build = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('esbuild', () => ({ build }));
const execFileSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync, default: { execFileSync } }));
const fsMock = vi.hoisted(() => ({ rmSync: vi.fn(), mkdirSync: vi.fn(), writeFileSync: vi.fn(), mkdtempSync: vi.fn((prefix: string) => `${prefix}abc123`) }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return { ...real, default: { ...real, ...fsMock } };
});

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OUT = `${ROOT}.vercel/output`;
const FN = `${OUT}/functions/api.func`;

describe('mayMigrate', () => {
  test.each([
    [{}, true, 'not a build machine'],
    [{ VERCEL: '1', VERCEL_ENV: 'production' }, true, 'production build'],
    [{ CI: 'true', VERCEL_ENV: 'production' }, true, 'production build'],
    [{ VERCEL: '1', VERCEL_ENV: 'preview' }, false, 'preview build'],
    [{ VERCEL: '1', VERCEL_ENV: 'development' }, false, 'development build'],
    [{ CI: 'true', VERCEL_ENV: 'preview' }, false, 'preview build'],
    [{ VERCEL: '1' }, false, 'a build machine that did not say which kind of build this is'],
    [{ CI: '1' }, false, 'a build machine that did not say which kind of build this is'],
    [{ VERCEL: '', CI: '', VERCEL_ENV: 'preview' }, true, 'not a build machine'],
  ])('%j → run %s (%s)', (env, run, why) => {
    expect(mayMigrate(env)).toEqual({ run, why });
  });
});

describe('build-vercel', () => {
  const log = () => vi.spyOn(console, 'log').mockImplementation(() => {});
  beforeEach(() => {
    vi.resetModules();
    build.mockClear();
    execFileSync.mockReset();
    for (const fn of Object.values(fsMock)) fn.mockClear();
    for (const name of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'CI', 'VERCEL', 'VERCEL_ENV']) vi.stubEnv(name, '');
  });
  // @ts-expect-error a plain JavaScript module with no types
  const run = () => import('../../scripts/build-vercel.mjs');

  function expectFunctionWritten() {
    expect(fsMock.rmSync).toHaveBeenCalledWith(OUT, { recursive: true, force: true });
    expect(fsMock.mkdirSync).toHaveBeenCalledWith(FN, { recursive: true });
    const apiBuild = build.mock.calls.find(([o]) => (o as { outfile: string }).outfile === `${FN}/index.js`)![0] as Record<string, unknown>;
    expect(apiBuild).toMatchObject({
      bundle: true, platform: 'node', target: 'node22', format: 'cjs', external: ['pg-native'],
      entryPoints: [`${ROOT}src/vercel.ts`], footer: { js: 'module.exports = module.exports.default;' },
    });
    const written = Object.fromEntries(fsMock.writeFileSync.mock.calls.map(([file, text]) => [file, JSON.parse(text as string)]));
    expect(written[`${FN}/.vc-config.json`]).toEqual({ runtime: 'nodejs22.x', handler: 'index.js', launcherType: 'Nodejs', shouldAddHelpers: false, maxDuration: 15 });
    expect(written[`${OUT}/config.json`]).toEqual({ version: 3, routes: [{ src: '/(.*)', dest: '/api' }] });
  }

  test('with no database address it skips migrations and writes the function', async () => {
    const out = log();
    await run();
    expect(out).toHaveBeenCalledWith('No database address set. Skipping migrations.');
    expect(execFileSync).not.toHaveBeenCalled();
    expect(build).toHaveBeenCalledTimes(1);
    expectFunctionWritten();
    expect(out).toHaveBeenLastCalledWith('Wrote .vercel/output');
  });

  test('a preview build does not migrate, and says why', async () => {
    const out = log();
    vi.stubEnv('DATABASE_URL', 'postgres://pooled');
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('VERCEL_ENV', 'preview');
    await run();
    expect(out).toHaveBeenCalledWith('Skipping migrations: this is preview build. Migrations are applied by the production build only.');
    expect(execFileSync).not.toHaveBeenCalled();
    expectFunctionWritten();
  });

  test('the production build migrates over the direct address, then cleans up and writes the function', async () => {
    log();
    vi.stubEnv('DATABASE_URL', 'postgres://pooled');
    vi.stubEnv('DATABASE_URL_UNPOOLED', 'postgres://direct');
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('VERCEL_ENV', 'production');
    await run();
    const tmp = `${ROOT}.vercel-migrate-abc123`;
    expect(fsMock.mkdtempSync).toHaveBeenCalledWith(`${ROOT}.vercel-migrate-`);
    expect(build.mock.calls[0][0]).toMatchObject({ entryPoints: [`${ROOT}src/migrate.ts`], outfile: `${tmp}/migrate.cjs` });
    const [cmd, args, options] = execFileSync.mock.calls[0];
    expect([cmd, args]).toEqual(['node', [`${tmp}/migrate.cjs`]]);
    expect(options.stdio).toBe('inherit');
    expect(options.env).toMatchObject({ DATABASE_URL: 'postgres://direct', MIGRATIONS_DIR: `${ROOT}db/migrations` });
    expect(fsMock.rmSync).toHaveBeenCalledWith(tmp, { recursive: true, force: true });
    expectFunctionWritten();
  });

  test('on a laptop with only the pooled address, that address is used', async () => {
    log();
    vi.stubEnv('DATABASE_URL', 'postgres://pooled');
    await run();
    expect(execFileSync.mock.calls[0][2].env.DATABASE_URL).toBe('postgres://pooled');
  });

  test('a failed migration fails the build, removes the temporary folder and writes no function', async () => {
    log();
    vi.stubEnv('DATABASE_URL', 'postgres://pooled');
    execFileSync.mockImplementation(() => { throw new Error('Command failed: node migrate.cjs'); });
    await expect(run()).rejects.toThrow('Command failed');
    expect(fsMock.rmSync).toHaveBeenCalledWith(`${ROOT}.vercel-migrate-abc123`, { recursive: true, force: true });
    expect(fsMock.mkdirSync).not.toHaveBeenCalled();
    expect(fsMock.writeFileSync).not.toHaveBeenCalled();
  });
});
