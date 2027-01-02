-- Install only in the DBA session. Preview returns exactly what must be supplied to apply.
create or replace function pg_temp.stock_codes(undo boolean default false, approved jsonb default null)
returns jsonb language plpgsql set search_path=public as $$
declare plan jsonb;
begin
  if approved is not null then
    lock table documents, inventory_products, inventory_stock_skus, commerce_records,
      shopee_custom_label_mappings in share row exclusive mode;
    if exists(select from documents where document_kind='workflow_transaction'
      and status not in ('completed','cancelled','voided')
      and (payload::text like '%stock_purchase%' or payload::text like '%goods_receipt%' or payload::text like '%stock_no_tax%'))
      then raise exception 'OPEN_PURCHASE'; end if;
  end if;
  create temp table code_changes on commit drop as
    with codes as (
      select 'product' kind,source_id id, product_code src,previous_code old from inventory_products
      union all select 'sku',source_id,sku,previous_code from inventory_stock_skus
    ) select kind,id,src,case when undo then old else regexp_replace(src,'^SH-[^0-9 -]+-','SH-','i') end dst
    from codes where (case when undo then old is not null else old is null and src ~* '^SH-[^0-9 -]+-[0-9]+' end)
    and coalesce(old,src) !~* '^SH-[^0-9 -]+-0*778([ -]|$)' and src !~* '^SH-0*778([ -]|$)';
  if exists(select from code_changes group by upper(regexp_replace(replace(dst,chr(160),''),'[[:space:]]+','','g')) having count(*)>1)
    or exists(select from code_changes c join (select product_code code from inventory_products union all select sku from inventory_stock_skus) x
        on upper(regexp_replace(replace(c.dst,chr(160),''),'[[:space:]]+','','g'))=upper(regexp_replace(replace(x.code,chr(160),''),'[[:space:]]+','','g'))) then raise exception 'CODE_COLLISION'; end if;
  create temp table new_orders on commit drop as
    select identity_key,revision,jsonb_agg(case when c.id is null then line else
      jsonb_set(line,'{mappedStockSku}',to_jsonb(c.dst)) end order by n) as lines
    from commerce_records cross join lateral jsonb_array_elements(payload->'lines') with ordinality as l(line,n)
    left join code_changes c on c.kind='sku' and c.src=line->>'mappedStockSku' and c.id::text=line->>'mappedStockSkuId'
    where record_type='platform_order' and payload ? 'shopId'
      and upper(coalesce(payload->>'shippingStatus','')) not in ('SHIPPED','DELIVERED','CANCELLED','COMPLETED')
      and upper(coalesce(payload->>'orderStatus','')) not in ('SHIPPED','COMPLETED','CANCELLED','CANCELED','TO_CONFIRM_RECEIVE','RETURNED')
    group by identity_key,revision having count(c.id)>0;
  create temp table new_labels on commit drop as
    select m.id,jsonb_agg(case when c.id is null then item else jsonb_set(item,'{sku}',to_jsonb(c.dst)) end order by n) bundle
    from shopee_custom_label_mappings m cross join lateral jsonb_array_elements(m.bundle) with ordinality as l(item,n)
    left join code_changes c on c.kind='sku' and c.src=item->>'sku'
    group by m.id having count(c.id)>0;
  select jsonb_build_object('codes',(select jsonb_agg(to_jsonb(c) order by kind,id) from code_changes c),
    'orders',(select count(*) from new_orders),'labels',(select count(*) from new_labels),
    'snapshot',md5(coalesce((select jsonb_agg(to_jsonb(o) order by identity_key)::text from new_orders o),'')||
      coalesce((select jsonb_agg(to_jsonb(l) order by id)::text from new_labels l),''))) into plan;
  if approved is not null then
    if approved<>plan or plan->>'codes' is null then raise exception 'STALE_PLAN'; end if;
    -- Clear the reservations first on rollback. The same transaction holds every write lock.
    if undo then
      update inventory_products p set previous_code=null from code_changes c where kind='product' and p.source_id=c.id;
      update inventory_stock_skus s set previous_code=null from code_changes c where kind='sku' and s.source_id=c.id;
    end if;
    update inventory_products p set product_code=dst,previous_code=case when not undo then src end,updated_at=now()
      from code_changes c where kind='product' and p.source_id=c.id;
    update inventory_stock_skus s set sku=dst,previous_code=case when not undo then src end,updated_at=now()
      from code_changes c where kind='sku' and s.source_id=c.id;
    update commerce_records r set payload=jsonb_set(payload,'{lines}',o.lines),revision=r.revision+1,updated_at=now()
      from new_orders o where record_type='platform_order' and o.identity_key=r.identity_key;
    update shopee_custom_label_mappings m set bundle=l.bundle,updated_at=now() from new_labels l where l.id=m.id;
  end if;
  drop table pg_temp.code_changes,pg_temp.new_orders,pg_temp.new_labels;
  return plan;
end $$;
