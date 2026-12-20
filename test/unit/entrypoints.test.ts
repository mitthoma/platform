// The four ways the API is started: the Vercel function, the Lambda
// handlers, the local server and the migrate command. The database and the
// network are replaced; the API itself is real.

import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { FunctionUrlEvent } from '../../src/lambda.ts';

const db = vi.hoisted(() => ({
  connect: vi.fn(),
  migrate: vi.fn(),
}));
vi.mock('../../src/db.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), connect: db.connect, migrate: db.migrate }));

const secretsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-secrets-manager', () => ({
  GetSecretValueCommand: class { input: unknown; constructor(input: unknown) { this.input = input; } },
  SecretsManagerClient: class { send = secretsSend; },
}));

const pool = { query: vi.fn(async () => ({ rows: [] })), end: vi.fn(async () => {}) };

beforeEach(() => {
  vi.resetModules();
  db.connect.mockReset().mockReturnValue(pool);
  db.migrate.mockReset().mockResolvedValue([]);
  secretsSend.mockReset();
  pool.query.mockClear();
  pool.end.mockClear();
});

function call(handler: (req: never, res: never) => Promise<void>, method: string, url: string, headers: Record<string, string> = {}, body = '') {
  return new Promise<{ status: number; headers: Record<string, string>; body: string | undefined }>((resolve) => {
    const req = Object.assign((async function* () { if (body) yield Buffer.from(body); })(), { method, url, headers });
    const res = {
      status: 0,
      headers: {} as Record<string, string>,
      writeHead(status: number, h: Record<string, string>) { this.status = status; this.headers = h; return this; },
      end(text?: string) { resolve({ status: this.status, headers: this.headers, body: text }); },
    };
    void handler(req as never, res as never);
  });
}

