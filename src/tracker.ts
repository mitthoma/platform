// The public-surface layer: storing and reading post-quantum scans.
//
// A scan is the file the tracker's scanner already writes (data/latest.json
// in pq-tracker). This saves it as one run with one result per host, and
// reads it back in the shapes the tracker site uses today.

import type pg from 'pg';
import { transaction, type Db } from './db.ts';

export const CHECK = 'pq-key-exchange';
const STATUSES = new Set(['pq', 'classical', 'unreachable']);
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SECTOR = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_RESULTS = 5000;

export interface ScanRow {
  sector: string;
  name: string;
  host: string;
  status: 'pq' | 'classical' | 'unreachable';
  groups: string[];
  protocol: string | null;
  refusal: string | null;
  error: string | null;
  lastKnown?: string | null;
}

export interface Scan {
  scannedAt: string;
  scanner?: Record<string, unknown>;
  results: ScanRow[];
}

const text = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : null);

/**
 * Checks a scan before anything is written. Returns the cleaned scan, or
 * throws with the first thing wrong. Nothing from an uploaded file reaches
 * the database without passing through here.
 */
export function validateScan(input: unknown): Scan {
  const scan = input as Partial<Scan> | null;
  if (!scan || typeof scan !== 'object') throw new Error('A scan is an object.');
  const at = typeof scan.scannedAt === 'string' ? new Date(scan.scannedAt) : null;
  if (!at || Number.isNaN(at.getTime())) throw new Error('scannedAt is not a date.');
  if (at.getTime() > Date.now() + 5 * 60_000) throw new Error('scannedAt is in the future.');
  if (!Array.isArray(scan.results) || scan.results.length === 0) throw new Error('A scan needs at least one result.');
  if (scan.results.length > MAX_RESULTS) throw new Error(`A scan may hold at most ${MAX_RESULTS} results.`);

  const seen = new Set<string>();
  const results = scan.results.map((raw: unknown, i): ScanRow => {
    const row = (raw ?? {}) as Record<string, unknown>;
    const where = `results[${i}]`;
    const host = typeof row.host === 'string' ? row.host.toLowerCase() : '';
    if (!HOST.test(host)) throw new Error(`${where}: ${JSON.stringify(row.host)} is not a host name.`);
    if (seen.has(host)) throw new Error(`${where}: ${host} appears twice.`);
    seen.add(host);
    if (typeof row.sector !== 'string' || !SECTOR.test(row.sector)) throw new Error(`${where}: ${JSON.stringify(row.sector)} is not a sector id.`);
    const name = text(row.name, 200)?.trim();
    if (!name) throw new Error(`${where}: name is missing or too long.`);
    if (typeof row.status !== 'string' || !STATUSES.has(row.status)) throw new Error(`${where}: ${JSON.stringify(row.status)} is not a status.`);
    const groups = Array.isArray(row.groups) ? row.groups.filter((g): g is string => typeof g === 'string' && g.length <= 60).slice(0, 10) : [];
    const lastKnown = typeof row.lastKnown === 'string' && STATUSES.has(row.lastKnown) ? row.lastKnown : null;
    return { sector: row.sector, name, host, status: row.status as ScanRow['status'], groups, protocol: text(row.protocol, 20), refusal: text(row.refusal, 200), error: text(row.error, 200), lastKnown };
  });
  const scanner = scan.scanner && typeof scan.scanner === 'object' && JSON.stringify(scan.scanner).length <= 2000 ? scan.scanner : {};
  return { scannedAt: at.toISOString(), scanner, results };
}

export interface SaveOptions {
  /** Where the scan was run from, for example "github-actions". */
  vantage: string;
  source: 'scan' | 'import' | 'upload';
  /** Display names and order for sectors, when known. */
  sectors?: Array<{ id: string; name: string }>;
}

/**
 * Saves one scan as one run. Saving the same scan twice is harmless: the
 * second call finds the run and writes nothing.
 */
