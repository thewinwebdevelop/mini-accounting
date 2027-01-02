"use strict";
const {createHash}=require("node:crypto");
const {catalogue,parseCode,codeOf,colourKey,ALWAYS_ASK}=require("./stock-lookup.logic.js");
const {shopKey}=require("./inventory-shops.logic.js");
const {assertPermission,ACTIONS}=require("./authorization.logic.js");
const fail=message=>{throw Object.assign(new Error(message),{statusCode:409})};
const field=value=>typeof value==="string" && value.trim() && value.length<=200 ? value.trim().normalize("NFC") : fail("ตรวจชื่อและข้อมูลในตาราง");
const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");

function modelPlan(data,products,stockSkus,categories,shops=[]){
  const stock=catalogue({products,stockSkus});
  const parent=data.productId && stock.models.find(p=>p.productId===data.productId && p.active);
  if(data.productId && !parent || !parent && stock.unreadCodes.length) fail("ตรวจรหัสรุ่นแม่ก่อน");
  const number=parent?parseCode(parent.productCode)?.number:stock.highest+1;
  if(!number || ALWAYS_ASK.has(number) || stock.models.filter(p=>p.numbers.has(number)).length>1) fail("พักรุ่นนี้ไว้ ถามเจ้าของก่อน");
  const code=codeOf(number);
  const category=parent?parent.category:field(data.category);
  if(!parent && !categories.some(c=>c.status==="active" && c.name===category)) fail("เลือกหมวดที่เปิดใช้งาน");
  if(!Array.isArray(data.colours)||!data.colours.length||data.colours.length>50) fail("ระบุสี");
  const used=new Set((parent?.skus||[]).flatMap(s=>[colourKey(s.color),colourKey(parseCode(s.sku)?.colour)]));
  const colours=data.colours.map(c=>{
    const color=field(c.color),key=colourKey(color);
    if(!key || used.has(key) || stock.codes.has((code+"-"+color).toLowerCase())) fail("สีซ้ำกับรหัสเดิม");
    if(!/^\d{1,10}(\.\d{1,2})?$/.test(c.cost)||Number(c.cost)<=0) fail("ตรวจต้นทุน");
    used.add(key);
    // Without a shop the SKU is saved as not chosen yet. It is never guessed from the code or the seller.
    const shop=c.shop===undefined?null:shops.find(s=>s.status==="active" && shopKey(s.name)===shopKey(field(c.shop)))||
      fail(`ไม่พบร้าน "${c.shop}" ใช้ชื่อร้านจาก shops หรือให้เจ้าของเพิ่มร้านบนหน้าตั้งค่าก่อน`);
    return {color,cost:Number(c.cost).toFixed(2),key,sku:code+"-"+color,...(shop&&{shop:shop.name,shopId:String(shop.id)})};
  });
  return {kind:"model",...(parent&&{productId:parent.productId,parent:parent.productCode}),code,name:parent?.name||field(data.name),category,colours};
}
function vendorPlan(data,vendors){
  const active=vendors.filter(v=>v.status==="active");
  const existing=active.find(v=>v.id===data.vendorId);
  const member=data.shopId && active.find(v=>v.shopId===data.shopId);
  if(data.vendorId&&!existing || data.shopId&&!member || existing?.shopId && data.shopId && existing.shopId!==data.shopId) fail("ตรวจร้านและบริษัท");
  const name=existing?.name||field(data.name),taxId=existing?.taxId||data.taxId||"";
  if(!existing && (taxId && !/^\d{13}$/.test(taxId)||vendors.some(v=>v.name.toLowerCase()===name.toLowerCase()||taxId&&taxId===v.taxId?.replace(/\D/g,"")))) fail("ตรวจเลขภาษีและผู้ขายซ้ำ");
  const keys=new Set(vendors.flatMap(v=>(v.accounts||[]).map(a=>a.bank+":"+a.number)));
  const accounts=(data.accounts||[]).map(a=>{
    const bank=field(a.bank).toLowerCase(),number=field(a.number),key=bank+":"+number;
    if(!/^\d{6,24}$/.test(number)||keys.has(key)) fail("เลขบัญชีไม่ถูกต้องหรือเคยยืนยันแล้ว");
    keys.add(key);
    return {bank,number,holder:field(a.holder),chatRef:field(a.chatRef)};
  });
  return {kind:"vendor",...(existing&&{vendorId:existing.id}),name,taxId,address:existing?.address||data.address||"",
    shopId:member?.shopId||existing?.shopId,shopName:member?.shopName||existing?.shopName||field(data.shopName),accounts};
}
async function registerStock({body,stock,approver}){
  if(!approver) fail("ต้องเปิดสิทธิ์อนุมัติ");
  assertPermission(approver,ACTIONS.STOCK_RECEIVE);
  const data=body.entry;
  const plan=data?.kind==="model"?modelPlan(data,await stock.products(),await stock.stockSkus(),await stock.categories(),await stock.shops()):
    data?.kind==="vendor"?vendorPlan(data,await stock.vendors()):fail("ตรวจชนิดรายการ");
  const token=digest(plan);
  const table=plan.accounts?{...plan,accounts:plan.accounts.map(({bank,number,holder})=>({bank,last4:number.slice(-4),holder}))}:plan;
  if(body.action==="stock_propose") return {table,token};
  if(body.confirmed!==true || body.token!==token) fail("ตารางเปลี่ยน ให้เจ้าของยืนยันใหม่");
  return {table,...await stock.register(plan,approver.userId)};
}
function insertModel(root,plan){
  return require("./inventory-db.logic.js").withInventoryDatabase(root,db=>{
    const now=new Date().toISOString();
    db.exec("BEGIN IMMEDIATE");
    try{
      const products=db.prepare("select id,product_code productCode,name,category,status from products").all();
      const skus=db.prepare("select id,product_id productId,sku,color,status from stock_skus").all();
      if(digest(modelPlan(plan,products,skus,db.prepare("select * from product_categories").all(),db.prepare("select * from inventory_shops").all()))!==digest(plan)) fail("ตารางเปลี่ยน");
      const id=plan.productId||db.prepare("insert into products(product_code,name,category,created_at,updated_at) values(?,?,?,?,?)").run(plan.code,plan.name,plan.category,now,now).lastInsertRowid;
      for(const c of plan.colours) db.prepare("insert into stock_skus(product_id,sku,color,default_unit_cost,shop_id,created_at,updated_at) values(?,?,?,?,?,?,?)").run(id,c.sku,c.color,c.cost,c.shopId?Number(c.shopId):null,now,now);
      db.exec("COMMIT");
      return {productId:String(id)};
    }catch(e){db.exec("ROLLBACK");throw e}
  });
}
module.exports={registerStock,insertModel,vendorPlan,digest};
