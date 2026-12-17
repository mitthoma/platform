// What Vercel runs to build this project (see vercel.json).
//
//   1. Applies any new database migrations, if a database address is set and
//      this is the production build (see may-migrate.mjs for why).
//   2. Bundles the API into one function and writes it where Vercel looks:
//      .vercel/output, in Vercel's Build Output format.
//
// A failed migration fails the build, so code that expects a new table is
// never deployed in front of a database that does not have it.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { mayMigrate } from './may-migrate.mjs';

const root = new URL('..', import.meta.url).pathname;
const out = path.join(root, '.vercel/output');
const fn = path.join(out, 'functions/api.func');
// The one use of import.meta is a fallback path that is never taken here, because MIGRATIONS_DIR is always set.
const bundle = { bundle: true, platform: 'node', target: 'node22', format: 'cjs', external: ['pg-native'], logLevel: 'warning', logOverride: { 'empty-import-meta': 'silent' } };

// Migrations take a lock that only works on a direct connection, so the unpooled address is used when there is one.
const direct = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
const migrate = mayMigrate(process.env);
if (direct && !migrate.run) {
  console.log(`Skipping migrations: this is ${migrate.why}. Migrations are applied by the production build only.`);
} else if (direct) {
  const tmp = fs.mkdtempSync(path.join(root, '.vercel-migrate-'));
  try {
    await build({ ...bundle, entryPoints: [path.join(root, 'src/migrate.ts')], outfile: path.join(tmp, 'migrate.cjs') });
    execFileSync('node', [path.join(tmp, 'migrate.cjs')], { stdio: 'inherit', env: { ...process.env, DATABASE_URL: direct, MIGRATIONS_DIR: path.join(root, 'db/migrations') } });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
} else {
  console.log('No database address set. Skipping migrations.');
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(fn, { recursive: true });
await build({ ...bundle, entryPoints: [path.join(root, 'src/vercel.ts')], outfile: path.join(fn, 'index.js'), footer: { js: 'module.exports = module.exports.default;' } });
fs.writeFileSync(path.join(fn, '.vc-config.json'), JSON.stringify({ runtime: 'nodejs22.x', handler: 'index.js', launcherType: 'Nodejs', shouldAddHelpers: false, maxDuration: 15 }, null, 2));
// Every address goes to the one function. It does its own routing.
fs.writeFileSync(path.join(out, 'config.json'), JSON.stringify({ version: 3, routes: [{ src: '/(.*)', dest: '/api' }] }, null, 2));
console.log('Wrote .vercel/output');
