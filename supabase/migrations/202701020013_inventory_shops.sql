-- The sales shop of each child SKU. This is not stock_shop_members, which groups the companies we buy from.
-- Additive only: the release before this one ignores both the table and the nullable column.
create table public.inventory_shops (
  source_key text primary key,
  source_id bigint not null unique,
  name text not null check (btrim(name) <> ''),
  sort_order integer not null default 0 check (sort_order >= 0),
  status text not null default 'active' check (status in ('active', 'inactive')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- "MINT", "mint" and "M int" are one shop.
create unique index inventory_shops_name_key on public.inventory_shops
  (lower(regexp_replace(replace(name, chr(160), ''), '[[:space:]]+', '', 'g')));

insert into public.inventory_shops (source_key, source_id, name, sort_order) values
  ('inventory_shop:1', 1, 'Khamika', 10),
  ('inventory_shop:2', 2, 'Momay', 20),
  ('inventory_shop:3', 3, 'Mint', 30);

alter table public.inventory_shops enable row level security;
revoke all on public.inventory_shops from public, anon, authenticated;
grant select, insert, update on public.inventory_shops to service_role;

-- Null means the owner has not chosen a shop yet.
alter table public.inventory_stock_skus
  add column shop_source_id bigint references public.inventory_shops (source_id);

-- Every chosen SKU changes or none does, and only its shop.
create function public.set_inventory_stock_sku_shop(p_stock_sku_ids bigint[], p_shop_id bigint)
returns integer language plpgsql set search_path = public as $$
declare changed integer;
begin
  if coalesce(cardinality(p_stock_sku_ids), 0) = 0 then raise exception 'INVALID_STOCK_SKU_SELECTION'; end if;
  if p_shop_id is not null then
    perform from inventory_shops where source_id = p_shop_id and status = 'active' for share;
    if not found then raise exception 'SHOP_NOT_FOUND'; end if;
  end if;
  update inventory_stock_skus set shop_source_id = p_shop_id, updated_at = now() where source_id = any(p_stock_sku_ids);
  get diagnostics changed = row_count;
  if changed <> (select count(distinct id) from unnest(p_stock_sku_ids) id) then raise exception 'STOCK_SKU_NOT_FOUND'; end if;
  return changed;
end $$;
revoke all on function public.set_inventory_stock_sku_shop(bigint[], bigint) from public, anon, authenticated;
grant execute on function public.set_inventory_stock_sku_shop(bigint[], bigint) to service_role;
