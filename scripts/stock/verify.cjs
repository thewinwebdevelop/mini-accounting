// NODE_PATH pointing to @electric-sql/pglite 0.6.4. No sockets, no external database.
const { PGlite } = require('@electric-sql/pglite');
const assert = require('node:assert/strict');
const file = path=>require('node:fs').readFileSync(path,'utf8');
const db=new PGlite();
const sql=async statement=>db.exec(statement);
const one=async (q,args=[])=>Object.values((await db.query(q,args)).rows[0])[0];
const migration=filename=>sql(file('supabase/migrations/'+filename+'.sql'));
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
 const account={bank:'test',number:'00000001',holder:'test',chatRef:'mock'};
 const shop=await register({kind:'vendor',name:'New',address:'',taxId:'',shopName:'test',accounts:[account]});
 assert.ok(shop.vendorId);
 await sql('rollback');
 await sql(file('scripts/stock/undo-registration.sql'));
 await sql(file('scripts/stock/undo-shops.sql'));
 await sql(file('scripts/stock/undo-alias.sql'));
 console.log('Alias preview, stale input, apply, reservations, mappings and rollback passed');
})().catch(e=>{console.error(e.message,e.where);process.exitCode=1}).finally(()=>db.close());
