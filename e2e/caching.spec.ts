// ETags, 304s, HEAD and what each answer allows a browser or CDN to keep.

import { expect, test } from '@playwright/test';

const READS = [
  '/v1/checks',
  '/v1/checks/pq-key-exchange/latest',
  '/v1/checks/pq-key-exchange/history',
  '/v1/checks/pq-key-exchange/changes',
  '/v1/hosts/a.example',
  '/v1/products',
  '/v1/products/grounded/reports',
  '/v1/products/grounded/reports/eval',
  '/v1/status',
];

for (const path of READS) {
  test(`${path}: same body, same tag; the tag back gets an empty 304`, async ({ request }) => {
    const first = await request.get(path);
    expect(first.status()).toBe(200);
    const tag = first.headers().etag;
    expect(tag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    expect((await request.get(path)).headers().etag).toBe(tag);

    for (const sent of [tag, `W/${tag}`, `"not-it", ${tag}`, '*']) {
      const again = await request.get(path, { headers: { 'if-none-match': sent } });
      expect(again.status(), sent).toBe(304);
      expect(await again.text()).toBe('');
      expect(again.headers().etag).toBe(tag);
      expect(again.headers()['cache-control']).toBe('public, max-age=60');
      expect(again.headers()['cdn-cache-control']).toBe('public, max-age=300, stale-while-revalidate=300');
      expect(again.headers()['access-control-allow-origin']).toBe('*');
    }
    expect((await request.get(path, { headers: { 'if-none-match': '"not-it"' } })).status()).toBe(200);
  });
}

test('errors, /health and unknown addresses are never turned into a 304', async ({ request }) => {
  for (const path of ['/nowhere', '/v1/hosts/nobody.example', '/v1/products/no-such-product/reports']) {
    expect((await request.get(path, { headers: { 'if-none-match': '*' } })).status(), path).toBe(404);
  }
  expect((await request.get('/health', { headers: { 'if-none-match': '*' } })).status()).toBe(200);
});

test('HEAD answers with the headers of a GET and no body', async ({ request }) => {
  const get = await request.get('/v1/checks');
  const head = await request.head('/v1/checks');
  expect(head.status()).toBe(200);
  expect(await head.text()).toBe('');
  expect(head.headers().etag).toBe(get.headers().etag);
  expect(head.headers()['content-type']).toBe('application/json; charset=utf-8');
  expect((await request.head('/nowhere')).status()).toBe(404);
  expect((await request.head('/v1/checks', { headers: { 'if-none-match': get.headers().etag } })).status()).toBe(304);
});

test('a new scan changes the tag of the routes it changes', async ({ request }) => {
  const before = (await request.get('/v1/checks/pq-key-exchange/history')).headers().etag;
  const saved = await request.post('/v1/checks/pq-key-exchange/runs', {
    headers: { authorization: 'Bearer e2e-ingest-token-0123456789abcdef' },
    data: { scannedAt: '2026-10-01T00:00:00Z', results: [{ sector: 'caching', name: 'Cache', host: 'cache.example', status: 'pq' }] },
  });
  expect(saved.status()).toBe(201);
  const after = await request.get('/v1/checks/pq-key-exchange/history', { headers: { 'if-none-match': before } });
  expect(after.status()).toBe(200);
  expect(after.headers().etag).not.toBe(before);
});
