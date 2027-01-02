do $$begin
 if exists(select from vendors where merged_into is not null) or exists(select from stock_shop_members)
 then raise exception 'PRESERVE_SHOP_DATA'; end if;
end$$;
drop table stock_shop_accounts,stock_shop_members;
alter table vendors drop column merged_into;
