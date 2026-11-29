create table public.consignment_costs (
  variant_key text primary key,
  product_name text not null,
  parent_sku text not null default '',
  sku text not null default '',
  option_name text not null default '',
  unit_cost_satang integer not null check (unit_cost_satang between 0 and 999999999),
  updated_at timestamptz not null default now()
);

create table public.consignment_shopee_reports (
  spreadsheet_id text primary key,
  revision integer not null default 0,
  payload jsonb not null
);

alter table public.consignment_costs enable row level security;
alter table public.consignment_shopee_reports enable row level security;
revoke all on public.consignment_costs, public.consignment_shopee_reports from anon, authenticated;
grant select, insert, update on public.consignment_costs, public.consignment_shopee_reports to service_role;
