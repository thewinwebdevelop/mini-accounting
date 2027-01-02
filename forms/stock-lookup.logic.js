"use strict";
// Finds the product code, colour and vendor an owner's purchase list means. Reads only.
// It never chooses for the owner: only a code that fits exactly is answered with "use".

// Both SH-778 and SH-KHAM-778 exist as separate products and stay so until the owner decides.
const ALWAYS_ASK = new Set([778]);
const DASH = /[‐-―−]/g;
const text = value => String(value ?? "").normalize("NFC").replace(DASH,"-").replace(/\s+/g," ").trim();
const fold = value => text(value).toLowerCase();
const reject = message => { throw Object.assign(new Error(message),{statusCode:400}); };

// SH-818-ขาว, SH-KHAM-819-ดำ, SH-KHAM-761. The shop part has no digits, so the first number is the model.
function parseCode(code) {
  const m = text(code).match(/^SH ?- ?(?:([^\d\s-]+) ?- ?)?(\d+)(?: ?- ?(.+))?$/i);
  return m && {shop:m[1]?.toUpperCase() || "",number:Number(m[2]),colour:m[3] || ""};
}
// What the owner writes: 815, #815, SH-815 or a whole code.
function askedModel(value) {
  const plain = text(value).match(/^(?:SH ?-? ?|#)?(\d+)$/i);
  return plain ? {shop:"",number:Number(plain[1]),colour:""} : parseCode(value);
}
const codeOf = (number,colour) => `SH-${number}${colour ? "-"+text(colour) : ""}`;
const colourKey = value => fold(value).replace(/^สี/,"").replace(/[\s-]/g,"");

function catalogue({products,stockSkus}) {
  const models = new Map(products.map(p=>[String(p.id),{productId:String(p.id),productCode:p.productCode,previousCode:p.previousCode,name:p.name,category:p.category || "",
    active:p.status !== "inactive",numbers:new Set(),skus:[]}]));
  const unreadCodes = [];
  let highest = 0;
  const number = (code,model) => {
    const parsed = parseCode(code);
    if (!parsed) return void unreadCodes.push(code);
    if (parsed.number > highest) highest = parsed.number;
    model?.numbers.add(parsed.number);
  };
  for (const p of products) number(p.productCode,models.get(String(p.id)));
  for (const s of stockSkus) {
    const model = models.get(String(s.productId));
    number(s.sku,model);
    model?.skus.push({stockSkuId:String(s.id),sku:s.sku,previousCode:s.previousCode,color:s.color || "",size:s.size || "",...(s.shopName && {shop:s.shopName}),active:s.status !== "inactive"});
  }
  const codes = new Set([...products.map(p=>p.productCode),...stockSkus.map(s=>s.sku),...[...products,...stockSkus].map(x=>x.previousCode).filter(Boolean)].map(fold));
  return {models:[...models.values()],codes,unreadCodes,highest};
}

const describeModel = ({numbers,skus,...model}) => ({...model,colours:skus});

function findColour({number,colour,models,codes}) {
  const wanted = text(colour);
  const all = models.flatMap(m=>m.skus.map(s=>({...s,productId:m.productId,productActive:m.active})));
  const strip = ({productActive,...s}) => s;
  const exact = all.filter(s=>fold(parseCode(s.sku)?.colour) === fold(wanted));
  const answer = {colour:wanted};
  if (ALWAYS_ASK.has(number) || models.length > 1)
    return {...answer,decision:"ask",reason:"several_codes",question:`รุ่น ${number} มีหลายรหัสในระบบ ถามเจ้าของว่า "${wanted}" ใช้รหัสไหน`,
      options:(exact.length ? exact : all).map(strip)};
  const [hit] = exact;
  // The same colour in another size, or a code whose stored colour says something else, is a question too.
  const unclear = hit && (exact.length > 1 || hit.color && colourKey(hit.color) !== colourKey(wanted) ||
    all.some(s=>s !== hit && colourKey(s.color) === colourKey(wanted)));
  if (hit && !unclear && hit.active && hit.productActive) return {...answer,decision:"use",...strip(hit)};
  if (hit && !unclear) return {...answer,decision:"ask",reason:"inactive",question:`${hit.sku} ถูกปิดใช้งาน ถามเจ้าของว่าจะเปิดใช้อีกครั้งไหม`,options:[strip(hit)]};
  const key = colourKey(wanted);
  if (!key) reject(`อ่านชื่อสีจาก "${wanted}" ไม่ได้`);
  const near = all.filter(s=>[parseCode(s.sku)?.colour,s.color].map(colourKey).some(k=>k && (k.includes(key) || key.includes(k))));
  const newSku = codeOf(number,wanted);
  const canCreate = !codes.has(fold(newSku));
  return {...answer,decision:"ask",...(canCreate && {newSku}),
    ...(near.length ? {reason:"similar_colour",options:near.map(strip),
      question:`ถามเจ้าของว่า "${wanted}" คือ ${near.map(s=>s.sku).join(" หรือ ")} ใช่ไหม${canCreate ? ` หรือให้สร้าง ${newSku}` : ""}`}
      : {reason:"no_colour",options:all.map(strip),question:`รุ่น ${number} ไม่มีสี "${wanted}" ถามเจ้าของว่าให้สร้าง ${newSku} ไหม`})};
}

// Thai names have no spaces, so closeness counts shared pairs of characters.
// The number in "#577" is not part of the name.
const nameKey = value => fold(value).replace(/sweet\s*house/g,"").replace(/#\s*\d+/g,"").replace(/[^\p{L}\p{M}\p{N}]/gu,"");
const pairs = key => new Set([...key].slice(1).map((c,i)=>[...key][i]+c));
function closeness(a,b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const [x,y] = [pairs(a),pairs(b)];
  if (!x.size || !y.size) return 0;
  const shared = [...x].filter(p=>y.has(p)).length;
  // A short name inside a long shop title is close as well.
  return Math.max(2*shared/(x.size+y.size),0.9*shared/x.size);
}

function findItem({item,stock,limit}) {
  const colours = [...new Set((item.colours || []).map(text).filter(Boolean))];
  if (!text(item.model)) {
    const key = nameKey(item.name);
    if (!key) reject("ระบุเลขรุ่นหรือชื่อสินค้าของทุกรายการ");
    const similar = stock.models.map(m=>({...describeModel(m),closeness:Math.round(closeness(key,nameKey(m.name))*100)/100}))
      .filter(m=>m.closeness >= 0.4).sort((a,b)=>b.closeness-a.closeness).slice(0,limit);
    return {name:text(item.name),colours,decision:"ask",reason:similar.length ? "similar_name" : "no_similar_name",similar,
      question:similar.length ? `ถามเจ้าของว่า "${text(item.name)}" คือรุ่นเดิมใน similar หรือเป็นรุ่นใหม่`
        : `ไม่พบชื่อใกล้เคียง "${text(item.name)}" ลองค้นด้วยคำอื่น แล้วยืนยันกับเจ้าของว่าเป็นรุ่นใหม่`};
  }
  const asked = askedModel(item.model);
  if (!asked) reject(`อ่านเลขรุ่นจาก "${text(item.model)}" ไม่ได้ ระบุเช่น 815 หรือ SH-815`);
  if (asked.colour && !colours.length) colours.push(asked.colour);
  const {number} = asked;
  const models = stock.models.filter(m=>m.numbers.has(number));
  const answer = {model:text(item.model),number};
  if (!models.length) return {...answer,colours,decision:"ask",reason:"no_model",
    question:`ไม่พบรุ่น ${number} ในระบบ ถามเจ้าของว่าเลขรุ่นถูกไหม หรือเป็นรุ่นใหม่ซึ่งต้องใช้เลขถัดไป`};
  if (asked.shop && !models.some(m=>[m.productCode,m.previousCode,...m.skus.flatMap(s=>[s.sku,s.previousCode])].some(code=>fold(code)===fold(item.model))))
    return {...answer,decision:"ask",reason:"unknown_code",models:models.map(describeModel),question:"รหัสเต็มไม่ตรงกับรหัสปัจจุบันหรือรหัสเดิม ให้เจ้าของเลือก"};
  const several = ALWAYS_ASK.has(number) || models.length > 1;
  return {...answer,decision:several ? "ask" : "see_colours",
    ...(several && {reason:"several_codes",question:`รุ่น ${number} มีหลายรหัสในระบบ ถามเจ้าของว่าใช้รหัสไหน`}),
    models:models.map(describeModel),colours:colours.map(colour=>findColour({number,colour,models,codes:stock.codes}))};
}

function findStock({products,stockSkus,categories,shops=[],items,limit=5}) {
  if (!Array.isArray(items) || items.length > 50 || items.some(i=>!i || typeof i !== "object" || i.colours && (!Array.isArray(i.colours) || i.colours.length > 50)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 20) reject("ส่งรายการสินค้าได้ครั้งละไม่เกิน 50 รุ่น รุ่นละไม่เกิน 50 สี");
  const stock = catalogue({products,stockSkus});
  const nextNumber = stock.highest+1;
  return {items:items.map(item=>findItem({item,stock,limit})),highestNumber:stock.highest,nextNumber,nextProductCode:codeOf(nextNumber),
    // A code with another pattern may hold a higher number, so the owner has to see it.
    unreadCodes:stock.unreadCodes,
    categories:categories.filter(c=>c.status !== "inactive").map(c=>c.name),
    // The sales shops a new colour can have. Not the sellers of the stock.
    shops:shops.map(s=>s.name),
    nextStep:"ใส่ผลในตารางให้เจ้าของยืนยันก่อนสร้างเอกสาร ใช้ได้เลยเฉพาะ decision=use ที่เหลือต้องถามเจ้าของ รุ่นใหม่ต้องเสนอหมวดจาก categories ด้วย ห้ามเลือกรหัสหรือสีแทนเจ้าของ"};
}

// Titles and company forms differ between a handwritten bill and a bank slip.
const vendorKey = value => fold(value).normalize("NFKC").toLowerCase()
  .replace(/ห้างหุ้นส่วนจำกัด|ห้างหุ้นส่วนจํากัด|บริษัท|จำกัด|จํากัด|\(มหาชน\)|หจก\.?|บจก\.?|บมจ\.?|co\.?,? ?ltd\.?/g,"")
  .replace(/^\s*(?:ร้านค้า|ร้าน|นางสาว|น\.ส\.|นาย|นาง|คุณ)/,"").replace(/[^\p{L}\p{M}\p{N}]/gu,"");
const digits = value => String(value ?? "").replace(/\D/g,"");

function findStockVendors({vendors,names=[],taxId="",accountNo="",limit=5}) {
  const asked = Array.isArray(names) ? names.map(text).filter(Boolean) : [];
  if (!Array.isArray(names) || names.length > 10 || !asked.length && !digits(taxId) && !digits(accountNo))
    reject("ระบุชื่อบนบิล ชื่อบนสลิป ชื่อเล่น เลขภาษี หรือเลขบัญชีของร้านอย่างน้อยหนึ่งอย่าง");
  // Only the last digits leave the system: enough to recognise an account in the table.
  const show = (v,more) => ({vendorId:v.id,name:v.name,shopId:v.shopId||v.id,shopName:v.shopName||v.name,confirmedAccounts:(v.accounts||[]).map(a=>({holder:a.holder,bank:a.bank,last4:a.number.slice(-4)})),taxId:v.taxId || "",bankName:v.bankName || "",accountLast4:digits(v.accountNo).slice(-4),...more});
  const active = vendors.filter(v=>v.status !== "inactive");
  const looks = [
    ...asked.map(name=>({name,same:v=>[v.name,v.shopName,...(v.accounts||[]).map(a=>a.holder)].some(n=>n && vendorKey(n) === vendorKey(name))})),
    ...(digits(taxId) ? [{taxId:digits(taxId),same:v=>digits(v.taxId) === digits(taxId)}] : []),
    ...(digits(accountNo) ? [{accountLast4:digits(accountNo).slice(-4),same:v=>digits(v.accountNo) === digits(accountNo) || v.accounts?.some(a=>a.number===digits(accountNo))}] : [])
  ].map(({same,...what})=>{
    const exact = active.filter(same);
    const key = what.name && vendorKey(what.name);
    const similar = exact.length || !key ? [] : active.map(v=>({v,closeness:Math.round(closeness(key,vendorKey(v.name))*100)/100}))
      .filter(x=>x.closeness >= 0.4).sort((a,b)=>b.closeness-a.closeness).slice(0,limit);
    return {...what,exact,similar};
  });
  const ids = new Set(looks.flatMap(l=>l.exact.map(v=>v.shopId||v.id)));
  const one = ids.size === 1 && looks.every(l=>l.exact.length > 0) && active.find(v=>ids.has(v.shopId||v.id));
  return {decision:one ? "confirm_in_table" : "ask",...(one && {vendor:show(one),companies:active.filter(v=>ids.has(v.shopId||v.id)).map(v=>show(v))}),
    lookups:looks.map(({exact,similar,...what})=>({...what,exact:exact.map(v=>show(v)),similar:similar.map(({v,closeness})=>show(v,{closeness}))})),
    ...(!one && {allVendors:active.map(v=>({vendorId:v.id,name:v.name}))}),
    nextStep:one ? "พบร้านเดียวที่ตรงทุกชื่อ ใส่ในตารางให้เจ้าของยืนยัน"
      : "ยังไม่แน่ใจว่าเป็นร้านไหน ให้เจ้าของเลือกจาก lookups หรือ allVendors ห้ามเลือกแทน ชื่อเล่นที่เจ้าของเคยยืนยันแล้วให้ค้นด้วยชื่อเต็มของร้าน"};
}
module.exports = {parseCode,codeOf,colourKey,catalogue,findStock,findStockVendors,ALWAYS_ASK};
