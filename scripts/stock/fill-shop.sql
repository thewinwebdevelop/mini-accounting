-- One-off: gives the SKUs that existed before shops did their first shop. Install only in the DBA session.
-- A code with KHAM, MINT or MOMAY names its shop, before or after rename.sql. The rest get Khamika, as the owner asked.
-- cutoff is the time of that request: a SKU made later without a shop waits for the owner's choice.
-- Preview returns exactly what must be supplied to apply. Keep that JSON, it is also the input of unfill_shops.
create or replace function pg_temp.fill_shops(cutoff timestamptz, approved jsonb default null)
returns jsonb language plpgsql set search_path=public as $$
declare plan jsonb; before text;
begin
  if cutoff is null then raise exception 'CUTOFF_REQUIRED'; end if;
  if approved is not null then
    lock table inventory_shops, inventory_stock_skus in share row exclusive mode;
    select md5(string_agg((to_jsonb(s)-'shop_source_id')::text,'' order by source_id)) into before from inventory_stock_skus s;
  end if;
  with codes as (
    -- previous_code exists only after 202701020010.
    select s.source_id, s.sku, coalesce(to_jsonb(s)->>'previous_code',s.sku) code
    from inventory_stock_skus s where s.shop_source_id is null and coalesce(s.created_at,'-infinity')<cutoff
  ), chosen as (
    select source_id, sku, case when code ~* '^SH-MINT-' then 3 when code ~* '^SH-MOMAY-' then 2 else 1 end shop,
      case when code ~* '^SH-(KHAM|MINT|MOMAY)-' then 'code' else 'default' end reason from codes
  ), named as (select c.*, s.name from chosen c join inventory_shops s on s.source_id=c.shop)
  select jsonb_build_object(
    'rows',coalesce((select jsonb_agg(jsonb_build_object('id',source_id,'sku',sku,'shopId',shop,'shop',name,'reason',reason) order by source_id) from named),'[]'),
    'counts',coalesce((select jsonb_object_agg(name,n) from (select name,count(*) n from named group by name) x),'{}'),
    'reasons',coalesce((select jsonb_object_agg(k,n) from (select name||':'||reason k,count(*) n from named group by 1) x),'{}'),
    'total',(select count(*) from named),
    'keptShop',(select count(*) from inventory_stock_skus where shop_source_id is not null),
    'newWithoutShop',(select count(*) from inventory_stock_skus where shop_source_id is null and created_at>=cutoff)) into plan;
  if approved is not null then
    if approved<>plan or plan->>'total'='0' then raise exception 'STALE_PLAN'; end if;
    update inventory_stock_skus s set shop_source_id=(r->>'shopId')::bigint
      from jsonb_array_elements(plan->'rows') r where s.source_id=(r->>'id')::bigint;
    if before is distinct from (select md5(string_agg((to_jsonb(s)-'shop_source_id')::text,'' order by source_id)) from inventory_stock_skus s)
      then raise exception 'OTHER_COLUMN_CHANGED'; end if;
  end if;
  return plan;
end $$;

-- Clears only what fill_shops wrote. A SKU the owner has since moved to another shop keeps it.
create or replace function pg_temp.unfill_shops(applied jsonb) returns jsonb language plpgsql set search_path=public as $$
declare cleared integer;
begin
  if jsonb_typeof(applied->'rows') is distinct from 'array' then raise exception 'APPLIED_PLAN_REQUIRED'; end if;
  update inventory_stock_skus s set shop_source_id=null from jsonb_array_elements(applied->'rows') r
    where s.source_id=(r->>'id')::bigint and s.shop_source_id=(r->>'shopId')::bigint;
  get diagnostics cleared=row_count;
  return jsonb_build_object('cleared',cleared,'kept',jsonb_array_length(applied->'rows')-cleared);
end $$;