export async function saveScan(pool: pg.Pool, input: unknown, options: SaveOptions): Promise<{ runId: number; saved: boolean; results: number }> {
  const scan = validateScan(input);
  return transaction(pool, async (db) => {
    const existing = await db.query('select id from runs where check_id = $1 and started_at = $2 and vantage = $3', [CHECK, scan.scannedAt, options.vantage]);
    if (existing.rows[0]) return { runId: Number(existing.rows[0].id), saved: false, results: 0 };

    const known = new Map((options.sectors ?? []).map((s, i) => [s.id, { name: s.name, position: i }]));
    for (const id of new Set(scan.results.map((r) => r.sector))) {
      const s = known.get(id);
      await db.query(
        `insert into sectors (id, name, position) values ($1, $2, $3)
         on conflict (id) do update set name = excluded.name, position = excluded.position where $4`,
        [id, s?.name ?? id, s?.position ?? 0, Boolean(s)],
      );
    }

    await db.query('create temporary table incoming (sector text, name text, host text, outcome text, detail jsonb) on commit drop');
    await db.query(
      `insert into incoming select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::jsonb[])`,
      [
        scan.results.map((r) => r.sector), scan.results.map((r) => r.name), scan.results.map((r) => r.host), scan.results.map((r) => r.status),
        scan.results.map((r) => JSON.stringify({ groups: r.groups, protocol: r.protocol, refusal: r.refusal, error: r.error, lastKnown: r.lastKnown ?? null })),
      ],
    );

    // An organization is its name within a sector. A host belongs to whichever
    // organization the newest scan lists it under, so a renamed entry moves
    // its host over and the old name is removed once nothing points at it.
    await db.query('insert into organizations (name, sector_id) select distinct name, sector from incoming on conflict (name, sector_id) do nothing');
    await db.query(
      `insert into assets (organization_id, kind, identifier)
       select o.id, 'host', i.host from incoming i join organizations o on o.name = i.name and o.sector_id = i.sector
       on conflict (kind, identifier) do update set organization_id = excluded.organization_id`,
    );
    await db.query('delete from organizations o where not exists (select 1 from assets a where a.organization_id = o.id)');

    const run = await db.query(
      'insert into runs (check_id, started_at, vantage, source, tool) values ($1, $2, $3, $4, $5) returning id',
      [CHECK, scan.scannedAt, options.vantage, options.source, JSON.stringify(scan.scanner ?? {})],
    );
    const runId = Number(run.rows[0].id);
    const inserted = await db.query(
      `insert into results (run_id, check_id, asset_id, outcome, detail)
       select $1, $2, a.id, i.outcome, i.detail from incoming i join assets a on a.kind = 'host' and a.identifier = i.host`,
      [runId, CHECK],
    );
    await summarize(db, runId, scan.scannedAt);
    return { runId, saved: true, results: inserted.rowCount ?? 0 };
  });
}

/**
 * Works out, once, what the history and changes routes will be asked for:
 * this run's totals, and which hosts changed their settled answer in it.
 *
 * A scan almost always arrives newer than every scan before it. Then each
 * host is compared with its own last settled answer and the differences are
 * added. If a scan arrives out of order, a later run's "previous answer" may
 * now be this one, so the stored changes are rebuilt from the view instead.
 */
