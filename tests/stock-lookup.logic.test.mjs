import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
const {findStock,findStockVendors,parseCode} = createRequire(import.meta.url)("../forms/stock-lookup.logic.js");

// Made-up products with the same shapes of codes as the live ones.
const product = (id,productCode,name,more={}) => ({id,productCode,name,category:"เสื้อ",status:"active",...more});
const products = [
  product(1,"SH-611","เสื้อทดสอบหนึ่ง"),product(2,"SH-615","เสื้อแขนตุ๊กตาผูกเอว"),product(3,"SH-618","เสื้อทดสอบสาม"),
  product(4,"SH-778","เสื้อทดสอบสี่"),product(5,"SH-DEMO-778","เสื้อทดสอบสี่ แบบเดิม"),
  product(6,"SH-DEMO-601","เสื้อสองเลเยอร์"),product(7,"SH-MOCK-823","🧸 SweetHouse #823 🌻 กระโปรงฟูลายจุด")
];
let skuId = 100;
const sku = (productId,code,color,more={}) => ({id:skuId++,productId,sku:code,color,size:"",status:"active",...more});
const stockSkus = [
  sku(1,"SH-611-สีขาว","ขาว"),sku(2,"SH-615-ขาว","ขาว"),sku(2,"SH-615-สก๊อตแดง","สก๊อตแดง"),
  sku(3,"SH-618-ขาว","ขาว"),sku(3,"SH-618-ครีม","ครีม"),sku(3,"SH-618-เทา","เทา",{status:"inactive"}),
  sku(4,"SH-778-ขาว","ขาว"),sku(5,"SH-DEMO-778-ขาว","ขาว"),
  sku(6,"SH-601-ชมพูดอกไม้ 2","ชมพูดอกไม้ 2"),sku(7,"SH-MOCK-823-ดำ","ดำ")
];
const categories = [{name:"เสื้อ",status:"active"},{name:"เลิกใช้",status:"inactive"}];
const find = (items,more={}) => findStock({products,stockSkus,categories,items,...more});
const colour = (model,c,more) => find([{model,colours:[c]}],more).items[0].colours[0];

test("every shape of code gives its model number and colour",()=>{
  assert.deepEqual(parseCode("SH-618-ขาว"),{shop:"",number:618,colour:"ขาว"});
  assert.deepEqual(parseCode("sh-demo-601"),{shop:"DEMO",number:601,colour:""});
  assert.deepEqual(parseCode(" SH-DEMO-641 - ชมพูดอกไม้  2 "),{shop:"DEMO",number:641,colour:"ชมพูดอกไม้ 2"});
  assert.equal(parseCode("OLD824"),null);
});

test("the five cases of the owner's table",()=>{
  const white = colour("618","ขาว");
  assert.equal(white.decision,"use");
  assert.equal(white.sku,"SH-618-ขาว");

  const red = colour("615","แดง");
  assert.equal(red.decision,"ask");
  assert.deepEqual(red.options.map(o=>o.sku),["SH-615-สก๊อตแดง"]);
  assert.equal(red.newSku,"SH-615-แดง");

  const prefixed = colour("611","ขาว");
  assert.equal(prefixed.decision,"ask");
  assert.deepEqual(prefixed.options.map(o=>o.sku),["SH-611-สีขาว"]);

  const black = colour("618","ดำ");
  assert.equal(black.decision,"ask");
  assert.equal(black.reason,"no_colour");
  assert.equal(black.newSku,"SH-618-ดำ");

  for (const model of ["778","SH-778","SH-DEMO-778"]) {
    const item = find([{model,colours:["ขาว"]}]).items[0];
    assert.equal(item.decision,"ask");
    assert.equal(item.colours[0].decision,"ask");
    assert.deepEqual(item.colours[0].options.map(o=>o.sku).sort(),["SH-778-ขาว","SH-DEMO-778-ขาว"]);
    assert.equal(item.colours[0].newSku,undefined);
  }
});

test("778 stays a question even when only one of its codes is left",()=>{
  const only = {products:products.filter(p=>p.id !== 5),stockSkus:stockSkus.filter(s=>s.productId !== 5)};
  assert.equal(colour("778","ขาว",only).decision,"ask");
});

test("a code with a shop name is found by its number, and a whole code carries its colour",()=>{
  assert.equal(colour("823","ดำ").sku,"SH-MOCK-823-ดำ");
  assert.equal(colour("823","ขาว").newSku,"SH-823-ขาว");
  const whole = find([{model:"SH-601-ชมพูดอกไม้ 2"}]).items[0];
  assert.equal(whole.models[0].productCode,"SH-DEMO-601");
  assert.equal(whole.colours[0].decision,"use");
});

test("an inactive colour, another size and a code that contradicts its colour are questions",()=>{
  assert.equal(colour("618","เทา").reason,"inactive");
  const sizes = {stockSkus:[sku(3,"SH-618-ขาว","ขาว",{size:"M"}),sku(3,"SH-618-ขาว-L","ขาว",{size:"L"})]};
  assert.equal(colour("618","ขาว",sizes).decision,"ask");
  assert.equal(colour("618","ขาว",{stockSkus:[sku(3,"SH-618-ขาว","ครีม")]}).decision,"ask");
  const closed = {products:products.map(p=>p.id === 3 ? {...p,status:"inactive"} : p)};
  assert.equal(colour("618","ขาว",closed).reason,"inactive");
});

