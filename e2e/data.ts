// What the setup project saves, and helpers the specs use to build more.

export const SEEDED_HOSTS = ['a.example', 'b.example', 'c.example', 'd.example'];
export const S1 = '2026-12-01T06:00:00.000Z';
export const S2 = '2026-12-02T06:00:00.000Z';

type Status = 'pq' | 'classical' | 'unreachable';

export function result(host: string, status: Status, extra: Record<string, unknown> = {}) {
  return {
    sector: 'banks',
    name: host.split('.')[0].toUpperCase(),
    host,
    status,
    groups: status === 'pq' ? ['X25519MLKEM768'] : [],
    protocol: status === 'unreachable' ? null : 'TLSv1.3',
    refusal: status === 'classical' ? 'ERR_SSL_ALERT' : null,
    error: status === 'unreachable' ? 'ETIMEDOUT' : null,
    ...extra,
  };
}

export const scan = (scannedAt: string, results: unknown[]) => ({ scannedAt, scanner: { node: 'v22', tool: 'e2e' }, results });

/** A moment rounded down to the second, as an ISO string. */
export const secondsAgo = (seconds: number) => new Date(Math.floor(Date.now() / 1000) * 1000 - seconds * 1000).toISOString();

/**
 * Three scans. a.example goes classical to pq on the 2nd; b.example goes pq to
 * classical in the newest scan; c.example is unreachable first, which is not
 * a settled answer, so its first settled answer is no change; d.example is in
 * another sector and drops out last, which is not a change either.
 */
export function seedScans(newest: string) {
  return [
    scan(S1, [result('a.example', 'classical'), result('b.example', 'pq'), result('c.example', 'unreachable'), result('d.example', 'classical', { sector: 'retail' })]),
    scan(S2, [result('a.example', 'pq'), result('b.example', 'pq'), result('c.example', 'classical'), result('d.example', 'classical', { sector: 'retail' })]),
    scan(newest, [result('a.example', 'pq'), result('b.example', 'classical'), result('c.example', 'classical'), result('d.example', 'unreachable', { sector: 'retail', lastKnown: 'classical' })]),
  ];
}

export const report = (kind: string, ranAt: string, extra: Record<string, unknown> = {}) => ({ kind, ranAt, ok: true, ...extra });
