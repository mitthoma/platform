// The HTTP API, as one function from a request to a response. The local
// server and the Lambda entry point both call it, so there is one set of
// routes and one set of tests.

import { createHash, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { changes, checks, history, hostHistory, latestScan, saveScan, CHECK } from './tracker.ts';
import { isSlug, productExists, products, reports, saveReport } from './reports.ts';
import { status } from './status.ts';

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
  /** Which secret may send reports for which product. A product with none cannot be written to. */
  reportTokens?: Map<string, string>;
}

/** The largest body any route takes. The Node adapter (http.ts) refuses a bigger one before it reaches here. */
export const MAX_BODY = 2 * 1024 * 1024;
const MAX_REPORT = 16 * 1024;

// Nothing is kept by a browser or a CDN unless a route says so. An error, a
// health check or the answer to an upload is only true for the moment it was sent.
const json = (status: number, data: unknown, extra: Record<string, string> = {}): Response => ({
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', ...extra },
  body: JSON.stringify(data),
});

// Read routes are public data that changes when a scan is saved, about once a
// day. A browser may keep an answer for a minute. The CDN in front keeps it for
// five, and for five more may hand out the old answer while it fetches a new
// one. So the longest a saved scan goes unseen is about ten minutes, and in
// between, a read costs neither a function run nor a database query.
const BROWSER_SECONDS = 60;
const CDN_SECONDS = 300;
const READ_HEADERS = {
  'access-control-allow-origin': '*',
  'cache-control': `public, max-age=${BROWSER_SECONDS}`,
  'cdn-cache-control': `public, max-age=${CDN_SECONDS}, stale-while-revalidate=${CDN_SECONDS}`,
};

/** A read answer, tagged with a fingerprint of its body so a caller who already has it can be told so. */
function read(data: unknown): Response {
  const out = json(200, data, READ_HEADERS);
  out.headers.etag = `"${createHash('sha256').update(out.body).digest('base64url').slice(0, 27)}"`;
  return out;
}
const fail = (status: number, error: string) => json(status, { error });

/** True when the caller's If-None-Match names this tag. A CDN may have marked the tag weak (W/) on the way through. */
export function sameTag(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\//, '');
  return ifNoneMatch.split(',').some((tag) => tag.trim() === '*' || bare(tag) === etag);
}

/** Swaps a read answer for an empty 304 when the caller already holds the same body. */
function unlessUnchanged(request: Request, out: Response): Response {
  if (out.status !== 200 || !out.headers.etag || !sameTag(request.headers['if-none-match'], out.headers.etag)) return out;
  const { 'content-type': _type, ...headers } = out.headers;
  return { status: 304, headers, body: '' };
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The token after "Bearer " in the authorization header, or '' when there is none. */
const bearer = (request: Request): string => (request.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

/**
 * The end of both write routes: parse the body, store it, and answer 201 for
 * something new or 200 for something already held. A validation error says
 * what was wrong with the body (422) and never carries database detail. Any
 * other error is this end's, and goes to the 500 in the handler.
 */
async function save(body: string, store: (data: unknown) => Promise<{ saved: boolean }>): Promise<Response> {
  let data: unknown;
  try { data = JSON.parse(body); } catch { return fail(400, 'The body is not JSON.'); }
  try {
    const out = await store(data);
    return json(out.saved ? 201 : 200, out);
  } catch (err) {
    if (err instanceof Error && !('code' in err)) return fail(422, err.message);
    throw err;
  }
}

export function createApi({ pool, ingestToken, reportTokens = new Map() }: Options) {
  async function get(path: string): Promise<Response> {
    if (path === '/health') {
      await pool.query('select 1');
      return json(200, { ok: true });
    }
    if (path === '/v1/checks') return read(await checks(pool));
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
    if (path === '/v1/products') return read(await products(pool));
    if (path === '/v1/status') return read(await status(pool));
    const listed = path.match(/^\/v1\/products\/([a-z0-9-]{1,40})\/reports(?:\/([a-z0-9-]{1,40}))?$/);
    if (listed) {
      const out = await reports(pool, listed[1], listed[2]);
      return out ? read(out) : fail(404, 'There is no such product.');
    }
    return fail(404, 'No such address.');
  }

  return async function handle(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    const path = request.path.replace(/\/+$/, '') || '/';
    // save() is awaited, not just returned, so a database error inside it is caught here and becomes the 500.
    try {
      if (method === 'GET' || method === 'HEAD') return unlessUnchanged(request, await get(path));

      if (method === 'POST' && path === `/v1/checks/${CHECK}/runs`) {
        if (!ingestToken) return fail(503, 'Saving scans is switched off here.');
        const given = bearer(request);
        if (!given || !sameToken(given, ingestToken)) return fail(401, 'Missing or wrong token.');
        if (!request.body || request.body.length > MAX_BODY) return fail(413, 'The scan is missing or larger than 2 MB.');
        return await save(request.body, (scan) => saveScan(pool, scan, { vantage: 'github-actions', source: 'scan' }));
      }

      const report = method === 'POST' ? path.match(/^\/v1\/products\/([^/]{1,60})\/reports$/) : null;
      if (report) {
        const product = report[1];
        // The token is checked before anything is said about the product, so a caller without one learns nothing.
        const expected = reportTokens.get(product);
        const given = bearer(request);
        if (!given || !expected || !sameToken(given, expected)) return fail(401, 'Missing or wrong token for this product.');
        if (!isSlug(product) || !(await productExists(pool, product))) return fail(404, 'There is no such product.');
        if (!request.body || request.body.length > MAX_REPORT) return fail(413, 'The report is missing or larger than 16 KB.');
        return await save(request.body, (report) => saveReport(pool, product, report));
      }

      return fail(405, 'That method is not supported here.');
    } catch (err) {
      console.error(err);
      return fail(500, 'Something went wrong on this end.');
    }
  };
}
