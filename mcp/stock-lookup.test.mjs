import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fixture} from "./expense-sets.fixture.mjs";
const require = createRequire(import.meta.url);
const inventory = require("../forms/inventory.logic.js");
const {createVendor} = require("../forms/vendor.logic.js");
const NAMES = ["expense_find_stock_sku","expense_find_stock_vendor"];

test("the lookup tools read live codes and vendors and change nothing",{timeout:60000},async t=>{
  const f = await fixture(t,{signing:false,template:false,env:{EXPENSE_MCP_STOCK:"1"}});
  const category = inventory.listProductCategories(f.root)[0].name;
  const model = inventory.createProduct(f.root,{productCode:"SH-DEMO-9019",name:"เสื้อทดสอบ",category});
  inventory.createStockSku(f.root,{productId:model.id,sku:"SH-DEMO-9019-ขาว",color:"ขาว"});
  await createVendor(f.root,{name:"ร้านทดสอบ",accountNo:"987-6-54321-0"});

  const off = await f.connect({});
  assert.ok(!(await off.listTools()).tools.some(x=>NAMES.includes(x.name)));
  const on = await f.connect({SWEET_HOUSE_MCP_STOCK:"1",SWEET_HOUSE_MCP_WRITE:"0",SWEET_HOUSE_MCP_APPROVE:"0"});
  const offered = (await on.listTools()).tools.filter(x=>NAMES.includes(x.name));
  assert.equal(offered.length,2);
  assert.ok(offered.every(x=>x.annotations.readOnlyHint));
  const call = async(name,args)=>{const r=await on.callTool({name,arguments:args});return {bad:!!r.isError,text:r.content[0].text}};

  const found = JSON.parse((await call("expense_find_stock_sku",{items:[{model:"9019",colours:["ขาว","ดำ"]}]})).text);
  assert.equal(found.items[0].colours[0].sku,"SH-DEMO-9019-ขาว");
  assert.equal(found.items[0].colours[1].newSku,"SH-9019-ดำ");
  assert.equal(found.nextProductCode,"SH-9020");
  assert.ok(found.categories.includes(category));
  assert.deepEqual(found.shops,["Khamika","Momay","Mint"]);
  const shop = await call("expense_find_stock_vendor",{names:["ทดสอบ"]});
  assert.equal(JSON.parse(shop.text).decision,"confirm_in_table");
  assert.ok(!shop.text.includes("54321"));
  assert.equal((await call("expense_find_stock_sku",{items:[{colours:["ขาว"]}]})).bad,true);
  assert.equal((await call("expense_find_stock_vendor",{names:[]})).bad,true);
  assert.equal(inventory.listStockSkus(f.root).length,1);

  const docs = await f.post({action:"stock_find",items:[]},f.docsKey);
  assert.deepEqual([docs.status,docs.body.code],[403,"DOCS_TEAM_DENIED"]);
});

test("the server refuses the lookups until its own switch is on",{timeout:60000},async t=>{
  const f = await fixture(t,{signing:false,template:false});
  for (const body of [{action:"stock_find",items:[]},{action:"stock_vendors",names:["ร้าน"]}]) assert.equal((await f.post(body)).status,404);
});

test("register confirmed product, add colour and enroll companies with evidence",async t=>{
  const f=await fixture(t,{signing:false,template:false,env:{EXPENSE_MCP_STOCK:"1"}});
  const {ok,refused}=f.tools(await f.connect({SWEET_HOUSE_MCP_STOCK:"1"}));
  const entry={kind:"model",name:"Example",category:inventory.listProductCategories(f.root)[0].name,colours:[{color:"A",cost:"22"}]};
  const commit=async entry=>{
    const {token}=await ok("propose_stock",{entry});
    return ok("register_stock",{entry,token,confirmed:true});
  };
  await refused(/ยืนยัน/,"register_stock",{entry,token:"old",confirmed:true});
  const {productId}=await commit(entry);
  await refused(/ซ้ำ/,"propose_stock",{entry:{...entry,productId,colours:[{color:"สีA",cost:"1"}]}});
  await commit({...entry,productId,colours:[{color:"B",cost:"11"}]});
  assert.equal(inventory.listStockSkus(f.root).length,2);
  // The shop is optional, matched by name, and never guessed.
  await refused(/ไม่พบร้าน/,"propose_stock",{entry:{...entry,productId,colours:[{color:"C",cost:"1",shop:"Nobody"}]}});
  await commit({...entry,productId,colours:[{color:"C",cost:"1",shop:"mint"},{color:"D",cost:"1"}]});
  assert.deepEqual(inventory.listStockSkus(f.root).map(s=>[s.color,s.shopName]).sort(),[["A",""],["B",""],["C","Mint"],["D",""]]);
  const {shopId}=await commit({kind:"vendor",name:"First",shopName:"Group",accounts:[{holder:"Example",number:"00000123",bank:"Test",chatRef:"chat-1"}]});
  await commit({kind:"vendor",name:"Second",shopId});
  const result=await ok("find_stock_vendor",{names:["First","Second","Example"]});
  assert.equal(result.companies.length,2);
  assert.equal(result.companies[0].confirmedAccounts[0].last4,"0123");
});

test("one server snapshot supplies the full printable line to all five document types",async t=>{
  const f=await fixture(t,{signing:false,template:false,env:{EXPENSE_MCP_STOCK:"1"}});
  const {ok,refused}=f.tools(await f.connect({SWEET_HOUSE_MCP_STOCK:"1"}));
  const category=inventory.listProductCategories(f.root)[0].name;
  const p=inventory.createProduct(f.root,{productCode:"SH-9011",name:"Mock",category});
  const s=inventory.createStockSku(f.root,{productId:p.id,sku:"SH-9011-A",color:"A"});
  const item={stockSkuId:String(s.id),quantity:7,unitCost:"5.23"};
  const {lines,total}=await ok("stock_lines",{items:[item]});
  assert.equal(total,"36.61");
  const {payloadForStep}=require("../forms/line-workflow-review.logic.js");
  for(const documentKind of ["purchase_order","substitute_receipt","expense_request","payment_voucher","goods_receipt"]){
    const data=payloadForStep({lines},{documentKind});
    assert.equal((data.lines||data.expenseLines)[0].description,"SH-9011-A Mock (7 × 5.23)");
  }
  await refused(/SKU/,"stock_lines",{items:[{...item,stockSkuId:"9999"}]});
  await refused(/description/,"stock_lines",{items:[{...item,description:"override"}]});
});
