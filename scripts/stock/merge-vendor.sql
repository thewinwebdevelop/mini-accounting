-- Session-only, before registering either company. Keep the inactive row as a historical foreign key.
create or replace function pg_temp.merge_vendor(keep_id text, duplicate_id text, undo boolean default false, approved jsonb default null)
returns jsonb language plpgsql set search_path=public as $$
declare a vendors; b vendors; plan jsonb;
begin
 if approved is not null then lock table vendors, stock_shop_members in share row exclusive mode; end if;
 select * into strict a from vendors where source_id=keep_id;
 select * into strict b from vendors where source_id=duplicate_id;
 if a.source_id=b.source_id or a.status<>'active' or
   (case when undo then b.merged_into is distinct from keep_id else b.status<>'active' end)
   or regexp_replace(a.tax_id,'[^0-9]','','g') !~ '^[0-9]{13}$'
   or regexp_replace(a.tax_id,'[^0-9]','','g')<>regexp_replace(b.tax_id,'[^0-9]','','g')
   or lower(trim(a.name))<>lower(trim(b.name))
   or exists(select from stock_shop_members where vendor_id=duplicate_id)
   or exists(select from vendors where merged_into=duplicate_id)
 then raise exception 'VENDOR_REVIEW_REQUIRED'; end if;
 plan:=jsonb_build_object('keep',to_jsonb(a)-'source_payload','duplicate',to_jsonb(b)-'source_payload','undo',undo);
 if approved is not null then
   if approved<>plan then raise exception 'STALE_PLAN'; end if;
   update vendors set status=case when undo then 'active' else 'inactive' end,
      merged_into=case when undo then null else keep_id end,updated_at=now() where source_id=duplicate_id;
 end if;
 return plan;
end $$;
