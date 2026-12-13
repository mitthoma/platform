// The HTTP API, as one function from a request to a response. The local
// server and the Lambda entry point both call it, so there is one set of
// routes and one set of tests.

import { timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { changes, history, hostHistory, latestScan, saveScan, CHECK } from './tracker.ts';

export interface Request {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface Response {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface Options {
  pool: pg.Pool;
  /** Secret the scan job sends to save a scan. Uploads are refused when it is unset. */
  ingestToken?: string;
}

const MAX_BODY = 2 * 1024 * 1024;

const json = (status: number, data: unknown, extra: Record<string, string> = {}): Response => ({
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', ...extra },
  body: JSON.stringify(data),
});

// Read routes are public data, so any site may fetch them and a short cache is safe.
const read = (data: unknown) => json(200, data, { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' });
const fail = (status: number, error: string) => json(status, { error });

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApi({ pool, ingestToken }: Options) {
  return async function handle(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    const path = request.path.replace(/\/+$/, '') || '/';
    try {
      if (method === 'GET' || method === 'HEAD') {
        if (path === '/health') {
          await pool.query('select 1');
          return json(200, { ok: true });
        }
        if (path === '/v1/checks') {
          const out = await pool.query(
            `select c.id, c.layer, c.asset_kind as "assetKind", c.title, c.question,
                    (select max(started_at) from runs r where r.check_id = c.id) as "lastRun",
                    (select count(*)::integer from runs r where r.check_id = c.id) as runs
             from checks c order by c.id`,
          );
          return read(out.rows);
        }
        if (path === `/v1/checks/${CHECK}/latest`) {
          const scan = await latestScan(pool);
          return scan ? read(scan) : fail(404, 'No scan has been saved yet.');
        }
        if (path === `/v1/checks/${CHECK}/history`) return read(await history(pool));
        if (path === `/v1/checks/${CHECK}/changes`) return read(await changes(pool));
        const host = path.match(/^\/v1\/hosts\/([A-Za-z0-9.-]{1,253})$/);
        if (host) {
          const out = await hostHistory(pool, host[1]);
          return out ? read(out) : fail(404, 'That host is not tracked.');
        }
        return fail(404, 'No such address.');
      }

      if (method === 'POST' && path === `/v1/checks/${CHECK}/runs`) {
        if (!ingestToken) return fail(503, 'Saving scans is switched off here.');
        const given = (request.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        if (!given || !sameToken(given, ingestToken)) return fail(401, 'Missing or wrong token.');
        if (!request.body || request.body.length > MAX_BODY) return fail(413, 'The scan is missing or larger than 2 MB.');
        let scan: unknown;
        try { scan = JSON.parse(request.body); } catch { return fail(400, 'The body is not JSON.'); }
        try {
          const out = await saveScan(pool, scan, { vantage: 'github-actions', source: 'scan' });
          return json(out.saved ? 201 : 200, out);
        } catch (err) {
          // Validation errors say what was wrong with the file. They never include database detail.
          if (err instanceof Error && !('code' in err)) return fail(422, err.message);
          throw err;
        }
      }

      return fail(405, 'That method is not supported here.');
    } catch (err) {
      console.error(err);
      return fail(500, 'Something went wrong on this end.');
    }
  };
}
