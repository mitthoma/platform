# Working in this repo

One API (`src/`) over one Postgres (`db/migrations/`), deployed to Vercel, with a CDK stack for AWS in `infra/`. Node 22 runs the TypeScript directly, so every file must use syntax that can simply be erased: no enums, no namespaces, no parameter properties, and imports of types marked `type`.

## Tests

- Unit and database tests use **vitest**. Unit tests live in `test/unit/` and replace the database, git, esbuild and the network at the edge. The tests in `test/*.test.ts` run against the Postgres in `DATABASE_URL`, each in its own migrated schema (`test/helpers/db.ts`).
- End-to-end tests use **Playwright** (`e2e/`). They start the real server with `node src/server.ts`, migrate and seed a schema called `e2e` through the API, and call every route with the `request` fixture. There is no browser.
- Every change needs tests: a unit test for the logic, and an e2e spec for any route that is added or changes what it answers. Do not skip or loosen a test to make CI pass.
- Coverage thresholds are in `vitest.config.ts`. Raise them when coverage goes up; do not lower them.

## Commands

```bash
npm ci
export DATABASE_URL=postgres://user:password@localhost:5432/platform_test
npm test                 # vitest (unit + database)
npm run test:unit        # unit tests only, no database needed
npm run test:coverage    # with coverage
npm run test:e2e         # Playwright, needs DATABASE_URL; wipes the e2e schema
npm run typecheck
npm run build            # Vercel bundle into .vercel/output
cd infra && npm ci && npm test   # the CDK stack, with the root vitest
```

## Rules

- A schema change is a new file in `db/migrations/`, never an edit to an old one.
- Read routes are cached (see "How long an answer is kept" in the README). Errors, `/health` and writes must stay `no-store`.
- Write routes check the token before saying anything about the product or the body.
- CI job names are required checks in `.github/rulesets/main.json`. Rename one and update the ruleset in the same change.
