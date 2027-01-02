-- A shop groups existing legal names. A vendor snapshot on a document is never rewritten.
create table public.stock_shop_members (
 vendor_id text primary key references public.vendors(source_id),
 shop_id text not null,
 shop_name text not null check(trim(shop_name)<>''),
 confirmed_by text not null,
 confirmed_at timestamptz not null default now()
);
create table public.stock_shop_accounts (
 bank text not null, account_no text not null check(account_no ~ '^[0-9]{6,24}$'),
 holder text not null check(trim(holder)<>''),
 vendor_id text not null references public.stock_shop_members(vendor_id),
 chat_evidence_ref text not null check(trim(chat_evidence_ref)<>''),
 confirmed_by text not null, confirmed_at timestamptz not null default now(),
 primary key(bank,account_no)
);
alter table public.stock_shop_members enable row level security;
alter table public.stock_shop_accounts enable row level security;
revoke all on public.stock_shop_members,public.stock_shop_accounts from public,anon,authenticated;
grant select,insert on public.stock_shop_members,public.stock_shop_accounts to service_role;
alter table public.vendors add column merged_into text references public.vendors(source_id),
  add constraint merged_vendor_inactive check (merged_into is null or (merged_into<>source_id and status='inactive'));
