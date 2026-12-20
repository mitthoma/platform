// Entry points for AWS Lambda. The API handler answers function-URL requests.
// The migrate handler is run by hand after a deploy.

import type pg from 'pg';
import { createApi } from './api.ts';
import { connect, migrate as runMigrations } from './db.ts';

let pool: pg.Pool | undefined;
let ingestToken: string | undefined;

async function secret(arn: string): Promise<string> {
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const out = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: arn }));
  return out.SecretString ?? '';
}

// The database password is read from Secrets Manager once per warm instance. It is never in the function's settings.
async function ready(): Promise<pg.Pool> {
  if (pool) return pool;
  // For running the built bundle on a laptop against a local database.
  if (process.env.DATABASE_URL) { ingestToken = process.env.INGEST_TOKEN; pool = connect(); return pool; }
  const db = JSON.parse(await secret(process.env.DB_SECRET_ARN!));
  ingestToken = process.env.INGEST_SECRET_ARN ? (await secret(process.env.INGEST_SECRET_ARN)).trim() : undefined;
  pool = connect('', { host: db.host, port: Number(db.port ?? 5432), user: db.username, password: db.password, database: db.dbname ?? process.env.DB_NAME, ssl: { rejectUnauthorized: true }, max: 2 });
  return pool;
}

/** The parts of a Lambda function-URL event (payload format 2.0) that the API reads. */
export interface FunctionUrlEvent {
  requestContext?: { http?: { method?: string } };
  rawPath?: string;
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
}

export async function api(event: FunctionUrlEvent) {
  const db = await ready();
  const body = event.body && event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  const out = await createApi({ pool: db, ingestToken })({
    method: event.requestContext?.http?.method ?? 'GET',
    path: event.rawPath ?? '/',
    headers: event.headers ?? {},
    body,
  });
  return { statusCode: out.status, headers: out.headers, body: out.body };
}

export async function migrate() {
  const applied = await runMigrations(await ready());
  return { applied };
}
