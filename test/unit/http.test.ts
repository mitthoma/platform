// The adapter between Node's http module and the API's request-to-response function.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { Request, Response } from '../../src/api.ts';
import { listener } from '../../src/http.ts';

const MB2 = 2 * 1024 * 1024;

function fakeRes() {
  const res = {
    status: 0,
    headers: {} as Record<string, string>,
    body: undefined as string | undefined,
    ended: false,
    writeHead(status: number, headers: Record<string, string>) {
      res.status = status;
      res.headers = headers;
      return res;
    },
    end(body?: string) {
      res.body = body;
      res.ended = true;
      return res;
    },
  };
  return res;
}

function fakeReq(init: { method?: string; url?: string; headers?: Record<string, string | string[]>; chunks?: Buffer[] }) {
  const chunks = init.chunks ?? [];
  return Object.assign(
    (async function* () {
      for (const c of chunks) yield c;
    })(),
    { method: init.method, url: init.url, headers: init.headers ?? {} },
  );
}

const ok = (body = '{"ok":true}'): Response => ({ status: 200, headers: { 'content-type': 'application/json' }, body });

describe('listener, called directly', () => {
  test('hands the API the method, the path without its query, the headers and the body', async () => {
    const handle = vi.fn(async (_r: Request) => ok());
    const res = fakeRes();
    await listener(handle)(fakeReq({ method: 'POST', url: '/v1/x?y=1#z', headers: { 'x-one': 'a', 'x-many': ['first', 'second'] }, chunks: [Buffer.from('{"a":'), Buffer.from('1}')] }) as never, res as never);
    expect(handle).toHaveBeenCalledWith({ method: 'POST', path: '/v1/x', headers: { 'x-one': 'a', 'x-many': 'first' }, body: '{"a":1}' });
    expect([res.status, res.body, res.headers]).toEqual([200, '{"ok":true}', { 'content-type': 'application/json' }]);
  });

  test('a request with no method or address is a GET of /', async () => {
    const handle = vi.fn(async (_r: Request) => ok());
    await listener(handle)(fakeReq({}) as never, fakeRes() as never);
    expect(handle).toHaveBeenCalledWith({ method: 'GET', path: '/', headers: {}, body: '' });
  });

  test('HEAD gets the status and headers and no body', async () => {
    const res = fakeRes();
    await listener(async () => ok('{"big":"body"}'))(fakeReq({ method: 'HEAD', url: '/' }) as never, res as never);
    expect([res.status, res.body, res.ended]).toEqual([200, undefined, true]);
  });

  test('a body over 2 MB is answered 413 without calling the API, and is read to the end', async () => {
    const handle = vi.fn(async () => ok());
    const res = fakeRes();
    const chunks = [Buffer.alloc(MB2), Buffer.alloc(1), Buffer.alloc(10)];
    const req = fakeReq({ method: 'POST', url: '/v1/checks/pq-key-exchange/runs', chunks });
    await listener(handle)(req as never, res as never);
    expect(handle).not.toHaveBeenCalled();
    expect(res.status).toBe(413);
    expect(res.headers).toEqual({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    expect(JSON.parse(res.body!)).toEqual({ error: 'The request is larger than 2 MB.' });
    expect((await req.next()).done).toBe(true);
  });

  test('a body of exactly 2 MB is passed on', async () => {
    const handle = vi.fn(async (r: Request) => ok(String(r.body?.length)));
    const res = fakeRes();
    await listener(handle)(fakeReq({ method: 'POST', url: '/', chunks: [Buffer.alloc(MB2 - 1, 'a'), Buffer.from('b')] }) as never, res as never);
    expect(res.body).toBe(String(MB2));
  });

  test('a body in many pieces, including multi-byte characters split across them, is joined before decoding', async () => {
    const handle = vi.fn(async (r: Request) => ok(r.body));
    const res = fakeRes();
    const text = Buffer.from('{"name":"Société Générale"}');
    await listener(handle)(fakeReq({ method: 'POST', url: '/', chunks: [text.subarray(0, 16), text.subarray(16)] }) as never, res as never);
    expect(res.body).toBe('{"name":"Société Générale"}');
  });
});

describe('listener, over a real socket', () => {
  let server: http.Server;
  let base: string;
  const seen: Request[] = [];

  beforeAll(async () => {
    server = http.createServer(
      listener(async (r) => {
        seen.push(r);
        if (r.path === '/teapot') return { status: 418, headers: { 'x-why': 'tea' }, body: 'short and stout' };
        return ok(JSON.stringify({ method: r.method, path: r.path, body: r.body }));
      }),
    );
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  test('passes status, headers and body through', async () => {
    const out = await fetch(`${base}/teapot`);
    expect(out.status).toBe(418);
    expect(out.headers.get('x-why')).toBe('tea');
    expect(await out.text()).toBe('short and stout');
  });

  test('a posted body and the query string', async () => {
    const out = await fetch(`${base}/echo?q=1`, { method: 'POST', body: 'hello', headers: { 'x-custom': 'yes' } });
    expect(await out.json()).toEqual({ method: 'POST', path: '/echo', body: 'hello' });
    expect(seen.at(-1)?.headers['x-custom']).toBe('yes');
  });

  test('HEAD over the wire has no body', async () => {
    const out = await fetch(`${base}/echo`, { method: 'HEAD' });
    expect(out.status).toBe(200);
    expect(await out.text()).toBe('');
  });

  test('an oversized upload gets 413 and the connection still answers', async () => {
    const out = await fetch(`${base}/echo`, { method: 'POST', body: 'x'.repeat(MB2 + 5) });
    expect(out.status).toBe(413);
    expect(out.headers.get('cache-control')).toBe('no-store');
    expect((await fetch(`${base}/echo`)).status).toBe(200);
  });
});
