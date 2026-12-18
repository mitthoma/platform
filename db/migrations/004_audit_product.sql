-- The access audit now checks every repository in the suite each morning
-- and reports the totals. A product has to be here before it can report.
insert into products (id, name, repo, live_url) values
  ('agent-access-audit', 'agent-access-audit', 'https://github.com/mitthoma/agent-access-audit', null);
