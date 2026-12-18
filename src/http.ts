// Turns the API's request-to-response function into something Node's http
// module, and Vercel, can call.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Request, Response } from './api.ts';

const MAX_BODY = 2 * 1024 * 1024;

export function listener(handle: (request: Request) => Promise<Response>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk); // past the limit, the rest is read and thrown away
    }
    if (size > MAX_BODY) {
      res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'The request is larger than 2 MB.' }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
    const out = await handle({ method: req.method ?? 'GET', path: url.pathname, headers, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(out.status, out.headers).end(req.method === 'HEAD' ? undefined : out.body);
  };
}
