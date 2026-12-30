create table public.partner_loans (
  seq integer primary key,
  entry jsonb not null
);
alter table public.partner_loans enable row level security;
revoke all on public.partner_loans from anon, authenticated;
grant select, insert on public.partner_loans to service_role;
