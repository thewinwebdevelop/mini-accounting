-- Additive. No rename until a DBA runs the separately reviewed plan.
alter table public.inventory_products add column previous_code text;
alter table public.inventory_stock_skus add column previous_code text;

create function public.guard_stock_alias() returns trigger language plpgsql set search_path=public as $$
declare current_code text := upper(regexp_replace(replace(to_jsonb(new)->>tg_argv[0],chr(160),''),'[[:space:]]+','','g'));
begin
  if exists(select from inventory_products where upper(regexp_replace(replace(previous_code,chr(160),''),'[[:space:]]+','','g'))=current_code)
    or exists(select from inventory_stock_skus where upper(regexp_replace(replace(previous_code,chr(160),''),'[[:space:]]+','','g'))=current_code)
  then raise exception 'RESERVED_PREVIOUS_CODE'; end if;
  return new;
end $$;
create trigger reserve_old_product before insert or update of product_code on public.inventory_products
  for each row execute function public.guard_stock_alias('product_code');
create trigger reserve_old_sku before insert or update of sku on public.inventory_stock_skus
  for each row execute function public.guard_stock_alias('sku');
