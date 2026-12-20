// Opens one issue for each product the platform says is late, and closes it
// when the product catches up. Run on a schedule by
// .github/workflows/stale.yml.
//
// Needs PLATFORM_URL (the deployed API), GITHUB_TOKEN and GITHUB_REPOSITORY.
// Without PLATFORM_URL it says so and does nothing.
//
// An issue belongs to a product by its title, or by a marker in its body, so
// editing one of the two does not make the next run open a second issue.

import { pathToFileURL } from 'node:url';

/** @param {string} id */
export const titleFor = (id) => `${id} is late`;
/** @param {string} id */
const markerFor = (id) => `<!-- stale-product:${id} -->`;

/**
 * @typedef {{ id: string, name: string, repo: string, lastRun: string | null, expectedWithinHours: number | null, lateSince: string | null, late: boolean }} Status
 * @typedef {{ number: number, title: string, body?: string | null }} Issue
 */

/**
 * What to do, given the platform's status and the repo's open issues. A late
 * product with no open issue gets one. A product that is no longer late has
 * every open issue about it closed. Nothing else is touched.
 * @param {Status[]} status
 * @param {Issue[]} openIssues
 * @returns {{ open: Status[], close: { product: Status, issue: Issue }[] }}
 */
export function plan(status, openIssues) {
  const open = [];
  const close = [];
  for (const product of status) {
    const issues = openIssues.filter((i) => i.title === titleFor(product.id) || (i.body ?? '').includes(markerFor(product.id)));
    if (product.late && issues.length === 0) open.push(product);
    if (!product.late) for (const issue of issues) close.push({ product, issue });
  }
  return { open, close };
}

/** @param {Status} p */
export function issueBody(p) {
  const when = p.lastRun
    ? `has not sent a run since ${p.lastRun}. It is expected at least every ${p.expectedWithinHours} hours, so it has been late since ${p.lateSince}.`
    : `has never sent a run, and is expected at least every ${p.expectedWithinHours} hours.`;
  return [
    markerFor(p.id),
    `**${p.name}** ${when}`,
    '',
    `Look at the scheduled job in ${p.repo}/actions. This issue closes itself once a new run reaches the platform.`,
  ].join('\n');
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {typeof fetch} http
 */
export async function run(env = process.env, http = fetch) {
  if (!env.PLATFORM_URL) {
    console.log('PLATFORM_URL is not set. Nothing to check.');
    return { open: [], close: [] };
  }
  const base = env.PLATFORM_URL.replace(/\/+$/, '');
  const got = await http(`${base}/v1/status`, { headers: { accept: 'application/json' } });
  if (!got.ok) throw new Error(`The platform answered ${got.status} for /v1/status.`);
  const status = await got.json();
  if (!Array.isArray(status)) throw new Error('/v1/status did not answer with a list.');

  const repo = env.GITHUB_REPOSITORY;
  if (!repo || !env.GITHUB_TOKEN) throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN are needed.');
  /** @param {string} path @param {RequestInit} [init] */
  const github = async (path, init = {}) => {
    const out = await http(`https://api.github.com/repos/${repo}${path}`, {
      ...init,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${env.GITHUB_TOKEN}`, 'x-github-api-version': '2022-11-28', 'content-type': 'application/json' },
    });
    if (!out.ok) throw new Error(`GitHub answered ${out.status} for ${init.method ?? 'GET'} ${path}.`);
    return out.json();
  };

  /** @type {Issue[]} */
  const openIssues = [];
  for (let page = 1; ; page++) {
    const batch = await github(`/issues?state=open&per_page=100&page=${page}`);
    openIssues.push(...batch.filter((/** @type {any} */ i) => !i.pull_request));
    if (batch.length < 100) break;
  }

  const todo = plan(status, openIssues);
  for (const p of todo.open) {
    const issue = await github('/issues', { method: 'POST', body: JSON.stringify({ title: titleFor(p.id), body: issueBody(p) }) });
    console.log(`Opened #${issue.number}: ${p.id} is late.`);
  }
  for (const { product, issue } of todo.close) {
    await github(`/issues/${issue.number}/comments`, { method: 'POST', body: JSON.stringify({ body: `Caught up. Last run: ${product.lastRun ?? 'none on record'}.` }) });
    await github(`/issues/${issue.number}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed', state_reason: 'completed' }) });
    console.log(`Closed #${issue.number}: ${product.id} caught up.`);
  }
  if (!todo.open.length && !todo.close.length) console.log('Nothing to open or close.');
  return todo;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
