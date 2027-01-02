// NODE_PATH pointing to @electric-sql/pglite 0.6.4. No sockets, no external database.
const { PGlite } = require('@electric-sql/pglite');
const assert = require('node:assert/strict');
const file = path=>require('node:fs').readFileSync(path,'utf8');
const db=new PGlite();
const sql=async statement=>db.exec(statement);
const one=async (q,args=[])=>Object.values((await db.query(q,args)).rows[0])[0];
const migration=filename=>sql(file('supabase/migrations/'+filename+'.sql'));
// The sales shop of each SKU: the same answer before and after the codes lose the shop.
const shops=async()=>{
 await sql('begin');
 await migration('202701020013_inventory_shops');
 await sql(file('scripts/stock/fill-shop.sql'));
 await sql('savepoint ready');
 // 741 shares its number with nothing. 778 keeps its code for ever, and still gets its shop.
 await sql(`insert into inventory_stock_skus(source_key,source_id,product_source_id,sku,status,default_unit_cost,created_at) values
  ('k',81,1,'SH-KHAM-741-A','active',1,'2026-01-01'),('k8',82,2,'SH-KHAM-778-A','active',1,null),('i',83,1,'SH-MINT-742-A','active',1,'2026-01-01'),
  ('o',84,1,'SH-MOMAY-743-A','active',1,'2026-01-01'),('n',85,1,'SH-744-A','active',1,'2026-01-01'),('p',86,1,'SH-KHAM-745-A','active',1,'2026-01-01'),
  ('new',87,1,'SH-746-A','active',1,'2027-02-01')`);
 await sql('delete from inventory_stock_skus where source_id<80; update inventory_stock_skus set shop_source_id=3 where source_id=86');
 const at='2027-01-02T18:06:00+07:00';
 const result=async()=>(await db.query('select source_id,shop_source_id from inventory_stock_skus order by source_id')).rows.map(r=>r.shop_source_id);
 await sql('savepoint seeded');
 for(const renamed of [false,true]){
   await sql('rollback to seeded');
   if(renamed){
     await one('select pg_temp.stock_codes(false,$1)',[await one('select pg_temp.stock_codes(false)')]);
     assert.equal(await one('select sku from inventory_stock_skus where source_id=83'),'SH-742-A');
   }
   const plan=await one('select pg_temp.fill_shops($1)',[at]);
   assert.deepEqual([plan.counts,plan.total,plan.keptShop,plan.newWithoutShop],[{Khamika:3,Mint:1,Momay:1},5,1,1]);
   assert.deepEqual(plan.reasons,{'Khamika:code':2,'Khamika:default':1,'Mint:code':1,'Momay:code':1});
   assert.deepEqual(await result(),[null,null,null,null,null,3,null]);
   await sql('savepoint stale;update inventory_stock_skus set shop_source_id=2 where source_id=85');
   await assert.rejects(one('select pg_temp.fill_shops($1,$2)',[at,plan]),/STALE_PLAN/);
   await sql('rollback to stale');
   const other="select md5(string_agg((to_jsonb(s)-'shop_source_id')::text,'' order by source_id)) from inventory_stock_skus s";
   const before=await one(other);
   await one('select pg_temp.fill_shops($1,$2)',[at,plan]);
   assert.deepEqual(await result(),[1,1,3,2,1,3,null]);
   assert.equal(await one(other),before);
   // Running it again finds nothing left to fill.
   const again=await one('select pg_temp.fill_shops($1)',[at]);
   assert.equal(again.total,0);
   await sql('update inventory_stock_skus set shop_source_id=2 where source_id=85');
   assert.deepEqual(await one('select pg_temp.unfill_shops($1)',[plan]),{cleared:4,kept:1});
   assert.deepEqual(await result(),[null,null,null,null,2,3,null]);
 }
 const fails=async(q,args,error)=>{await sql('savepoint f');await assert.rejects(one(q,args),error);await sql('rollback to f');};
 const setShop='select set_inventory_stock_sku_shop($1,$2)';
 assert.equal(await one(setShop,[[81,82,82],2]),2);
 assert.deepEqual((await result()).slice(0,2),[2,2]);
 await fails(setShop,[[81,999],1],/STOCK_SKU_NOT_FOUND/);
 await fails(setShop,[[81],99],/SHOP_NOT_FOUND/);
 await fails(setShop,[[],1],/INVALID_STOCK_SKU_SELECTION/);
 assert.deepEqual((await result()).slice(0,2),[2,2]);
 assert.equal(await one(setShop,[[81],null]),1);
 for(const same of ['MINT',' m i n t ','Mi\u00a0nt']) await fails("insert into inventory_shops(source_key,source_id,name) values ('x',9,$1) returning 1",[same],/inventory_shops_name_key/);
 const undo=file('scripts/stock/undo-inventory-shops.sql');
 await sql('savepoint u');
 await assert.rejects(sql(undo),/PRESERVE_SHOP_DATA/);
 await sql('rollback to u;update inventory_stock_skus set shop_source_id=null');
 await sql(undo);
 await sql('rollback');
};
(async()=>{
 await sql('create role anon;create role authenticated;create role service_role;create table documents(document_kind text,status text,payload jsonb);');
 await migration('202609250002_core_data');
 await migration('202610180001_shopee_custom_label_mappings');
 await sql(file('supabase/migrations/202611100002_commerce_records.sql').split('create index')[0]);
 await migration('202611100001_inventory_cloud');
 await migration('202701020010_stock_alias');
 await sql(file('scripts/stock/rename.sql'));
 await sql(`insert into inventory_products(source_key,source_id,product_code,name,category,status) values ('p',1,'SH-DEMO-12','Sample','เสื้อ','active'),('q',2,'SH-DEMO-778','Hold','เสื้อ','active');
 insert into inventory_stock_skus(source_key,source_id,product_source_id,sku,status,default_unit_cost) values ('s',3,1,'SH-DEMO-12-A B','active',18),('t',4,2,'SH-DEMO-778-A','active',19);
 insert into commerce_records(record_type,identity_key,payload) values ('platform_order','open','{"shopId":"x","lines":[{"mappedStockSku":"SH-DEMO-12-A B","mappedStockSkuId":3}]}'),('platform_order','sent','{"shopId":"x","shippingStatus":"SHIPPED","lines":[{"mappedStockSku":"SH-DEMO-12-A B","mappedStockSkuId":3}]}');
 insert into shopee_custom_label_mappings(product_name_key,option_name_key,bundle) values ('a','b','[{"sku":"SH-DEMO-12-A B"}]');`);
 // Synthetic conflicts against an existing code and between two proposed targets.
 await sql(`insert into inventory_stock_skus(source_key,source_id,product_source_id,sku,status,default_unit_cost)
 values ('demo741',71,1,'SH-KHAM-741-ชมพูดอกไม้1','active',18)`);
 for(const duplicate of ['SH-741-ชมพูดอกไม้ 1','SH-MINT-741-ชมพูดอกไม้  1','SH-741-ชมพูดอกไม้\t1','SH-741-ชมพูดอกไม้\u00a01']){
   await db.query("insert into inventory_stock_skus(source_key,source_id,product_source_id,sku,status,default_unit_cost) values ('duplicate',72,1,$1,'active',18)",[duplicate]);
   await assert.rejects(one('select pg_temp.stock_codes(false)'),/CODE_COLLISION/);
   await sql('delete from inventory_stock_skus where source_id=72');
 }
 await sql('delete from inventory_stock_skus where source_id=71');
 for(const undo of [false,true]){
   const plan=await one('select pg_temp.stock_codes($1)',[undo]);
   assert.deepEqual([plan.codes.length,plan.orders,plan.labels],[2,1,1]);
   await assert.rejects(one("select pg_temp.stock_codes($1,'{}')",[undo]),/STALE_PLAN/);
   await one('select pg_temp.stock_codes($1,$2)',[undo,plan]);
   const sku=undo?'SH-DEMO-12-A B':'SH-12-A B';
   assert.equal(await one("select payload#>>'{lines,0,mappedStockSku}' from commerce_records where identity_key='open'"),sku);
   assert.equal(await one("select bundle#>>'{0,sku}' from shopee_custom_label_mappings"),sku);
   assert.equal(await one("select sku from inventory_stock_skus where source_id=4"),'SH-DEMO-778-A');
   if(!undo) await assert.rejects(sql("update inventory_stock_skus set sku='SH-DEMO-12-AB' where source_id=3"),/RESERVED/);
   if(!undo) await assert.rejects(sql("update inventory_stock_skus set sku='SH-DEMO-12-A B' where source_id=3"),/RESERVED/);
 }
 await shops();
 await migration('202701020011_stock_shops');
 await sql(file('scripts/stock/merge-vendor.sql'));
 await sql(`insert into vendors(source_key,source_id,name,tax_id,status) values ('a','a','Mock','0000000000001','active'),('b','b','Mock','0000000000001','active'),('c','c','Mock','','active')`);
 await assert.rejects(one("select pg_temp.merge_vendor('a','c')"),/REVIEW/);
 for(const undo of [false,true]){
   const plan=await one("select pg_temp.merge_vendor('a','b',$1)",[undo]);
   await one("select pg_temp.merge_vendor('a','b',$1,$2)",[undo,plan]);
   assert.equal(await one("select status from vendors where source_id='b'"),undo?'active':'inactive');
 }
 await migration('202701020012_stock_registration');
 const register=plan=>one("select register_stock($1,'mock')",[plan]);
 const model={kind:'model',code:'SH-779',name:'Sample',category:'เสื้อ',colours:[{color:'B',key:'b',cost:'20'}]};
 await assert.rejects(register({...model,colours:[...model.colours,...model.colours]}),/DUPLICATE/);
 assert.equal(await one("select count(*)::int from inventory_products"),2);
 await register(model);
 await assert.rejects(register(model),/STALE/);
 await sql('begin');
 await migration('202701020013_inventory_shops');
 await migration('202701020014_stock_registration_shop');
 const added=await register({...model,code:'SH-780',colours:[{color:'B',key:'b',cost:'20',shopId:'3'},{color:'C',key:'c',cost:'20'}]});
 assert.deepEqual((await db.query('select shop_source_id from inventory_stock_skus where product_source_id=$1 order by sku',[added.productId])).rows.map(r=>r.shop_source_id),[3,null]);
 await sql('savepoint s');
 await assert.rejects(register({...model,code:'SH-781',colours:[{color:'B',key:'b',cost:'20',shopId:'99'}]}),/SHOP_NOT_FOUND/);
 await sql('rollback to s;update inventory_stock_skus set shop_source_id=null');
 await assert.rejects(sql(file('scripts/stock/undo-inventory-shops.sql')),/UNDO_REGISTRATION_FIRST/);
 await sql('rollback');
 await sql('begin');
 const account={bank:'test',number:'00000001',holder:'test',chatRef:'mock'};
 const shop=await register({kind:'vendor',name:'New',address:'',taxId:'',shopName:'test',accounts:[account]});
 assert.ok(shop.vendorId);
 await sql('rollback');
 await sql(file('scripts/stock/undo-registration.sql'));
 await sql(file('scripts/stock/undo-shops.sql'));
 await sql(file('scripts/stock/undo-alias.sql'));
 console.log('Alias preview, stale input, apply, reservations, mappings, shop fill and rollback passed');
})().catch(e=>{console.error(e.message,e.where);process.exitCode=1}).finally(()=>db.close());
