create table public.consignment_periods (
  seq integer primary key,
  entry jsonb not null
);
alter table public.consignment_periods enable row level security;
revoke all on public.consignment_periods from anon, authenticated;
grant select, insert on public.consignment_periods to service_role;
