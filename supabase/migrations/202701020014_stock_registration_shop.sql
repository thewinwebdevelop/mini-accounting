-- register_stock from 202701020012 with an optional shop for each colour. A plan without one works as before.
-- Requires 202701020012 and 202701020013.
create or replace function public.register_stock(p_plan jsonb, p_actor text) returns jsonb
language plpgsql set search_path=public as $$
declare pid bigint; sid bigint; next_model bigint; item jsonb; vid text; shop text;
begin
 if nullif(trim(p_actor),'') is null then raise exception 'NO_ACTOR'; end if;
 if p_plan->>'kind'='model' then
   lock table inventory_products,inventory_stock_skus in share row exclusive mode;
   pid:=(p_plan->>'productId')::bigint;
   if pid is null then
     select coalesce(max(substring(code from '(?i)^SH-([0-9]+)')::bigint),0)+1 into next_model
     from (select regexp_replace(product_code,'^SH-[^0-9 -]+-','SH-','i') code from inventory_products
       union all select regexp_replace(sku,'^SH-[^0-9 -]+-','SH-','i') from inventory_stock_skus) codes;
     if p_plan->>'code' is distinct from 'SH-'||next_model then raise exception 'STALE_CODE'; end if;
     pid:=nextval('inventory_source_id_seq');
     insert into inventory_products(source_key,source_id,product_code,name,category,status,created_at,updated_at)
     values('product:'||pid,pid,p_plan->>'code',p_plan->>'name',p_plan->>'category','active',now(),now());
   elsif not exists(select from inventory_products where source_id=pid and status='active' and product_code=p_plan->>'parent') then
     raise exception 'STALE_PARENT';
   end if;
   if p_plan->>'code' !~ '^SH-[1-9][0-9]*$' or p_plan->>'code'='SH-778' or coalesce(jsonb_array_length(p_plan->'colours'),0)<1
     then raise exception 'INVALID_PLAN'; end if;
   for item in select value from jsonb_array_elements(p_plan->'colours') loop
     if exists(select from inventory_stock_skus where product_source_id=pid and
       lower(regexp_replace(color,'^สี|[[:space:]-]','','g'))=item->>'key') then raise exception 'DUPLICATE_COLOUR'; end if;
     if item->>'shopId' is not null then
       perform from inventory_shops where source_id=(item->>'shopId')::bigint and status='active' for share;
       if not found then raise exception 'SHOP_NOT_FOUND'; end if;
     end if;
     sid:=nextval('inventory_source_id_seq');
     insert into inventory_stock_skus(source_key,source_id,product_source_id,sku,color,default_unit_cost,status,created_at,updated_at,shop_source_id)
     values('stock_sku:'||sid,sid,pid,(p_plan->>'code')||'-'||(item->>'color'),item->>'color',(item->>'cost')::numeric,'active',now(),now(),(item->>'shopId')::bigint);
   end loop;
   return jsonb_build_object('productId',pid::text);
 elsif p_plan->>'kind'='vendor' then
   lock table vendors,stock_shop_members,stock_shop_accounts in share row exclusive mode;
   vid:=p_plan->>'vendorId';
   if vid is null then
     if exists(select from vendors where lower(trim(name))=lower(p_plan->>'name') or
       (tax_id<>'' and regexp_replace(tax_id,'[^0-9]','','g')=p_plan->>'taxId')) then raise exception 'DUPLICATE_VENDOR'; end if;
     vid:='VENDOR-'||gen_random_uuid();
     insert into vendors(source_key,source_id,name,tax_id,address,status,created_at,updated_at)
       values('vendor:'||vid,vid,p_plan->>'name',p_plan->>'taxId',p_plan->>'address','active',now(),now());
   elsif not exists(select from vendors where source_id=vid and name=p_plan->>'name' and status='active') then raise exception 'STALE_VENDOR'; end if;
   shop:=coalesce(p_plan->>'shopId',vid);
   if shop<>vid and not exists(select from stock_shop_members where shop_id=shop and shop_name=p_plan->>'shopName') then raise exception 'UNKNOWN_SHOP'; end if;
   insert into stock_shop_members(vendor_id,shop_id,shop_name,confirmed_by) values(vid,shop,p_plan->>'shopName',p_actor) on conflict do nothing;
   if not exists(select from stock_shop_members where vendor_id=vid and shop_id=shop and shop_name=p_plan->>'shopName') then raise exception 'DIFFERENT_SHOP'; end if;
   for item in select value from jsonb_array_elements(p_plan->'accounts') loop
     insert into stock_shop_accounts(bank,account_no,holder,vendor_id,chat_evidence_ref,confirmed_by)
     values(item->>'bank',item->>'number',item->>'holder',vid,item->>'chatRef',p_actor);
   end loop;
   return jsonb_build_object('vendorId',vid,'shopId',shop);
 end if;
 raise exception 'INVALID_PLAN';
end $$;
revoke all on function public.register_stock(jsonb,text) from public,anon,authenticated;
grant execute on function public.register_stock(jsonb,text) to service_role;
