-- ===========================================================================
-- Salespeople named on an allocation, without a login.
--
-- A salesperson is recorded by name and phone number on the allocation itself.
-- They never sign in: the owner hands over the animals, and the stock keeper
-- keys in the sale once the animals are sold. Leaving both fields empty keeps
-- the birds as farm stock, which the farm sells directly.
-- ===========================================================================

alter table sales_allocations
  add column salesperson_name text,
  add column salesperson_phone text;

-- Name and phone travel together: both blank (farm stock) or both set.
alter table sales_allocations
  add constraint sales_allocations_contact_pair check (
    (salesperson_name is null) = (salesperson_phone is null)
  );

comment on column sales_allocations.salesperson_name is
  'Salesperson recorded by name on this allocation. Null means farm stock.';
comment on column sales_allocations.salesperson_phone is
  'Salesperson phone in E.164, recorded with the name. Null means farm stock.';