test("the next number is above every code, also products without colours, inactive ones and skipped numbers",()=>{
  assert.equal(find([]).nextProductCode,"SH-824");
  const more = find([],{products:[...products,product(8,"SH-DEMO-840","รุ่นที่ยังไม่มีสี",{status:"inactive"}),product(9,"OLD900","รหัสแบบอื่น")]});
  assert.equal(more.highestNumber,840);
  assert.equal(more.nextProductCode,"SH-841");
  assert.deepEqual(more.unreadCodes,["OLD900"]);
  assert.deepEqual(more.categories,["เสื้อ"]);
  assert.deepEqual(find([],{shops:[{name:"Mint"}]}).shops,["Mint"]);
});

test("a model number that does not exist is a question, never a new product",()=>{
  const item = find([{model:"700",colours:["ขาว"]}]).items[0];
  assert.equal(item.decision,"ask");
  assert.equal(item.reason,"no_model");
});

test("a product name finds close names, also inside a long shop title",()=>{
  const close = find([{name:"เสื้อแขนตุ๊กตาผูกเอว",colours:["ดำ"]},{name:"กระโปรงฟู"},{name:"หมวกไหมพรม"}]).items;
  assert.equal(close[0].similar[0].productCode,"SH-615");
  assert.equal(close[0].decision,"ask");
  assert.equal(close[1].similar[0].productCode,"SH-MOCK-823");
  assert.equal(close[2].reason,"no_similar_name");
});

test("unreadable input is refused",()=>{
  for (const items of [undefined,[{}],[{model:"เสื้อ"}],[{model:"618",colours:["สี"]}],[null],Array(51).fill({model:"618"})])
    assert.throws(()=>find(items),{statusCode:400});
  assert.throws(()=>find([],{limit:0}),{statusCode:400});
});

const vendors = [
  {id:"V1",name:"ห้างหุ้นส่วนจำกัด ทดสอบ เฮง",taxId:"0-1234-56789-01-2",bankName:"ธนาคารทดสอบ",accountNo:"987-6-54321-0",status:"active"},
  {id:"V2",name:"ทดสอบแฟชั่น",status:"active"},{id:"V3",name:"ร้านทดสอบแฟชั่น",status:"active"},
  {id:"V4",name:"ร้านปิดแล้ว",status:"inactive"}
];
const shop = more => findStockVendors({vendors,...more});

test("one vendor behind every name goes to the table, with the end of its account only",()=>{
  const found = shop({names:["หจก.ทดสอบ เฮง","ทดสอบ เฮง"],taxId:"0123456789012",accountNo:"9876543210"});
  assert.equal(found.decision,"confirm_in_table");
  assert.equal(found.vendor.vendorId,"V1");
  assert.equal(found.vendor.accountLast4,"3210");
  assert.ok(!JSON.stringify(found).includes("9876543210"));
  assert.ok(!JSON.stringify(found).includes("987-6-54321-0"));
});

test("a duplicate, two different vendors, a nickname and a closed vendor are for the owner",()=>{
  const twice = shop({names:["ทดสอบแฟชั่น"]});
  assert.equal(twice.decision,"ask");
  assert.deepEqual(twice.lookups[0].exact.map(v=>v.vendorId),["V2","V3"]);
  assert.equal(shop({names:["ทดสอบ เฮง","ทดสอบแฟชั่น"]}).decision,"ask");
  const nickname = shop({names:["mockshop"]});
  assert.deepEqual(nickname.allVendors.map(v=>v.vendorId),["V1","V2","V3"]);
  assert.equal(shop({names:["ปิดแล้ว"]}).decision,"ask");
  assert.deepEqual(shop({names:["ทดสอบ แฟชั่นน"]}).lookups[0].similar.slice(0,2).map(v=>v.vendorId),["V2","V3"]);
  assert.throws(()=>shop({names:[]}),{statusCode:400});
});

test("previous codes resolve the renamed row only",()=>{
  const data={products:[product(1,"SH-16","mock",{previousCode:"SH-TEST-16"})],stockSkus:[sku(1,"SH-16-A","A",{previousCode:"SH-TEST-16-A"})]};
  assert.equal(find([{model:"SH-TEST-16-A"}],data).items[0].colours[0].sku,"SH-16-A");
  assert.equal(find([{model:"SH-OTHER-16-A"}],data).items[0].decision,"ask");
});

test("a confirmed shop can have different billing and receiving companies",()=>{
  const {shops}=createRequire(import.meta.url)("../forms/stock-shops.logic.js");
  const grouped=shops(vendors.slice(0,2),["V1","V2"].map(vendor_id=>({vendor_id,shop_id:"test",shop_name:"Mock"})),
    [{vendor_id:"V2",bank:"test",account_no:"00000123",holder:"ผู้รับทดสอบ"}]);
  const result=shop({vendors:grouped,names:["ทดสอบ เฮง","Mock","ผู้รับทดสอบ"],accountNo:"00000123"});
  assert.equal(result.decision,"confirm_in_table");
  assert.equal(result.companies.length,2);
  assert.ok(!JSON.stringify(result).includes("00000123"));
  assert.equal(shop({vendors:grouped,names:["Mock"],accountNo:"00000124"}).decision,"ask");
});