async function summarize(db: Db, runId: number, startedAt: string): Promise<void> {
  await db.query('select write_run_totals($1)', [runId]);
  // A run saved by code from before these tables existed has results and no totals. That can only happen in the
  // minute between the migration and the new code going live. If one is found it is filled in, and the changes rebuilt.
  const unsummarized = await db.query(
    `select write_run_totals(ru.id) from runs ru
     where ru.check_id = $1 and ru.id <> $2
       and exists (select 1 from results r where r.run_id = ru.id)
       and not exists (select 1 from run_totals t where t.run_id = ru.id)`,
    [CHECK, runId],
  );
  const later = await db.query('select 1 from runs where check_id = $1 and id <> $2 and started_at >= $3 limit 1', [CHECK, runId, startedAt]);
  if (later.rows[0] || unsummarized.rows.length > 0) {
    await db.query('select rebuild_changes($1)', [CHECK]);
    return;
  }
  await db.query(
    `insert into changes (check_id, asset_id, run_id, changed_at, from_outcome, to_outcome)
     select r.check_id, r.asset_id, r.run_id, $3, last.outcome, r.outcome
     from results r
     join check_outcomes co on co.check_id = r.check_id and co.outcome = r.outcome and co.settled
     join lateral (
       select r2.outcome
       from results r2
       join runs ru2 on ru2.id = r2.run_id
       join check_outcomes co2 on co2.check_id = r2.check_id and co2.outcome = r2.outcome and co2.settled
       where r2.asset_id = r.asset_id and r2.check_id = r.check_id and ru2.started_at < $3
       order by ru2.started_at desc
       limit 1
     ) last on true
     where r.run_id = $1 and r.check_id = $2 and last.outcome <> r.outcome`,
    [runId, CHECK, startedAt],
  );
}

export interface DisputeInput { host: string; seen: string; from: string; date: string; note: string }

/** Replaces the hand-kept list of disputes for this check. A host that is not tracked is reported, not guessed at. */
export async function saveDisputes(pool: pg.Pool, disputes: DisputeInput[]): Promise<{ saved: number; unknownHosts: string[] }> {
  return transaction(pool, async (db) => {
    await db.query('delete from disputes where check_id = $1', [CHECK]);
    const unknownHosts: string[] = [];
    let saved = 0;
    for (const d of disputes) {
      const asset = await db.query(`select id from assets where kind = 'host' and identifier = $1`, [String(d.host).toLowerCase()]);
      if (!asset.rows[0]) { unknownHosts.push(d.host); continue; }
      await db.query('insert into disputes (asset_id, check_id, seen, seen_from, seen_on, note) values ($1, $2, $3, $4, $5, $6)', [asset.rows[0].id, CHECK, d.seen, d.from, d.date, d.note]);
      saved += 1;
    }
    return { saved, unknownHosts };
  });
}

const ROWS = `
  select s.id as sector, o.name, a.identifier as host, r.outcome as status, r.detail,
         d.note as dispute_note, d.seen as dispute_seen
  from results r
  join assets a on a.id = r.asset_id
  join organizations o on o.id = a.organization_id
  left join sectors s on s.id = o.sector_id
  left join disputes d on d.asset_id = a.id and d.check_id = r.check_id
  where r.run_id = $1
  order by s.position, o.name, a.identifier`;

/** What the stored-result query (ROWS) gives for one result. */
interface StoredDetail { groups?: string[]; protocol?: string | null; refusal?: string | null; error?: string | null; lastKnown?: string | null }
interface StoredResult {
  sector: string | null;
  name: string;
  host: string;
  status: string;
  detail: StoredDetail | null;
  dispute_note: string | null;
  dispute_seen: string | null;
}

function toRow(r: StoredResult) {
  const detail: StoredDetail = r.detail ?? {};
  // A result that a second network contradicts is flagged, never rewritten. The reader decides how to show it.
  const disputed = r.dispute_note && r.status !== 'unreachable' && r.status !== r.dispute_seen ? r.dispute_note : undefined;
  return {
    sector: r.sector, name: r.name, host: r.host, status: r.status,
    groups: detail.groups ?? [], protocol: detail.protocol ?? null, refusal: detail.refusal ?? null, error: detail.error ?? null,
    ...(detail.lastKnown ? { lastKnown: detail.lastKnown } : {}),
    ...(disputed ? { disputed } : {}),
  };
}

/** Every check, with when it last ran and how many runs it has. */
export async function checks(db: Db) {
  const out = await db.query(
    `select c.id, c.layer, c.asset_kind as "assetKind", c.title, c.question,
            (select max(started_at) from runs r where r.check_id = c.id) as "lastRun",
            (select count(*)::integer from runs r where r.check_id = c.id) as runs
     from checks c order by c.id`,
  );
  return out.rows;
}

