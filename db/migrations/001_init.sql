-- The shape, in one paragraph:
--
-- An ORGANIZATION owns ASSETS (a website host, a code repository). A CHECK is
-- one question that can be asked of an asset. A RUN is one time a check was
-- carried out, from one place, at one moment. A RESULT is what one asset
-- answered in one run. A FINDING is a specific thing a run noticed about an
-- asset, with where it was seen. A DISPUTE is a hand-kept note that someone
-- else saw a different answer.
--
-- The rules that matter are held by the database, not by the code that writes
-- to it: a result can only carry an outcome its check defines, and can only
-- belong to a run of the same check.

create table sectors (
  id        text primary key,
  name      text not null,
  position  integer not null default 0
);

create table organizations (
  id         bigint generated always as identity primary key,
  name       text not null,
  sector_id  text references sectors (id),
  created_at timestamptz not null default now(),
  unique (name, sector_id)
);

-- Something an organization owns that a check can be pointed at.
create table assets (
  id              bigint generated always as identity primary key,
  organization_id bigint not null references organizations (id) on delete cascade,
  kind            text not null check (kind in ('host', 'repository')),
  identifier      text not null check (identifier = lower(identifier) and identifier <> ''),
  created_at      timestamptz not null default now(),
  unique (kind, identifier)
);

create table checks (
  id          text primary key check (id ~ '^[a-z][a-z0-9-]*$'),
  layer       text not null,
  asset_kind  text not null check (asset_kind in ('host', 'repository')),
  title       text not null,
  question    text not null
);

-- The answers a check can give. "settled" marks a real answer, as opposed to
-- "could not tell". Only settled answers count when deciding whether an asset
-- changed.
create table check_outcomes (
  check_id text not null references checks (id) on delete cascade,
  outcome  text not null,
  settled  boolean not null,
  meaning  text not null,
  primary key (check_id, outcome)
);

create table runs (
  id         bigint generated always as identity primary key,
  check_id   text not null references checks (id),
  started_at timestamptz not null,
  vantage    text not null,
  source     text not null check (source in ('scan', 'import', 'upload')),
  tool       jsonb not null default '{}',
  created_at timestamptz not null default now(),
  unique (check_id, started_at, vantage),
  unique (id, check_id)
);

create table results (
  run_id   bigint not null,
  check_id text not null,
  asset_id bigint not null references assets (id) on delete cascade,
  outcome  text not null,
  detail   jsonb not null default '{}',
  primary key (run_id, asset_id),
  foreign key (run_id, check_id) references runs (id, check_id) on delete cascade,
  foreign key (check_id, outcome) references check_outcomes (check_id, outcome)
);

create index results_asset_idx on results (asset_id, check_id, run_id);

create table findings (
  id       bigint generated always as identity primary key,
  run_id   bigint not null,
  check_id text not null,
  asset_id bigint not null references assets (id) on delete cascade,
  severity text not null check (severity in ('high', 'medium', 'low', 'info')),
  rule     text not null,
  summary  text not null,
  location text,
  detail   jsonb not null default '{}',
  foreign key (run_id, check_id) references runs (id, check_id) on delete cascade
);

create index findings_asset_idx on findings (asset_id, check_id, run_id);

create table disputes (
  asset_id  bigint not null references assets (id) on delete cascade,
  check_id  text not null,
  seen      text not null,
  seen_from text not null,
  seen_on   date not null,
  note      text not null,
  primary key (asset_id, check_id),
  foreign key (check_id, seen) references check_outcomes (check_id, outcome)
);

-- Every time an asset's settled answer differs from its previous settled
-- answer. An unsettled answer in between ("could not connect") is skipped, so
-- a site that drops out for a day and comes back the same has not changed.
create view outcome_changes as
with settled as (
  select r.check_id, r.asset_id, r.outcome, ru.started_at,
         lag(r.outcome) over (partition by r.check_id, r.asset_id order by ru.started_at) as previous
  from results r
  join runs ru on ru.id = r.run_id
  join check_outcomes co on co.check_id = r.check_id and co.outcome = r.outcome
  where co.settled
)
select check_id, asset_id, started_at as changed_at, previous as from_outcome, outcome as to_outcome
from settled
where previous is not null and previous <> outcome;

-- One row per run with how many assets gave each answer.
create view run_counts as
select ru.id as run_id, ru.check_id, ru.started_at, ru.vantage, r.outcome, count(*)::integer as assets
from runs ru
join results r on r.run_id = ru.id
group by ru.id, ru.check_id, ru.started_at, ru.vantage, r.outcome;

insert into checks (id, layer, asset_kind, title, question) values
  ('pq-key-exchange', 'public surface', 'host', 'Post-quantum key exchange', 'Will this host complete a TLS 1.3 handshake when the only key exchange on offer is a hybrid post-quantum group?'),
  ('agent-access', 'agent access', 'repository', 'Agent access audit', 'Can text written by an outsider reach a coding agent in this repository, and what does that agent hold?');

insert into check_outcomes (check_id, outcome, settled, meaning) values
  ('pq-key-exchange', 'pq', true, 'Completed a handshake that offered only a hybrid post-quantum group.'),
  ('pq-key-exchange', 'classical', true, 'Answered, and refused every hybrid group offered.'),
  ('pq-key-exchange', 'unreachable', false, 'Could not connect, so there is no answer.'),
  ('agent-access', 'high', true, 'At least one high finding.'),
  ('agent-access', 'findings', true, 'Findings, none of them high.'),
  ('agent-access', 'clean', true, 'None of the patterns were found.');
