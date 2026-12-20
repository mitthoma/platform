// Reports: one job's own account of one run, sent here when it finishes.
//
// A scoring run sends its scores, an agent run what it cost, a data refresh
// what it changed. The platform does not interpret them. It keeps them in
// order, so "did last night's run, and how did it go" has one place to look
// for every product, and a number that slides over a month can be seen.

import type { Queryable } from './db.ts';

export interface Report {
  kind: string;
  ranAt: string;
  ok: boolean;
  commit: string | null;
  url: string | null;
  costUsd: number | null;
  figures: Record<string, number>;
  note: string | null;
}

const SLUG = /^[a-z][a-z0-9-]{1,39}$/;
const FIGURE = /^[A-Za-z][A-Za-z0-9_.-]{0,59}$/;
const MAX_FIGURES = 40;
/** A clock that is a little fast is normal. A report from next week is a mistake. */
const MAX_AHEAD_MS = 10 * 60 * 1000;

export const isSlug = (text: string): boolean => SLUG.test(text);

/**
 * Which token may write for which product, from a setting written as
 * `grounded=<token>,nightshift=<token>`. A token under 24 characters is
 * refused here, at startup, so a weak one never works quietly.
 */
export function parseTokens(setting: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of (setting ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const at = pair.indexOf('=');
    const product = at < 0 ? '' : pair.slice(0, at).trim();
    const token = at < 0 ? '' : pair.slice(at + 1).trim();
    if (!isSlug(product)) throw new Error('REPORT_TOKENS: each entry is product=token, and one is not.');
    if (token.length < 24) throw new Error(`REPORT_TOKENS: the token for ${product} is shorter than 24 characters.`);
    if (out.has(product)) throw new Error(`REPORT_TOKENS: ${product} is listed twice.`);
    out.set(product, token);
  }
  return out;
}

const text = (value: unknown, name: string, max: number): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be text.`);
  if (value.length > max) throw new Error(`${name} is longer than ${max} characters.`);
  return value;
};

/** Checks a report and returns it in one shape. Throws a sentence that says what is wrong. */
export function validateReport(input: unknown, now: Date = new Date()): Report {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('A report is an object.');
  const r = input as Record<string, unknown>;

  if (typeof r.kind !== 'string' || !isSlug(r.kind)) throw new Error('kind must be a short lowercase name, like "eval".');
  if (typeof r.ranAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(r.ranAt) || Number.isNaN(Date.parse(r.ranAt))) throw new Error('ranAt must be a UTC time like 2026-12-17T08:17:00Z.');
  if (Date.parse(r.ranAt) > now.getTime() + MAX_AHEAD_MS) throw new Error('ranAt is in the future.');
  if (typeof r.ok !== 'boolean') throw new Error('ok must be true or false.');

  const commit = text(r.commit, 'commit', 40);
  if (commit !== null && !/^[0-9a-f]{7,40}$/.test(commit)) throw new Error('commit must be 7 to 40 hex characters.');
  const url = text(r.url, 'url', 500);
  if (url !== null) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error('url is not an address.'); }
    if (parsed.protocol !== 'https:') throw new Error('url must be https.');
  }
  let costUsd: number | null = null;
  if (r.costUsd !== undefined && r.costUsd !== null) {
    if (typeof r.costUsd !== 'number' || !Number.isFinite(r.costUsd) || r.costUsd < 0 || r.costUsd > 100000) throw new Error('costUsd must be a number of dollars, zero or more.');
    costUsd = Math.round(r.costUsd * 10000) / 10000;
  }

  const figures: Record<string, number> = {};
  if (r.figures !== undefined && r.figures !== null) {
    if (typeof r.figures !== 'object' || Array.isArray(r.figures)) throw new Error('figures must be an object of named numbers.');
    const entries = Object.entries(r.figures as Record<string, unknown>);
    if (entries.length > MAX_FIGURES) throw new Error(`figures has more than ${MAX_FIGURES} entries.`);
    for (const [name, value] of entries) {
      if (!FIGURE.test(name)) throw new Error(`figures: ${JSON.stringify(name.slice(0, 60))} is not a usable name.`);
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`figures.${name} must be a number.`);
      figures[name] = value;
    }
  }
  return { kind: r.kind, ranAt: new Date(r.ranAt).toISOString(), ok: r.ok, commit, url, costUsd, figures, note: text(r.note, 'note', 300) };
}

export async function productExists(db: Queryable, product: string): Promise<boolean> {
  return (await db.query('select 1 from products where id = $1', [product])).rows.length === 1;
}

/** Saves a report. Sending the same run again changes nothing and says so. */
export async function saveReport(db: Queryable, product: string, input: unknown, now: Date = new Date()): Promise<{ saved: boolean; product: string; kind: string; ranAt: string }> {
  const report = validateReport(input, now);
  const out = await db.query(
    `insert into reports (product_id, kind, ran_at, ok, commit_sha, url, cost_usd, figures, note)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
     on conflict (product_id, kind, ran_at) do nothing returning id`,
    [product, report.kind, report.ranAt, report.ok, report.commit, report.url, report.costUsd, JSON.stringify(report.figures), report.note],
  );
  return { saved: out.rows.length === 1, product, kind: report.kind, ranAt: report.ranAt };
}

const shape = (r: { kind: string; ran_at: Date; ok: boolean; commit_sha: string | null; url: string | null; cost_usd: string | null; figures: Record<string, number>; note: string | null }): Report => ({
  kind: r.kind,
  ranAt: new Date(r.ran_at).toISOString(),
  ok: r.ok,
  commit: r.commit_sha,
  url: r.url,
  costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
  figures: r.figures,
  note: r.note,
});

/** Every product, each with its newest report of every kind it has sent. */
export async function products(db: Queryable) {
  const list = await db.query<{ id: string; name: string; repo: string; live_url: string | null }>('select id, name, repo, live_url from products order by id');
  const newest = await db.query(
    `select distinct on (product_id, kind) product_id, kind, ran_at, ok, commit_sha, url, cost_usd, figures, note
     from reports order by product_id, kind, ran_at desc`,
  );
  return list.rows.map((p) => ({
    id: p.id,
    name: p.name,
    repo: p.repo,
    liveUrl: p.live_url,
    latest: newest.rows.filter((r) => r.product_id === p.id).map(shape),
  }));
}

export const MAX_LISTED = 100;

/** A product's reports, newest first, of one kind or of all. Null if there is no such product. */
export async function reports(db: Queryable, product: string, kind?: string): Promise<Report[] | null> {
  if (!(await productExists(db, product))) return null;
  const out = await db.query(
    `select kind, ran_at, ok, commit_sha, url, cost_usd, figures, note from reports
     where product_id = $1 and ($2::text is null or kind = $2)
     order by ran_at desc, id desc limit ${MAX_LISTED}`,
    [product, kind ?? null],
  );
  return out.rows.map(shape);
}