describe('Vercel', () => {
  test('with no database attached, every address answers 503 and nothing is kept', async () => {
    const { vercelHandler } = await import('../../src/vercel.ts');
    const handler = vercelHandler({});
    const out = await call(handler, 'GET', '/v1/checks');
    expect(out.status).toBe(503);
    expect(out.headers).toEqual({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    expect(JSON.parse(out.body!)).toEqual({ error: 'No database is connected to this deployment yet.' });
    expect((await call(handler, 'HEAD', '/health')).body).toBeUndefined();
    expect(db.connect).not.toHaveBeenCalled();
  });

  test('once the address is set, the next request connects, with two connections at most, and later ones reuse it', async () => {
    const { vercelHandler } = await import('../../src/vercel.ts');
    const env: Record<string, string | undefined> = {};
    const handler = vercelHandler(env);
    expect((await call(handler, 'GET', '/health')).status).toBe(503);
    env.DATABASE_URL = 'postgres://u:p@h/db';
    expect((await call(handler, 'GET', '/health')).status).toBe(200);
    expect((await call(handler, 'GET', '/health')).status).toBe(200);
    expect(db.connect).toHaveBeenCalledTimes(1);
    expect(db.connect).toHaveBeenCalledWith('postgres://u:p@h/db', { max: 2 });
  });

  test('the scan and report tokens come from the environment', async () => {
    const { vercelHandler } = await import('../../src/vercel.ts');
    const handler = vercelHandler({ DATABASE_URL: 'postgres://x', INGEST_TOKEN: 'i'.repeat(32), REPORT_TOKENS: `grounded=${'g'.repeat(32)}` });
    const scan = await call(handler, 'POST', '/v1/checks/pq-key-exchange/runs', { authorization: `Bearer ${'i'.repeat(32)}` }, '{nope');
    expect(scan.status).toBe(400);
    const report = await call(handler, 'POST', '/v1/products/grounded/reports', { authorization: `Bearer ${'g'.repeat(32)}` }, '{nope');
    // The token was accepted; the product lookup comes back empty from the fake pool.
    expect(report.status).toBe(404);
  });

  test('a badly written REPORT_TOKENS is logged without the token, and reads keep working', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { vercelHandler } = await import('../../src/vercel.ts');
    const handler = vercelHandler({ DATABASE_URL: 'postgres://x', REPORT_TOKENS: 'grounded=sekrit' });
    expect((await call(handler, 'GET', '/health')).status).toBe(200);
    expect((await call(handler, 'POST', '/v1/products/grounded/reports', { authorization: 'Bearer sekrit' }, '{}')).status).toBe(401);
    expect(log).toHaveBeenCalledWith('REPORT_TOKENS: the token for grounded is shorter than 24 characters.');
    expect(log.mock.calls.flat().join(' ')).not.toContain('sekrit');
  });

  test('the default export reads process.env', async () => {
    vi.stubEnv('DATABASE_URL', '');
    const handler = (await import('../../src/vercel.ts')).default;
    expect((await call(handler, 'GET', '/health')).status).toBe(503);
  });
});

describe('Lambda', () => {
  const event = (extra: Partial<FunctionUrlEvent> = {}) => ({ requestContext: { http: { method: 'GET' } }, rawPath: '/health', headers: {}, ...extra });

  test('on a laptop, DATABASE_URL and INGEST_TOKEN are used directly and the pool is kept between calls', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://local');
    vi.stubEnv('INGEST_TOKEN', 'i'.repeat(32));
    const { api } = await import('../../src/lambda.ts');
    expect(await api(event())).toEqual({ statusCode: 200, headers: expect.objectContaining({ 'cache-control': 'no-store' }), body: '{"ok":true}' });
    await api(event());
    expect(db.connect).toHaveBeenCalledTimes(1);
    expect(db.connect).toHaveBeenCalledWith();
    const scan = await api(event({ requestContext: { http: { method: 'POST' } }, rawPath: '/v1/checks/pq-key-exchange/runs', headers: { authorization: `Bearer ${'i'.repeat(32)}` }, body: '{nope' }));
    expect(scan.statusCode).toBe(400);
    expect(secretsSend).not.toHaveBeenCalled();
  });

  test('on AWS, the password and the scan token are read from Secrets Manager once', async () => {
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('DB_SECRET_ARN', 'arn:db');
    vi.stubEnv('INGEST_SECRET_ARN', 'arn:ingest');
    vi.stubEnv('DB_NAME', 'fallback');
    secretsSend.mockImplementation(async (command: { input: { SecretId: string } }) =>
      command.input.SecretId === 'arn:db'
        ? { SecretString: JSON.stringify({ host: 'db.internal', port: '6543', username: 'admin', password: 'pw' }) }
        : { SecretString: `  ${'t'.repeat(48)}\n` });
    const { api } = await import('../../src/lambda.ts');
    await api(event());
    await api(event());
    expect(secretsSend).toHaveBeenCalledTimes(2);
    expect(db.connect).toHaveBeenCalledWith('', { host: 'db.internal', port: 6543, user: 'admin', password: 'pw', database: 'fallback', ssl: { rejectUnauthorized: true }, max: 2 });
    const post = (token: string) => api(event({ requestContext: { http: { method: 'POST' } }, rawPath: '/v1/checks/pq-key-exchange/runs', headers: { authorization: `Bearer ${token}` }, body: '{nope' }));
    expect((await post('t'.repeat(48))).statusCode).toBe(400);
    expect((await post('wrong')).statusCode).toBe(401);
  });

  test('on AWS with no scan token secret, saving is off; the port and database name default', async () => {
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('DB_SECRET_ARN', 'arn:db');
    vi.stubEnv('INGEST_SECRET_ARN', '');
    secretsSend.mockResolvedValue({ SecretString: JSON.stringify({ host: 'h', username: 'u', password: 'p', dbname: 'platform' }) });
    const { api } = await import('../../src/lambda.ts');
    const out = await api(event({ requestContext: { http: { method: 'POST' } }, rawPath: '/v1/checks/pq-key-exchange/runs', body: '{}' }));
    expect(out.statusCode).toBe(503);
    expect(db.connect).toHaveBeenCalledWith('', expect.objectContaining({ port: 5432, database: 'platform' }));
  });

  test('an empty secret is read as no token', async () => {
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('DB_SECRET_ARN', 'arn:db');
    vi.stubEnv('INGEST_SECRET_ARN', 'arn:ingest');
    secretsSend.mockImplementation(async (command: { input: { SecretId: string } }) =>
      command.input.SecretId === 'arn:db' ? { SecretString: '{"host":"h"}' } : {});
    const { api } = await import('../../src/lambda.ts');
    const out = await api(event({ requestContext: { http: { method: 'POST' } }, rawPath: '/v1/checks/pq-key-exchange/runs', body: '{}' }));
    expect(out.statusCode).toBe(503);
  });

  test('a function-URL event is turned into a request: base64 bodies, and defaults for what is missing', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://local');
    vi.stubEnv('INGEST_TOKEN', 'i'.repeat(32));
    const { api } = await import('../../src/lambda.ts');
    expect((await api({})).statusCode).toBe(404);
    const encoded = await api(event({ requestContext: { http: { method: 'POST' } }, rawPath: '/v1/checks/pq-key-exchange/runs', headers: { authorization: `Bearer ${'i'.repeat(32)}` }, body: Buffer.from('{nope').toString('base64'), isBase64Encoded: true }));
    expect(JSON.parse(encoded.body)).toEqual({ error: 'The body is not JSON.' });
    const plain = await api(event({ requestContext: { http: { method: 'POST' } }, rawPath: '/v1/checks/pq-key-exchange/runs', headers: { authorization: `Bearer ${'i'.repeat(32)}` }, body: 'e25vcGU=', isBase64Encoded: false }));
    expect(JSON.parse(plain.body)).toEqual({ error: 'The body is not JSON.' });
    expect((await api(event({ rawPath: '/v1/checks', headers: undefined }))).statusCode).toBe(200);
  });

  test('the migrate handler applies migrations to the same pool', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://local');
    db.migrate.mockResolvedValue(['001_init.sql']);
    const { migrate } = await import('../../src/lambda.ts');
    expect(await migrate()).toEqual({ applied: ['001_init.sql'] });
    expect(db.migrate).toHaveBeenCalledWith(pool);
  });
});

