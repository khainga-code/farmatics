-- ===========================================================================
-- Allocations without a named salesperson.
--
-- While the salesperson register is being built, the farm may keep birds for
-- itself and sell them directly. Those allocations have no salesperson; the
-- balance maths and batch counts are unchanged. When a salesperson is added,
-- the farm can return the remaining birds and allocate them to that person.
-- ===========================================================================

alter table sales_allocations
  alter column salesperson_id drop not null;

comment on column sales_allocations.salesperson_id is
  'The salesperson who may sell these birds. Null means the farm sells them directly.';
