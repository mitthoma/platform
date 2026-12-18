-- The suite is several products, each with jobs that run on a schedule: a
-- scan, a scoring run, a data refresh, an agent run. Until now the only
-- record of whether last night's ran, and how it went, was each repo's own
-- CI log. A report is one job's own account of one run, sent here when it
-- finishes.

-- A product is added here, by a migration. A sender cannot create one.
create table products (
  id       text primary key check (id ~ '^[a-z][a-z0-9-]{1,39}$'),
  name     text not null,
  repo     text not null check (repo ~ '^https://github\.com/'),
  live_url text check (live_url ~ '^https://')
);

insert into products (id, name, repo, live_url) values
  ('pq-tracker',        'Post-Quantum Tracker',  'https://github.com/mitthoma/pq-tracker',        'https://pq.mitchell-codes.com'),
  ('nightshift',        'nightshift',            'https://github.com/mitthoma/nightshift',        null),
  ('datacentersnearme', 'Data Centers Near Me',  'https://github.com/mitthoma/datacentersnearme', 'https://datacentersnearme.mitchell-codes.com'),
  ('grounded',          'Grounded',              'https://github.com/mitthoma/grounded',          'https://grounded.mitchell-codes.com'),
  ('platform',          'platform',              'https://github.com/mitthoma/platform',          null);

-- One row per run of one kind of job. `figures` is a flat set of named
-- numbers the job chose to report: a score, a count, a duration. What they
-- mean is the product's business; this table only keeps them in order.
create table reports (
  id          bigint generated always as identity primary key,
  product_id  text not null references products (id),
  kind        text not null check (kind ~ '^[a-z][a-z0-9-]{1,39}$'),
  ran_at      timestamptz not null,
  ok          boolean not null,
  commit_sha  text check (commit_sha ~ '^[0-9a-f]{7,40}$'),
  url         text check (url ~ '^https://'),
  cost_usd    numeric(10, 4) check (cost_usd >= 0),
  figures     jsonb not null default '{}'::jsonb check (jsonb_typeof(figures) = 'object'),
  note        text check (char_length(note) <= 300),
  received_at timestamptz not null default now(),
  -- The same run sent twice is one row.
  unique (product_id, kind, ran_at)
);

create index reports_newest_idx on reports (product_id, kind, ran_at desc);
