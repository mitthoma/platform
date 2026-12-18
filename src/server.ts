// Runs the API on this machine:  DATABASE_URL=... node src/server.ts

import http from 'node:http';
import { createApi } from './api.ts';
import { connect } from './db.ts';
import { listener } from './http.ts';
import { parseTokens } from './reports.ts';

const handle = createApi({ pool: connect(), ingestToken: process.env.INGEST_TOKEN, reportTokens: parseTokens(process.env.REPORT_TOKENS) });
const port = Number(process.env.PORT ?? 8787);
http.createServer(listener(handle)).listen(port, () => console.log(`listening on http://localhost:${port}`));
