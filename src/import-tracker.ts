// Loads every scan the tracker has ever committed into the database.
//
//   node src/import-tracker.ts /path/to/pq-tracker
//
// It reads each version of data/latest.json from git history, oldest first,
// and saves each as one run. Running it again adds only scans that are new.
// At the end it compares what the database now says with the tracker's own
// data/history.json and data/changes.json, and fails if they disagree.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { connect, migrate } from './db.ts';
import { changes, history, saveDisputes, saveScan } from './tracker.ts';

const git = (repo: string, args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

export async function importTracker(pool: pg.Pool, repo: string, log: (line: string) => void = console.log) {
  const sites = JSON.parse(fs.readFileSync(path.join(repo, 'data/sites.json'), 'utf8'));
  const sectors = sites.sectors.map((s: { id: string; name: string }) => ({ id: s.id, name: s.name }));
  const commits = git(repo, ['log', '--reverse', '--format=%H', '--', 'data/latest.json']).split('\n').filter(Boolean);

  let saved = 0;
  for (const sha of commits) {
    const scan = JSON.parse(git(repo, ['show', `${sha}:data/latest.json`]));
    // The repository began with an empty placeholder file. That is not a scan.
    if (scan.scannedAt === null && Array.isArray(scan.results) && scan.results.length === 0) { log(`skipped placeholder (${sha.slice(0, 7)})`); continue; }
    const out = await saveScan(pool, scan, { vantage: 'github-actions', source: 'import', sectors });
    if (out.saved) { saved += 1; log(`saved   ${scan.scannedAt}  ${out.results} results  (${sha.slice(0, 7)})`); }
  }

  const disputedFile = path.join(repo, 'data/disputed.json');
  const disputes = fs.existsSync(disputedFile) ? await saveDisputes(pool, JSON.parse(fs.readFileSync(disputedFile, 'utf8'))) : { saved: 0, unknownHosts: [] };

  // Cross-check against the tracker's own summaries.
  const problems: string[] = [];
  const mine = new Map((await history(pool)).map((d) => [d.date, d]));
  const theirs = JSON.parse(fs.readFileSync(path.join(repo, 'data/history.json'), 'utf8'));
  for (const day of theirs) {
    const got = mine.get(new Date(day.date).toISOString());
    if (!got) { problems.push(`history: no run for ${day.date}`); continue; }
    for (const key of ['total', 'pq', 'classical', 'unreachable'] as const) if (got[key] !== day[key]) problems.push(`history ${day.date}: ${key} is ${got[key]} here and ${day[key]} in the tracker`);
  }
  const firstListed = theirs.length ? new Date(theirs[0].date).toISOString() : '';
  const line = (c: { date: string; host: string; from: string; to: string }) => `${new Date(c.date).toISOString()} ${c.host} ${c.from}>${c.to}`;
  const theirChanges = JSON.parse(fs.readFileSync(path.join(repo, 'data/changes.json'), 'utf8')).map(line).sort();
  const myChanges = (await changes(pool)).filter((c) => c.date > firstListed).map(line).sort();
  if (JSON.stringify(theirChanges) !== JSON.stringify(myChanges)) problems.push(`changes differ. tracker: ${JSON.stringify(theirChanges)} here: ${JSON.stringify(myChanges)}`);

  return { commits: commits.length, saved, disputes, checkedDays: theirs.length, checkedChanges: theirChanges.length, problems };
}

if (import.meta.main) {
  const repo = process.argv[2];
  if (!repo || !fs.existsSync(path.join(repo, 'data/latest.json'))) {
    console.error('Usage: node src/import-tracker.ts /path/to/pq-tracker');
    process.exit(2);
  }
  const pool = connect();
  await migrate(pool);
  const out = await importTracker(pool, repo);
  console.log(`${out.saved} new of ${out.commits} committed scans. ${out.disputes.saved} disputes.`);
  console.log(`Compared with the tracker's own files: ${out.checkedDays} days of history, ${out.checkedChanges} changes.`);
  for (const p of out.problems) console.error(`MISMATCH ${p}`);
  console.log(out.problems.length ? 'The database and the tracker disagree.' : 'They agree.');
  await pool.end();
  process.exit(out.problems.length ? 1 : 0);
}
