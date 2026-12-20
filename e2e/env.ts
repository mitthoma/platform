// Settings shared by playwright.config.ts and the specs. The e2e run gets its
// own schema in the database DATABASE_URL names, so it can be wiped freely.

export const SCHEMA = 'e2e';
export const PORT = Number(process.env.E2E_PORT ?? 8797);
/** A second server with no tokens set, for the "switched off" answers. */
export const LOCKED_PORT = PORT + 1;

export const INGEST_TOKEN = 'e2e-ingest-token-0123456789abcdef';
export const GROUNDED_TOKEN = 'e2e-grounded-token-0123456789abcdef';
export const NIGHTSHIFT_TOKEN = 'e2e-nightshift-token-0123456789abcdef';
/** A token for a name that is a valid product id but has no row in products. */
export const GHOST_TOKEN = 'e2e-ghost-token-0123456789abcdef';
export const REPORT_TOKENS = `grounded=${GROUNDED_TOKEN},nightshift=${NIGHTSHIFT_TOKEN},ghost=${GHOST_TOKEN}`;

export const BASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/platform_e2e';

/** DATABASE_URL with the e2e schema as the search path. */
export function e2eDatabaseUrl(): string {
  const url = new URL(BASE_URL);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  return url.href;
}

export const LOCKED_URL = `http://127.0.0.1:${LOCKED_PORT}`;
