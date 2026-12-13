// Entry point on Vercel. One function answers every address.
//
// DATABASE_URL is set by the database provider's Vercel integration, and
// should be the pooled address: a function may run as many copies at once,
// and each holds at most two connections.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApi } from './api.ts';
import { connect } from './db.ts';
import { listener } from './http.ts';

let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined;

export default function vercel(req: IncomingMessage, res: ServerResponse) {
  handler ??= listener(createApi({ pool: connect(process.env.DATABASE_URL, { max: 2 }), ingestToken: process.env.INGEST_TOKEN }));
  return handler(req, res);
}
