# Architecture

What is where, how a request moves through it, and what stops a bad change from reaching `main`. The README says what the platform is for and how to deploy it. This is the map of the code.

## The parts

```
                 entry points (I/O, env)                         core (no env, no sockets)
  ┌──────────────────────────────────────────┐
  │ src/server.ts   local: node:http + env    │──┐
  │ src/vercel.ts   Vercel function + env     │──┤ listener()   ┌───────────────┐
  │                 (503 until DATABASE_URL)  │  ├─ src/http.ts ─▶│  src/api.ts   │  routes, auth, caching headers
  │ src/lambda.ts   Lambda + Secrets Manager  │──┘ (or direct)  │  createApi()  │
  └──────────────────────────────────────────┘                  └──────┬────────┘
                                                                        │
                      ┌──────────────────────┬──────────────────────────┼──────────────────────┐
                      ▼                      ▼                          ▼                      │
              src/tracker.ts         src/reports.ts             src/status.ts                  │
              scans: validate,       reports: validate,         last run per product,          │
              save, read back        save, read back,           judge() late or not            │
                                     parse REPORT_TOKENS                                       │
                      └──────────────────────┴──────────────────────────┘                      │
                                             ▼                                                 │
                                        src/db.ts  pool, transaction(), migrate(), Db / Queryable types
                                             ▼
                                   Postgres (db/migrations/*.sql)
```

| File | Does | Does not |
|---|---|---|
| `src/api.ts` | Maps a plain `Request` to a plain `Response`. Routing, token checks, body limits, JSON errors, cache headers, ETags and 304s. | Read the environment, open sockets, or write SQL. |
| `src/tracker.ts` | The post-quantum check: validates a scan, saves it as one run in one transaction, keeps the stored totals and changes current, and reads them back in the tracker's file shapes. | Know about HTTP. |
| `src/reports.ts` | Validates and stores a product's report, lists them, and parses the `REPORT_TOKENS` setting. | Decide whether a token is right (api.ts does). |
| `src/status.ts` | Each product's last run and whether it is late. `judge()` is pure and takes the clock as an argument. | Open issues (scripts/stale-issues.mjs does). |
| `src/db.ts` | The only module that imports `pg` for real: the pool, `transaction()`, `migrate()`, and the TLS fix in `keepFullVerification()`. | Hold any query about the data. |
| `src/http.ts` | Adapts Node's `IncomingMessage`/`ServerResponse` to the API, and refuses a body over 2 MB before reading it into memory. | Anything else. |
| `src/server.ts`, `src/vercel.ts`, `src/lambda.ts` | Read settings, build the pool, call `createApi()`. One per place the API runs. | Hold any logic worth testing apart from settings handling. |
| `src/migrate.ts` | `npm run migrate`. | |
| `src/import-tracker.ts`, `src/send-history.ts` | Load the tracker's committed history, straight into Postgres or through a running API. Both read git through `src/tracker-git.ts`. | |
| `scripts/build-vercel.mjs` | The Vercel build: migrations (production only, per `may-migrate.mjs`), then an esbuild bundle of `src/vercel.ts` in Build Output format. | |
| `scripts/stale-issues.mjs` | Run by `.github/workflows/stale.yml`. `plan()` is pure; `run()` does the HTTP to the platform and to GitHub. | |
| `infra/` | A CDK stack for AWS: private network, RDS Postgres, the two Lambda handlers, a function URL. Its own `package.json`, tested by the root vitest. | |

