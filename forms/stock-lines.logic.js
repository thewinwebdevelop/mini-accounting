"use strict";
const {parseCode,ALWAYS_ASK}=require("./stock-lookup.logic.js");
const fail=message=>{throw Object.assign(new Error(message),{statusCode:409})};
const money=cents=>(cents/100).toFixed(2);
const cents=amount=>{
  if(typeof amount!=="string"||!/^\d{1,10}(\.\d{1,2})?$/.test(amount)||Number(amount)<=0) fail("ตรวจยอดเงินและทศนิยม");
  return Math.round(Number(amount)*100);
};
// The descriptions are stored with the document. Even the request, which has no separate
// quantity or unit price column, can be printed again after a subsequent catalogue edit.
function stockLines({products,stockSkus,items}){
  if(!Array.isArray(items)||!items.length||items.length>100) fail("ระบุรายการสินค้า 1–100 รายการ");
  let total=0;
  const lines=items.map(item=>{
    const sku=stockSkus.find(s=>String(s.id)===item.stockSkuId && s.status==="active");
    const product=sku&&products.find(p=>String(p.id)===String(sku.productId)&&p.status==="active");
    if(!product || !sku.sku || !product.name) fail("ตรวจรหัส SKU และสถานะสินค้า");
    if([sku.sku,product.productCode].some(c=>ALWAYS_ASK.has(parseCode(c)?.number))) fail("หยุดถามเจ้าของก่อน รุ่นนี้ยังไม่เปิดให้รับสต๊อก");
    const q=item.quantity,price=cents(item.unitCost);
    if(!Number.isSafeInteger(q)||q<=0||q>9999999) fail("จำนวนต้องเป็นชิ้นเต็ม");
    total+=price*q;
    if(!Number.isSafeInteger(total)||total>999999999999) fail("ยอดเกินขอบเขต");
    const amount=money(price*q);
    const description=sku.sku+" "+product.name+" ("+q+" × "+money(price)+")";
    if(description.length>500) fail("ชื่อสินค้ายาวเกินขอบเขตเอกสาร");
    return {stockSkuId:String(sku.id),description,quantity:String(q),unitCost:money(price),vatMode:"manual",vatAmount:"0.00",
      withholdingTax:"0.00",amountBeforeVat:amount,lineTotal:amount,netPayment:amount};
  });
  return {lines,total:money(total)};
}
module.exports={stockLines,cents,money,fail};
