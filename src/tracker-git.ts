// The tracker's committed scans, read out of its git history. Both ways of
// loading that history (import-tracker.ts into the database, send-history.ts
// through the API) read them here, so they agree on which file is the scan.

import { execFileSync } from 'node:child_process';

const SCAN_FILE = 'data/latest.json';

const git = (repo: string, args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

/** Every commit that changed the scan file, oldest first. */
export const scanCommits = (repo: string): string[] => git(repo, ['log', '--reverse', '--format=%H', '--', SCAN_FILE]).split('\n').filter(Boolean);

/** The scan file as it was at one commit, as raw text. */
export const scanAt = (repo: string, sha: string): string => git(repo, ['show', `${sha}:${SCAN_FILE}`]);
