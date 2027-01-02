do $$begin
 if exists(select from inventory_products where previous_code is not null) or exists(select from inventory_stock_skus where previous_code is not null)
 then raise exception 'UNDO_RENAME_FIRST'; end if;
end$$;
drop trigger reserve_old_product on inventory_products;
drop trigger reserve_old_sku on inventory_stock_skus;
drop function guard_stock_alias();
alter table inventory_products drop column previous_code;
alter table inventory_stock_skus drop column previous_code;
