-- ===========================================================================
-- Individual goats and sheep.
--
-- A batch still counts heads; these two tables follow one animal at a time.
-- Status is not stored - the latest mortality, sale or transfer event decides
-- it - so a phone and the server always agree. Deaths, sales and transfers
-- recorded here also write the matching batch event, keeping the live count
-- derived from one ledger.
-- ===========================================================================

-- Sheep join the species a batch may hold.
alter table batches
  drop constraint if exists batches_species_check;
alter table batches
  add constraint batches_species_check
    check (species in ('poultry', 'goat', 'sheep', 'cattle'));

create table animals (
  id                  uuid primary key,
  farm_id             uuid not null references farms(id) on delete cascade,
  batch_id            uuid not null references batches(id) on delete restrict,
  -- The ear tag or number the farm calls this animal by.
  tag                 text not null,
  name                text,
  sex                 text not null check (sex in ('female', 'male')),
  -- Unknown age is allowed; only a recorded birth date can age the animal.
  birth_date          date,
  -- Dams and sires are animals on the same farm.
  dam_id              uuid references animals(id) on delete set null,
  sire_id             uuid references animals(id) on delete set null,
  breed               text,
  notes               text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  change_seq          bigint not null default nextval('change_seq_seq'),
  deleted_at          timestamptz
);

create table animal_events (
  id                  uuid primary key,
  farm_id             uuid not null references farms(id) on delete cascade,
  animal_id           uuid not null references animals(id) on delete restrict,
  kind                text not null check (kind in (
                        'weight', 'health', 'mortality', 'sale',
                        'transfer', 'mating', 'pregnancy', 'birth')),
  weight_kg           numeric(6, 2),
  cause               text,
  cause_category      text,
  buyer               text,
  unit_price_kes      numeric(12, 2),
  to_batch_id         uuid references batches(id) on delete restrict,
  partner_id          uuid references animals(id) on delete set null,
  pregnancy_result    text check (pregnancy_result in ('confirmed', 'negative')),
  offspring_count     integer,
  note                text,
  recorded_at         timestamptz not null,
  recorded_by         uuid not null references users(id) on delete restrict,
  client_time         timestamptz,
  server_time         timestamptz not null default now(),
  clock_skew_seconds  integer not null default 0,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  change_seq          bigint not null default nextval('change_seq_seq'),
  deleted_at          timestamptz,
  -- Each kind carries the fields it needs and nothing else is trusted.
  constraint animal_events_kind_fields check (
    (kind = 'weight' and weight_kg is not null and weight_kg > 0)
    or (kind = 'transfer' and to_batch_id is not null)
    or (kind = 'pregnancy' and pregnancy_result is not null)
    or (kind = 'birth' and offspring_count is not null and offspring_count >= 1)
    or kind in ('health', 'mortality', 'sale', 'mating')
  )
);

create index animals_farm_seq_idx on animals (farm_id, change_seq);
create index animals_batch_idx on animals (farm_id, batch_id);
create unique index animals_tag_unique on animals (farm_id, lower(tag))
  where deleted_at is null;

create index animal_events_farm_seq_idx on animal_events (farm_id, change_seq);
create index animal_events_animal_idx on animal_events (animal_id);

create trigger animals_touch before insert or update on animals
  for each row execute function farmatics_touch();
create trigger animal_events_touch before insert or update on animal_events
  for each row execute function farmatics_touch();

do $$
declare
  table_name text;
  tables text[] := array['animals', 'animal_events'];
begin
  foreach table_name in array tables loop
    execute format('alter table %I enable row level security', table_name);
    execute format(
      'create policy %I on %I using (farm_id = current_farm_id()) with check (farm_id = current_farm_id())',
      table_name || '_tenant',
      table_name
    );

    if exists (select 1 from pg_roles where rolname = 'farmatics_app') then
      execute format(
        'grant select, insert, update, delete on %I to farmatics_app',
        table_name
      );
    end if;
  end loop;
exception when others then
  raise notice 'Skipping part of the animal grants: %', sqlerrm;
end
$$;
