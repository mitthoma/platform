// Entry point on Vercel. One function answers every address.
//
// DATABASE_URL is set by the database provider's Vercel integration, and
// should be the pooled address: a function may run as many copies at once,
// and each holds at most two connections.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApi } from './api.ts';
import { connect } from './db.ts';
import { listener } from './http.ts';
import { parseTokens } from './reports.ts';

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

// Deployed before the database is attached, every request used to crash with a
// bare 500. Now it says what is missing. Nothing is cached in that case, so the
// first request after the address is set works without a redeploy of this code.
export function vercelHandler(env: Record<string, string | undefined> = process.env): Handler {
  let handler: Handler | undefined;
  return async (req, res) => {
    if (!handler) {
      if (!env.DATABASE_URL) {
        res
          .writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          .end(req.method === 'HEAD' ? undefined : JSON.stringify({ error: 'No database is connected to this deployment yet.' }));
        return;
      }
      // A badly written REPORT_TOKENS switches report writes off and says why in the log. Everything else keeps working.
      let reportTokens = new Map<string, string>();
      try { reportTokens = parseTokens(env.REPORT_TOKENS); } catch (err) { console.error((err as Error).message); }
      handler = listener(createApi({ pool: connect(env.DATABASE_URL, { max: 2 }), ingestToken: env.INGEST_TOKEN, reportTokens }));
    }
    return handler(req, res);
  };
}

export default vercelHandler();
