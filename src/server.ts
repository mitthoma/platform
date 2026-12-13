// Runs the API on this machine:  DATABASE_URL=... node src/server.ts

import http from 'node:http';
import { createApi } from './api.ts';
import { connect } from './db.ts';

const pool = connect();
const handle = createApi({ pool, ingestToken: process.env.INGEST_TOKEN });
const port = Number(process.env.PORT ?? 8787);

http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024 + 1) break;
    chunks.push(chunk);
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
  const out = await handle({ method: req.method ?? 'GET', path: url.pathname, headers, body: Buffer.concat(chunks).toString('utf8') });
  res.writeHead(out.status, out.headers).end(req.method === 'HEAD' ? undefined : out.body);
}).listen(port, () => console.log(`listening on http://localhost:${port}`));
