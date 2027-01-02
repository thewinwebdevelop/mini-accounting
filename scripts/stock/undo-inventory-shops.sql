-- Roll the application back first. The older release also works with this schema in place.
do $$begin
 if exists(select from inventory_stock_skus where shop_source_id is not null) or exists(select from inventory_shops where source_id>3)
 then raise exception 'PRESERVE_SHOP_DATA'; end if;
 if exists(select from pg_proc where proname='register_stock' and prosrc like '%shop_source_id%')
 then raise exception 'UNDO_REGISTRATION_FIRST'; end if;
end$$;
drop function public.set_inventory_stock_sku_shop(bigint[],bigint);
alter table inventory_stock_skus drop column shop_source_id;
drop table inventory_shops;
