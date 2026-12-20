// Sends every scan the tracker has committed to a running API, oldest first.
// For loading the back history into a database that has no public address.
//
//   PLATFORM_URL=https://... INGEST_TOKEN=... node src/send-history.ts /path/to/pq-tracker
//
// Safe to run twice: the API answers 200 for a scan it already has and 201 for a new one.

import { CHECK } from './tracker.ts';
import { scanAt, scanCommits } from './tracker-git.ts';

const [repo] = process.argv.slice(2);
const base = (process.env.PLATFORM_URL ?? '').replace(/\/+$/, '');
const token = process.env.INGEST_TOKEN ?? '';
if (!repo || !base || !token) {
  console.error('Usage: PLATFORM_URL=... INGEST_TOKEN=... node src/send-history.ts /path/to/pq-tracker');
  process.exit(2);
}

const commits = scanCommits(repo);

let added = 0;
for (const sha of commits) {
  const body = scanAt(repo, sha);
  const scan = JSON.parse(body);
  if (scan.scannedAt === null) continue; // the empty placeholder the repository began with
  const response = await fetch(`${base}/v1/checks/${CHECK}/runs`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body });
  if (response.status !== 200 && response.status !== 201) {
    console.error(`${scan.scannedAt}: the API answered ${response.status} ${(await response.text()).slice(0, 200)}`);
    process.exit(1);
  }
  if (response.status === 201) added += 1;
  console.log(`${response.status === 201 ? 'saved  ' : 'had    '} ${scan.scannedAt}`);
}
console.log(`${added} new of ${commits.length} committed scans.`);
