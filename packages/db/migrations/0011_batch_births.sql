-- ===========================================================================
-- Births on the farm add to a batch.
--
-- Head counts are derived from events, so a kid or lamb born on the farm needs
-- an event of its own. Recording a birth against a dam writes this batch event
-- as well, the same way a death or sale does, keeping one ledger for the count.
-- ===========================================================================

create table batch_births (
  id                  uuid primary key,
  farm_id             uuid not null references farms(id) on delete cascade,
  batch_id            uuid not null references batches(id) on delete restrict,
  count               integer not null check (count > 0),
  note                text,
  recorded_at         timestamptz not null,
  recorded_by         uuid not null references users(id) on delete restrict,
  client_time         timestamptz,
  server_time         timestamptz not null default now(),
  clock_skew_seconds  integer not null default 0,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  change_seq          bigint not null default nextval('change_seq_seq'),
  deleted_at          timestamptz
);

create index batch_births_farm_seq_idx on batch_births (farm_id, change_seq);
create index batch_births_batch_idx on batch_births (batch_id);

create trigger batch_births_touch before insert or update on batch_births
  for each row execute function farmatics_touch();

do $$
begin
  alter table batch_births enable row level security;
  create policy batch_births_tenant on batch_births
    using (farm_id = current_farm_id())
    with check (farm_id = current_farm_id());

  if exists (select 1 from pg_roles where rolname = 'farmatics_app') then
    grant select, insert, update, delete on batch_births to farmatics_app;
  end if;
exception when others then
  raise notice 'Skipping part of the birth grants: %', sqlerrm;
end
$$;
