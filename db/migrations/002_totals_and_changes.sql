-- The history and changes routes used to rebuild their answers from every
-- result ever stored, on every read. Now the work is done once, when a scan
-- is saved, and the routes read two small tables.
--
-- The view outcome_changes stays, and stays the definition of a change. The
-- changes table is a stored copy of it, and a test holds the two equal.

-- One row per run, sector and answer: how many assets gave that answer.
-- The sector is the one the asset's organization was in when the run was saved.
create table run_totals (
  run_id    bigint not null,
  check_id  text not null,
  sector_id text not null,
  outcome   text not null,
  assets    integer not null check (assets > 0),
  primary key (run_id, sector_id, outcome),
  foreign key (run_id, check_id) references runs (id, check_id) on delete cascade,
  foreign key (check_id, outcome) references check_outcomes (check_id, outcome)
);

-- The view, with the run that showed the change added on the end.
create or replace view outcome_changes as
with settled as (
  select r.check_id, r.asset_id, r.outcome, ru.started_at, r.run_id,
         lag(r.outcome) over (partition by r.check_id, r.asset_id order by ru.started_at) as previous
  from results r
  join runs ru on ru.id = r.run_id
  join check_outcomes co on co.check_id = r.check_id and co.outcome = r.outcome
  where co.settled
)
select check_id, asset_id, started_at as changed_at, previous as from_outcome, outcome as to_outcome, run_id
from settled
where previous is not null and previous <> outcome;

-- One row each time an asset's settled answer differs from its previous settled answer.
create table changes (
  check_id     text not null,
  asset_id     bigint not null references assets (id) on delete cascade,
  run_id       bigint not null,
  changed_at   timestamptz not null,
  from_outcome text not null,
  to_outcome   text not null,
  primary key (check_id, asset_id, run_id),
  foreign key (run_id, check_id) references runs (id, check_id) on delete cascade
);

create index changes_when_idx on changes (check_id, changed_at);

-- Writes the totals for one run from its results, replacing any that were there.
create function write_run_totals(the_run bigint) returns void language sql as $$
  delete from run_totals where run_id = the_run;
  insert into run_totals (run_id, check_id, sector_id, outcome, assets)
  select r.run_id, r.check_id, coalesce(o.sector_id, ''), r.outcome, count(*)::integer
  from results r
  join assets a on a.id = r.asset_id
  join organizations o on o.id = a.organization_id
  where r.run_id = the_run
  group by r.run_id, r.check_id, coalesce(o.sector_id, ''), r.outcome;
$$;

-- Rebuilds every stored change for one check from the view. Used when a scan
-- arrives out of order, where adding to the end would be wrong, and to fill
-- the table the first time.
create function rebuild_changes(for_check text) returns void language sql as $$
  delete from changes where check_id = for_check;
  insert into changes (check_id, asset_id, run_id, changed_at, from_outcome, to_outcome)
  select check_id, asset_id, run_id, changed_at, from_outcome, to_outcome from outcome_changes where check_id = for_check;
$$;

-- Fill both from what is already stored.
select write_run_totals(id) from runs;
select rebuild_changes(id) from checks;