/** The newest scan, in the shape of the tracker's data/latest.json. Null before the first scan. */
export async function latestScan(db: Db, vantage?: string) {
  const run = await db.query(
    `select id, started_at, vantage, tool from runs where check_id = $1 and ($2::text is null or vantage = $2) order by started_at desc limit 1`,
    [CHECK, vantage ?? null],
  );
  if (!run.rows[0]) return null;
  const rows = await db.query(ROWS, [run.rows[0].id]);
  return { scannedAt: run.rows[0].started_at.toISOString(), vantage: run.rows[0].vantage, scanner: run.rows[0].tool, results: rows.rows.map(toRow) };
}

/** One scan's totals, as one entry of the tracker's data/history.json. */
export interface HistoryDay {
  date: string;
  total: number;
  pq: number;
  classical: number;
  unreachable: number;
  sectors: Record<string, { total: number; pq: number }>;
}

/**
 * One entry per scan, oldest first, in the shape of data/history.json (without
 * the breakdown of reasons). Read from the totals stored when each scan was
 * saved, so the cost does not grow with the number of hosts.
 */
export async function history(db: Db): Promise<HistoryDay[]> {
  const totals = await db.query(
    `select ru.id, ru.started_at, t.outcome, t.sector_id as sector, t.assets as n
     from runs ru join run_totals t on t.run_id = ru.id
     where ru.check_id = $1 order by ru.started_at, ru.id`,
    [CHECK],
  );
  const days = new Map<string, HistoryDay>();
  for (const row of totals.rows) {
    const key = String(row.id);
    const day: HistoryDay = days.get(key) ?? { date: row.started_at.toISOString(), total: 0, pq: 0, classical: 0, unreachable: 0, sectors: {} };
    day.total += row.n;
    day[row.outcome as ScanRow['status']] += row.n;
    const sector = (day.sectors[row.sector] ??= { total: 0, pq: 0 });
    sector.total += row.n;
    if (row.outcome === 'pq') sector.pq += row.n;
    days.set(key, day);
  }
  return [...days.values()];
}

/**
 * Every time a host's settled answer changed, oldest first, in the shape of
 * data/changes.json. Read from the changes stored when each scan was saved.
 * Names and sectors are the host's current ones.
 */
export async function changes(db: Db) {
  const out = await db.query(
    `select c.changed_at, s.id as sector, o.name, a.identifier as host, c.from_outcome, c.to_outcome
     from changes c join assets a on a.id = c.asset_id join organizations o on o.id = a.organization_id left join sectors s on s.id = o.sector_id
     where c.check_id = $1 order by c.changed_at, a.identifier`,
    [CHECK],
  );
  return out.rows.map((r) => ({ date: r.changed_at.toISOString(), sector: r.sector, name: r.name, host: r.host, from: r.from_outcome, to: r.to_outcome }));
}

/** Everything on record for one host, oldest first. Null if the host is not tracked. */
export async function hostHistory(db: Db, host: string) {
  const asset = await db.query(
    `select a.id, a.identifier as host, o.name, s.id as sector from assets a join organizations o on o.id = a.organization_id left join sectors s on s.id = o.sector_id
     where a.kind = 'host' and a.identifier = $1`,
    [host.toLowerCase()],
  );
  if (!asset.rows[0]) return null;
  const rows = await db.query(
    `select ru.started_at, ru.vantage, r.outcome, r.detail from results r join runs ru on ru.id = r.run_id
     where r.asset_id = $1 and r.check_id = $2 order by ru.started_at`,
    [asset.rows[0].id, CHECK],
  );
  const { id, ...who } = asset.rows[0];
  return { ...who, answers: rows.rows.map((r) => ({ date: r.started_at.toISOString(), vantage: r.vantage, status: r.outcome, groups: r.detail?.groups ?? [], protocol: r.detail?.protocol ?? null, refusal: r.detail?.refusal ?? null })) };
}
