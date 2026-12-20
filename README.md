# platform

One database and one API behind the things I build: the [Post-Quantum Tracker](https://github.com/mitthoma/pq-tracker), the [agent access audit](https://github.com/mitthoma/agent-access-audit) and [nightshift](https://github.com/mitthoma/nightshift)'s ledger.

Each of those started as files in git and a scheduled job. That works until you want to ask a question across them, or across time. This is where the answers go so they can be asked.

## Status

The tracker's layer is complete: every scan it has ever committed is in Postgres, and the API serves it. Every product can also send a report after each scheduled job, and the API says when each last ran, how it went, and whether it is late. Grounded and the access audit send reports. The tracker sends its scans. The audit's findings have tables and nothing writing to them yet. It runs on Vercel and Neon. The tracker site reads this API when it is given the address, and falls back to its own files when it is not or the API does not answer. There are two ways to deploy: free on Vercel and Neon, or sealed off on AWS for about $20 to $25 a month.

## The shape

| Thing | What it is |
|---|---|
| Organization | Who is being looked at |
| Asset | Something they own that can be checked: a website host, a code repository |
| Check | One question that can be asked of an asset |
| Run | One time a check was carried out, from one place, at one moment |
| Result | What one asset answered in one run |
| Finding | A specific thing a run noticed, with where it was seen |
| Dispute | A hand-kept note that someone else saw a different answer |

Two rules are held by the database, not by the code that writes to it. A result can only carry an answer its check defines. A result can only belong to a run of the same check. Try to break either and Postgres refuses.

"Did this site switch?" is defined by a view over the results: a settled answer that differs from the last settled answer, skipping the days it could not connect. Loaded with the tracker's real history, it gives the same five changes the tracker's own log holds, and the importer fails if it ever does not.

Reading that view means walking every result ever stored, so the answer is worked out once, when a scan is saved, and kept: the changes in one table, each scan's totals in another. The view stays as the definition, and a test holds the stored copy equal to it after every save, including a scan that turns up out of order. The history and changes routes read the two small tables.

The schema is in [`db/migrations/`](db/migrations), one file per change: the tables, the stored totals and changes, products and their reports, and the access audit's entry in the product list. [`docs/architecture.md`](docs/architecture.md) maps the code.

## The API

Public, read-only, JSON.

| Address | Gives |
|---|---|
| `GET /v1/checks` | The checks, and when each last ran |
| `GET /v1/checks/pq-key-exchange/latest` | The newest scan, every host |
| `GET /v1/checks/pq-key-exchange/history` | One line of totals per scan |
| `GET /v1/checks/pq-key-exchange/changes` | Every host whose answer changed |
| `GET /v1/hosts/<host>` | Everything on record for one host |
| `GET /v1/products` | Every product, with its newest report of each kind |
| `GET /v1/products/<product>/reports` | That product's last 100 reports, newest first |
| `GET /v1/products/<product>/reports/<kind>` | The same, for one kind of job |
| `GET /v1/status` | Every product's last run, and whether it is later than expected |
| `GET /health` | Whether the database answers |

Two addresses write. Each needs a token, checks every field before touching the database, and saving the same thing twice changes nothing.

- `POST /v1/checks/pq-key-exchange/runs` saves a scan.
- `POST /v1/products/<product>/reports` saves a report.

### Reports

Each product has jobs on a schedule: a scan, a scoring run, a data refresh, an agent run. The only record of whether last night's ran was that repo's own CI log. A report is one job's own account of one run, sent when it finishes:

```bash
curl -X POST "$PLATFORM_URL/v1/products/grounded/reports" \
  -H "authorization: Bearer $REPORT_TOKEN" -H 'content-type: application/json' \
  -d '{"kind":"eval","ranAt":"2026-12-18T08:17:00Z","ok":true,"commit":"af3b1e0",
       "url":"https://github.com/mitthoma/grounded/actions/runs/1",
       "figures":{"recallAt1":0.973,"declined":1}}'
```

`figures` is up to 40 named numbers. The platform does not interpret them. It keeps them in order, so a score that slides over a month can be seen.

Each product has its own token, and a token writes for that product only. They are one setting on the server, `REPORT_TOKENS`, written `grounded=<token>,nightshift=<token>`. A product with no token there cannot be written to. A token under 24 characters switches report writes off and says so in the log. Products themselves are added by a migration, not by a sender.

### Late products

`/v1/status` gives each product's last run: the newest report of any kind, and for the tracker, the newest scan. A product is late when more hours have passed since then than it is allowed. The allowance is in [`src/status.ts`](src/status.ts): 36 hours for the tracker, Grounded and the access audit, which each run once a day, so one missed run and some slack. A product with an allowance that has never sent anything is late. A product with none is never late: nightshift runs when there is work, and the rest send nothing yet. Give one an allowance when it starts reporting on a schedule.

Whether a run went well is not the question here. A job that fails every night but reports it is on time. The reports routes say how it went.

[`.github/workflows/stale.yml`](.github/workflows/stale.yml) reads the status every six hours. For each late product it opens one issue, titled `<product> is late`, and does not open another while that one is open. When the product catches up it comments and closes it. It needs the repository variable `PLATFORM_URL` set to the deployed address. Without it, the job is skipped.

### How long an answer is kept

The data changes when a scan or a report is saved, a few times a day, so the read addresses may be remembered. A browser keeps an answer for one minute. The CDN in front of the function keeps it for five, and for five more may hand out the old one while it fetches a new one. Worst case, a newly saved scan goes unseen for about ten minutes, and so does a product turning late. In return, a read the CDN can answer runs no function and no query.

Every read answer carries an `ETag`. Send it back as `If-None-Match` and an unchanged answer comes back as an empty `304`.

Errors, `/health` and the write address are never kept by anyone.

This is the Vercel setup. The AWS setup below has no CDN in front of the function, so there the five-minute line does nothing until one is added.

## Run it

Needs Node 22.18 or newer and a Postgres.

```bash
npm ci
export DATABASE_URL=postgres://user:password@localhost:5432/platform
npm run migrate
git clone https://github.com/mitthoma/pq-tracker ../pq-tracker
npm run import:tracker -- ../pq-tracker     # loads every scan, then checks it against the tracker's own files
npm start                                   # http://localhost:8787
```

## Development

Node 22 (see `.nvmrc`) and a Postgres you can create schemas in. Nothing is compiled: Node runs the `.ts` files as they are.

```bash
npm ci
export DATABASE_URL=postgres://user:password@localhost:5432/platform_test

npm start                 # the API on http://localhost:8787 (run npm run migrate first)
npm test                  # vitest: unit tests, plus the database tests, each in its own schema
npm run test:unit         # only the unit tests in test/unit/, which need no database
npm run test:watch        # vitest in watch mode
npm run test:coverage     # with a coverage report in coverage/
npm run test:e2e          # Playwright: starts the server twice and calls every route
npm run typecheck         # tsc, no output
npm run build             # the Vercel build: bundles the function into .vercel/output
```

`test:e2e` wipes and recreates a schema called `e2e` in the database `DATABASE_URL` names, and starts servers on ports 8797 and 8798 (`E2E_PORT` moves them). Point it at a scratch database, not one with data you want.

The AWS template has its own tests, run with the root vitest: `npm ci` at the root, then `cd infra && npm ci && npm test`.

CI runs Typecheck, Unit tests, E2E, Build, the tracker import and the AWS template on every pull request. Those are the required checks in [`.github/rulesets/main.json`](.github/rulesets/main.json).

## Deploy it for nothing: Vercel and Neon

The cheap way to run this. The API runs as one Vercel function and the database is Neon's free Postgres. `vercel.json` and `scripts/build-vercel.mjs` are all Vercel needs.

1. **Import this repo into Vercel** as a new project. Leave every build setting alone.
2. **Add the database.** In the project's Storage tab, add Neon and pick the free plan. It sets `DATABASE_URL` and `DATABASE_URL_UNPOOLED` on the project by itself.
3. **Add the token for saving scans.** Run `openssl rand -hex 24` in a terminal, and put the result in the project's environment variables as `INGEST_TOKEN`. Keep a copy for step 6.
4. **Redeploy.** The build applies the migrations before it publishes anything. If a migration fails, the build fails and the old version stays up. Only the production build does this. Preview builds, which Vercel runs for every branch and pull request, are given the same database address, so they skip migrations: otherwise a pull request could change the production database before it was merged.
5. **Check it.** Open `https://<your project>.vercel.app/health`. It should say `{"ok":true}`. If it says no database is connected, step 2 has not reached this deployment: check the project's environment variables for `DATABASE_URL`, then redeploy.
6. **Load the history**, from this repo on your own machine:
   `PLATFORM_URL=https://<your project>.vercel.app INGEST_TOKEN=<the token> node src/send-history.ts ../pq-tracker`

What this gives up compared with the AWS setup below: the database has a public address, protected by a password and TLS, where the AWS one sits in a network with no route in. And it sleeps after five idle minutes, so the first request after a quiet spell is slow.

Deployed to Vercel on December 13, 2026. Not verified yet: the Neon database behind it. The build was also run locally and the function it produces was served and tested against a local Postgres.

## On AWS

[`infra/`](infra) defines it in CDK. Nothing there has been deployed.

- A private network with no route to the internet, in or out.
- One small Postgres instance inside it: encrypted, backed up for seven days, protected against deletion.
- Two functions inside it: the API, and one that applies migrations.
- A public address for the API function only.
- The database password is generated by AWS and read by the functions when they start. It is not in their settings, this repo, or a log.

### What it costs

This runs whether or not anyone uses it. Roughly, in us-east-1:

| Item | About | Source |
|---|---|---|
| Postgres, `db.t4g.micro` | $12 a month | [Bytebase's listing of AWS prices](https://www.bytebase.com/dbcost/rds/instance/db.t4g.micro/) |
| 20 GB of storage and backups | a few dollars | [RDS pricing](https://aws.amazon.com/rds/postgresql/pricing/) |
| Private line to Secrets Manager, one zone | $7 a month, at the $0.01 an hour AWS uses in its own example | [PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/) |
| Two secrets | under $1 | [Secrets Manager pricing](https://aws.amazon.com/secrets-manager/pricing/) |
| The functions | nothing while idle | [Lambda pricing](https://aws.amazon.com/lambda/pricing/) |

Call it $20 to $25 a month. These are my reading of the pricing pages on December 13, 2026, not a quote. Put the stack through the [AWS calculator](https://calculator.aws/) before deploying.

### Deploy it

You need an AWS account, the AWS CLI signed in, and Node 22.18 or newer.

```bash
npm ci
cd infra
npm ci
npx cdk bootstrap          # once per account and region
npx cdk deploy
```

The deploy prints three values: `ApiUrl`, `MigrateFunction` and `IngestTokenSecret`.

1. **Create the tables.** `aws lambda invoke --function-name <MigrateFunction> /dev/stdout`
2. **Check it.** Open `<ApiUrl>health`. It should say `{"ok":true}`.
3. **Load the history.** The database has no public address, on purpose, so the history goes in through the API. Copy the token's value from Secrets Manager (`platform/ingest-token`), then from the repo root: `PLATFORM_URL=<ApiUrl> INGEST_TOKEN=<token> node src/send-history.ts ../pq-tracker`. Do not paste the token anywhere else.
4. **Let the scan job save to it.** Put the same token into pq-tracker as a GitHub secret, and add one step to the scan job that posts `data/latest.json` to `<ApiUrl>v1/checks/pq-key-exchange/runs`. That is a change to pq-tracker and is not made here.

To take it down: turn off deletion protection on the database in the console, then `npx cdk destroy`. A final snapshot is kept.

## Not verified

- Nothing has been deployed. The template is tested for what it contains, and the function bundle was run on a laptop against a local Postgres. Neither is the same as running on AWS.
- Whether Node in Lambda trusts the database's certificate with the setting used here. It is the documented one. The health check in step 2 is the test.
- Prices.

## Not built yet

- Nothing writes findings. The table is there for the access audit's results.
- nightshift and Data Centers Near Me send no reports yet. The address is here; each repo's job has to call it.
- A page that shows the reports. Today they are JSON.
- Reports on the AWS setup. The Lambda reads them and has no token setting, so it refuses every write.
- The history's breakdown of why sites said no is not reproduced. The raw refusal for every result is stored.

Mitchell Thomas
