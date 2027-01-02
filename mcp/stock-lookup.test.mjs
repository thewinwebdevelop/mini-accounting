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