Dependencies point one way: entry points → `api.ts` → the three data modules → `db.ts`. Nothing in the core imports an entry point, reads `process.env` (except `db.ts`'s defaults for `DATABASE_URL` and `MIGRATIONS_DIR`), or writes to a socket. That is what lets `createApi()` be tested by calling it with a fake pool.

## How data moves

**A read.** `GET /v1/checks/pq-key-exchange/history` → the entry point turns the HTTP request into `{ method, path, headers, body }` → `api.ts` matches the path and calls `history()` → one query over `run_totals` → `api.ts` wraps it with cache headers and an ETag → a matching `If-None-Match` gets an empty 304 instead.

**A scan.** The tracker's scheduled job posts `data/latest.json` to `POST /v1/checks/pq-key-exchange/runs` with the ingest token. `api.ts` checks the token, then the size, then that it is JSON. `saveScan()` validates every field (`validateScan()`; a failure is a 422 that names the field), then in one transaction: upserts sectors, organizations and hosts, inserts the run and its results, writes the run's totals, and records which hosts changed their settled answer. A scan that arrives out of order rebuilds the stored changes from the `outcome_changes` view instead. Saving the same scan twice writes nothing and answers 200.

**A report.** A product's job posts to `POST /v1/products/<id>/reports` with that product's token. The token is checked before the product's existence is revealed. `saveReport()` validates and inserts; a duplicate `(product, kind, ranAt)` is a 200 with `saved: false`.

**Late products.** `/v1/status` takes each product's newest report (and, for the tracker, newest scan) and compares it with `EXPECTED_HOURS` in `status.ts`. Every six hours `stale.yml` reads that route and opens or closes one issue per late product.

## Boundaries worth keeping

- **The database holds two rules itself.** A result can only carry an outcome its check defines, and only belong to a run of the same check (composite foreign keys in `001_init.sql`). Code that gets this wrong fails at the insert.
- **The view is the definition of a change; the table is a cache of it.** `test/platform.test.ts` holds the stored `changes` table equal to the `outcome_changes` view after every kind of save.
- **Errors carry no database detail.** Validation errors are plain `Error`s and become 422s with their message. Anything with a `code` (pg's errors) becomes a 500 with a fixed sentence, and the detail goes to the log.
- **Caching is decided in one place.** Read routes go through `read()` in `api.ts`. Everything else is `no-store`.
- **Schema changes are new files.** `migrate()` applies unrecorded files in name order, each in its own transaction, under an advisory lock.

## Settings

Each entry point reads its own settings, because each place gets them differently:

| Setting | server.ts | vercel.ts | lambda.ts |
|---|---|---|---|
| Database | `DATABASE_URL` | `DATABASE_URL` (503 until set) | `DB_SECRET_ARN` from Secrets Manager, or `DATABASE_URL` on a laptop |
| Ingest token | `INGEST_TOKEN` | `INGEST_TOKEN` | `INGEST_SECRET_ARN` from Secrets Manager |
| Report tokens | `REPORT_TOKENS`, a bad value stops startup | `REPORT_TOKENS`, a bad value switches report writes off and logs why | not read: report writes are refused on AWS |

## Tests

| Layer | Where | Runs against | Run by |
|---|---|---|---|
| Unit | `test/unit/*.test.ts` | Nothing. The pool, git, esbuild, fetch and the AWS SDK are replaced at the edge with `vi.mock` or a fake object. | `npm run test:unit` |
| Database | `test/*.test.ts` | A real Postgres. Each test gets its own migrated schema from `test/helpers/db.ts`, dropped when it ends. | `npm test` |
| End to end | `e2e/*.spec.ts` | The real server (`node src/server.ts`, twice: one with tokens, one without) on a real Postgres, over HTTP with Playwright's `request` fixture. `global.setup.ts` migrates and seeds an `e2e` schema through the API. No browser. | `npm run test:e2e` |
| Infra | `infra/test/` | The synthesized CloudFormation template. No AWS account. | `cd infra && npm test` |
| Real data | CI job only | The tracker's whole committed history, imported twice and compared with its own summaries. | `node src/import-tracker.ts <repo>` |

Coverage thresholds are in `vitest.config.ts`, two points under what the suite reached when they were set.

## How CI gates a change

`.github/workflows/ci.yml` runs six jobs on every pull request and every push to `main`: **Typecheck** (`tsc --noEmit` over src, tests and config), **Unit tests** (vitest with coverage, against a Postgres service), **E2E** (Playwright against a Postgres service), **Build** (the Vercel build with no database, then loads the bundle and checks it exports a handler), **Import the tracker's real history** and **AWS template** (infra tests and `cdk synth`). All six are required checks in `.github/rulesets/main.json`, which also requires a pull request, blocks force-pushes and deletion of `main`, and requires review threads to be resolved. Renaming a job means changing the ruleset in the same pull request.

Vercel builds every branch as a preview. Only the production build applies migrations (`scripts/may-migrate.mjs`), because previews share the production database address.
