// Status: has each product's scheduled job run as recently as it should?
//
// A product's last run is the newest thing it sent: any report of any kind,
// and for the tracker, any saved scan. Whether that run went well is what the
// reports routes are for. This only asks whether one arrived.

import type pg from 'pg';
import { CHECK } from './tracker.ts';

type Db = Pick<pg.Pool, 'query'>;

/**
 * How many hours may pass after a product's last run before it counts as
 * late. Each of these runs once a day, so 36 hours is one missed run plus
 * slack for a slow or retried job. A product that is not listed has no
 * schedule anyone relies on yet (nightshift runs when there is work, and the
 * others send nothing), so it is never late. Add it here when it starts
 * sending reports on a schedule.
 */
export const EXPECTED_HOURS: Readonly<Record<string, number>> = {
  'pq-tracker': 36,
  grounded: 36,
  'agent-access-audit': 36,
};

/** The product whose scans count as runs. */
const SCANS_FOR = 'pq-tracker';

export interface ProductStatus {
  id: string;
  name: string;
  repo: string;
  lastRun: string | null;
  expectedWithinHours: number | null;
  /** When the product became late: the last run plus the hours allowed. Null if it is not late, or has never run. */
  lateSince: string | null;
  late: boolean;
}

/**
 * Whether a product is late, given its last run and the hours it is allowed.
 * A product with a schedule that has never run is late. A product with no
 * schedule never is. The answer holds no reading of the clock, so the same
 * data gives the same body, and the route can be cached like the others.
 */
export function judge(lastRun: Date | null, expectedHours: number | null, now: Date): { late: boolean; lateSince: string | null } {
  if (expectedHours === null) return { late: false, lateSince: null };
  if (lastRun === null) return { late: true, lateSince: null };
  const due = lastRun.getTime() + expectedHours * 3600 * 1000;
  return now.getTime() > due ? { late: true, lateSince: new Date(due).toISOString() } : { late: false, lateSince: null };
}

/** Every product, with its last run and whether it is later than expected. */
export async function status(db: Db, now: Date = new Date()): Promise<ProductStatus[]> {
  // greatest() skips nulls, so a product with reports but no scans, or the reverse, still gets its newest.
  const out = await db.query<{ id: string; name: string; repo: string; last_run: Date | null }>(
    `select p.id, p.name, p.repo,
            greatest(
              (select max(r.ran_at) from reports r where r.product_id = p.id),
              case when p.id = $1 then (select max(started_at) from runs where check_id = $2) end
            ) as last_run
     from products p order by p.id`,
    [SCANS_FOR, CHECK],
  );
  return out.rows.map((p) => {
    const lastRun = p.last_run === null ? null : new Date(p.last_run);
    const expected = EXPECTED_HOURS[p.id] ?? null;
    return {
      id: p.id,
      name: p.name,
      repo: p.repo,
      lastRun: lastRun?.toISOString() ?? null,
      expectedWithinHours: expected,
      ...judge(lastRun, expected, now),
    };
  });
}