describe('local server', () => {
  test('listens on PORT, or 8787, with tokens from the environment', async () => {
    const listen = vi.fn((_port: number, done: () => void) => done());
    const createServer = vi.fn(() => ({ listen }));
    vi.doMock('node:http', () => ({ default: { createServer } }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    vi.stubEnv('PORT', '');
    vi.stubEnv('REPORT_TOKENS', `grounded=${'g'.repeat(32)}`);
    delete process.env.PORT;
    await import('../../src/server.ts');
    expect(listen).toHaveBeenCalledWith(8787, expect.any(Function));
    expect(log).toHaveBeenCalledWith('listening on http://localhost:8787');
    expect(db.connect).toHaveBeenCalledTimes(1);

    vi.resetModules();
    vi.stubEnv('PORT', '9999');
    await import('../../src/server.ts');
    expect(listen).toHaveBeenLastCalledWith(9999, expect.any(Function));
    vi.doUnmock('node:http');
  });

  test('a badly written REPORT_TOKENS stops it from starting', async () => {
    vi.doMock('node:http', () => ({ default: { createServer: vi.fn(() => ({ listen: vi.fn() })) } }));
    vi.stubEnv('REPORT_TOKENS', 'grounded=short');
    await expect(import('../../src/server.ts')).rejects.toThrow('shorter than 24');
    vi.doUnmock('node:http');
  });
});

describe('migrate command', () => {
  const exited = () => new Promise<number>((resolve) => {
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { resolve(code); return undefined as never; }) as never);
  });

  test('says what it applied and closes the pool', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    db.migrate.mockResolvedValue(['003_x.sql', '004_y.sql']);
    await import('../../src/migrate.ts');
    await vi.waitFor(() => expect(pool.end).toHaveBeenCalled());
    expect(log).toHaveBeenCalledWith('Applied: 003_x.sql, 004_y.sql');
  });

  test('says when there was nothing to apply', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await import('../../src/migrate.ts');
    await vi.waitFor(() => expect(pool.end).toHaveBeenCalled());
    expect(log).toHaveBeenCalledWith('Nothing to apply.');
  });

  test('prints the error and exits 1 when a migration fails, still closing the pool', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = exited();
    db.migrate.mockRejectedValue(new Error('Migration 005_z.sql failed and was rolled back: boom'));
    await import('../../src/migrate.ts');
    expect(await code).toBe(1);
    expect(err).toHaveBeenCalledWith('Migration 005_z.sql failed and was rolled back: boom');
    expect(pool.end).toHaveBeenCalled();
  });

  test('exits 1 when there is no database address', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = exited();
    db.connect.mockImplementation(() => { throw new Error('DATABASE_URL is not set.'); });
    await import('../../src/migrate.ts');
    expect(await code).toBe(1);
  });
});
