-- The bank account each user is repaid to. Append only: each row is one change,
-- so the newest version is the setting and the rest is its history.
-- Documents keep their own copy, so removing a user also removes their bank details here.
create table public.user_payment_accounts (
  user_id uuid not null references public.app_users(id) on delete cascade,
  version integer not null check (version > 0),
  bank_name text not null check (char_length(bank_name) between 1 and 100),
  account_no text not null check (account_no ~ '^[0-9]{10,15}$'),
  account_name text not null check (char_length(account_name) between 1 and 150),
  changed_at timestamptz not null,
  primary key (user_id, version)
);
alter table public.user_payment_accounts enable row level security;
revoke all on public.user_payment_accounts from public, anon, authenticated, service_role;
grant select, insert on public.user_payment_accounts to service_role;
