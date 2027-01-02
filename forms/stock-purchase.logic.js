"use strict";
const {AsyncLocalStorage}=require("node:async_hooks");
const {canonicalHash}=require("./data-backend.logic.js");
const {stockLines,fail,money,cents}=require("./stock-lines.logic.js");
const {bangkokDate}=require("./bangkok-date.logic.js");
const {slipKeys}=require("./expense-set.logic.js");
const {DEFAULT_WORKFLOW_TEMPLATES}=require("./workflow.logic.js");
const {assertPermission,ACTIONS}=require("./authorization.logic.js");
const scope=new AsyncLocalStorage();
const hash=x=>canonicalHash(JSON.parse(JSON.stringify(x)));
const text=x=>typeof x==="string"&&x.trim()&&x.length<=180?x.trim():fail("ตรวจข้อมูลที่ขาดหรือยาวเกิน");
const date=x=>{
  if(!/^\d{4}-\d\d-\d\d$/.test(x)||!Number.isFinite(Date.parse(x))||new Date(x).toISOString().slice(0,10)!==x||x>bangkokDate()) fail("ตรวจวันที่จริง");
  return x;
};
const refFor=id=>"ST"+id.replaceAll("-","").slice(0,12).toUpperCase();
const idFor=(actor,key)=>{
  const h=hash([actor.userId,text(key)]);
  return [h.slice(0,8),h.slice(8,12),"4"+h.slice(13,16),"a"+h.slice(17,20),h.slice(20,32)].join("-");
};
const voucher="payment_voucher",goods="goods_receipt";
const SHOP="vendorPaymentSlip",PAY="reimbursementSlip";
const actions=["stock_preview","stock_prepare","stock_status","stock_approve","stock_pay","stock_receive","stock_sync"];
function checkSlips(slips,files,expected,total){
  if(!Array.isArray(slips)||!slips.length||slips.length!==files.length) fail("ตรวจสลิปและจำนวนไฟล์");
  const proofs=slips.map((s,i)=>{
    const a=expected.find(x=>x.bank===text(s.bank).toLowerCase()&&x.number===s.number&&x.holder===text(s.holder));
    if(!a) fail("ชื่อหรือบัญชีไม่ตรงกับที่เจ้าของยืนยัน ขอหลักฐานจากร้านก่อน");
    const reference=text(s.reference),sha256=files[i].hash;
    const keys=slipKeys({sha256,reference});
    if(keys.length!==2) fail("ตรวจเลขอ้างอิงธนาคาร");
    return {bank:a.bank,last4:a.number.slice(-4),holder:a.holder,date:date(s.date),reference,amount:money(cents(s.amount)),sha256,keys};
  });
  if(expected.some(a=>!slips.some(s=>a.number===s.number && a.bank===text(s.bank).toLowerCase())))
    fail("บัญชีผู้รับเงินในตารางไม่ตรงกับสลิป");
  if(proofs.reduce((sum,p)=>sum+cents(p.amount),0)!==cents(total)) fail("ยอดสลิปรวมไม่ตรงกับยอดสินค้า");
  return proofs;
}
function delivery(input,items,photos,orderDate){
  if(!input || input.condition!=="complete" || !["counted","owner_confirmed"].includes(input.countedBy))
    fail("ของไม่ครบ ชำรุด หรือนับไม่ได้ ให้หยุดถามเจ้าของ");
  if(!photos.length || photos.some(f=>!f.contentType.startsWith("image/"))) fail("แนบรูปของที่รับจริง");
  if(!Array.isArray(input.counts)||input.counts.length!==items.length||items.some((item,i)=>
    item.stockSkuId!==input.counts[i]?.stockSkuId||item.quantity!==input.counts[i]?.quantity)) fail("จำนวนหรือ SKU ไม่ตรงกับใบสั่งซื้อ หยุดถามเจ้าของ");
  const receivedDate=date(input.receivedDate);
  if(receivedDate<orderDate) fail("วันที่รับก่อนสั่ง");
  return {receivedDate,countedBy:input.countedBy,photos:photos.map(f=>f.hash)};
}
async function latest(stock,items){
  return stockLines({products:await stock.products(),stockSkus:await stock.stockSkus(),items});
}
async function preview({stock,actor,body,workflow,templates}){
  const o=body.order,owner=o.payer==="owner";
  if(!["company","owner"].includes(o.payer)||o.cleanPurchase!==true) fail("เฉพาะโอนค่าสินค้าเต็มจำนวน ไม่รวมค่าส่งหรือหักคืน");
  const templateId=owner?"stock_no_tax_invoice_director_transfer":"stock_no_tax_invoice_company_bank";
  const template=(await templates()).find(t=>t.active && t.templateId===templateId);
  const shape=t=>t.documentSteps.map(s=>[s.documentKind,s.receiptType||""]);
  if(!template || hash(shape(template))!==hash(shape(DEFAULT_WORKFLOW_TEMPLATES.find(t=>t.templateId===templateId)))) fail("ตรวจแม่แบบซื้อสต๊อกก่อน");
  const {lines,total}=await latest(stock,o.items);
  if(o.billTotal!==undefined&&cents(o.billTotal)!==cents(total)) fail("ยอดบิลไม่ตรงกับรายการ");
  const vendors=(await stock.vendors()).filter(v=>v.status==="active"&&v.shopId);
  const vendor=vendors.find(v=>v.id===o.vendorId);
  if(!vendor) fail("ยืนยันร้านและบัญชีก่อน");
  const accounts=vendors.filter(v=>v.shopId===vendor.shopId).flatMap(v=>v.accounts||[]);
  if(!o.destinations?.length) fail("ถามร้านว่าจะโอนบัญชีไหนก่อน");
  const destinations=o.destinations.map(d=>accounts.find(a=>a.bank===text(d.bank).toLowerCase()&&a.number===d.number)||fail("ขอแชทร้านและยืนยันบัญชีก่อน"));
  if(new Set(destinations).size!==destinations.length) fail("ระบุบัญชีปลายทางซ้ำ");
  const files=await workflow.readStockFiles(body.files);
  if(new Set(files.map(f=>f.hash)).size!==files.length) fail("ไฟล์ซ้ำ");
  const evidence=files.map(f=>{
    if(!f.evidenceType||f.evidenceSteps?.length!==1) fail("เลือกเอกสารสำหรับแต่ละไฟล์");
    const kind=template.documentSteps[f.evidenceSteps[0]-1]?.documentKind;
    if(!kind||kind===goods&&!o.delivery) fail("ตรวจขั้นเอกสาร");
    return {name:f.name,hash:f.hash,type:f.evidenceType,kind};
  });
  if(!evidence.some(e=>e.kind==="substitute_receipt")) fail("ต้องมีหลักฐานใบรับรองแทนใบเสร็จ");
  if(evidence.some(e=>e.type==="fullTaxInvoice")&&!o.taxInvoice) fail("ตรวจชื่อและเลขภาษีตามใบกำกับ");
  if(o.taxInvoice&&(!vendor.taxId||o.taxInvoice.name!==vendor.name||o.taxInvoice.taxId!==vendor.taxId)) fail("ข้อมูลใบกำกับภาษีไม่ตรงกับผู้ขาย");
  const merchantFiles=evidence.filter(e=>e.type===SHOP);
  const paidFiles=evidence.filter(e=>e.type===PAY);
  if(!owner&&merchantFiles.length) fail("สลิปบริษัทใช้ประเภท reimbursementSlip");
  if(!owner&&o.merchantSlips?.length) fail("ตรวจผู้จ่าย");
  const requester=text(o.requesterName);
  const account=owner && await stock.accountOf(actor.userId);
  if(owner && (!account || account.accountName!==requester)) fail("ตรวจชื่อและบัญชีรับเงินคืนของเจ้าของในระบบ");
  const repayment=owner?[{bank:account.bankName.toLowerCase(),number:account.accountNo,holder:account.accountName}]:destinations;
  if(owner&&!/^\d{6,24}$/.test(repayment[0].number)) fail("ตรวจบัญชีรับคืน");
  const merchant=owner?checkSlips(o.merchantSlips,merchantFiles,destinations,total):[];
  const paid=paidFiles.length||o.payments?.length?checkSlips(o.payments,paidFiles,repayment,total):[];
  const requestId=idFor(actor,o.purchaseKey),refId=refFor(requestId);
  const seller=o.billName?text(o.billName):[...new Set(destinations.map(d=>d.holder))].join(", ")+" ("+vendor.shopName+")";
  if(o.billName && seller!==vendor.name) fail("เลือกบริษัทที่ตรงกับบิล");
  const orderDate=date(o.orderDate);
  const received=o.delivery?delivery(o.delivery,o.items,files.filter((f,i)=>evidence[i].kind===goods && f.evidenceType==="businessEvidence"),orderDate):null;
  const info={received,items:o.items,refId,owner,orderDate,total,merchant,paid,repayment,payee:[...new Set(repayment.map(a=>a.holder))].join(", "),evidence};
  const title=refId+" "+text(o.title);
  const context={invoice:{accountingMonth:orderDate.slice(0,7),expenseDate:orderDate,documentNo:refId,paymentChannel:"โอนเงิน",paymentReference:refId},
    payee:{name:seller,taxId:vendor.taxId||"",vendorSnapshot:{name:seller,taxId:vendor.taxId||"",address:vendor.address||""}},
    purpose:{title,businessPurpose:text(o.purpose)},parties:{requesterName:requester,requesterRole:o.requesterRole||""},lines};
  const table={received,refId,title,orderDate,shop:vendor.shopName,seller,payee:info.payee,lines,total,evidence,merchant,paid,
    accounts:repayment.map(a=>({bank:a.bank,last4:a.number.slice(-4),holder:a.holder}))};
  return {requestId,template,info,context,table,token:hash([template,context,info,table])};
}
async function reserve(workflow,proofs,transactionNo){
  const keys=proofs.flatMap(p=>p.keys);
  if(new Set(keys).size!==keys.length) fail("สลิปซ้ำ");
  if(keys.length&&(await workflow.webSlips()).some(p=>(!transactionNo||p.transactionNo!==transactionNo)&&slipKeys(p).some(k=>keys.includes(k)))) fail("สลิปใช้แล้ว");
  return keys;
}
async function purchase({actor,approver,body,workflow,stock,templates}){
  if(!approver) fail("ตรวจผู้อนุมัติ");
  assertPermission(approver,ACTIONS.STOCK_RECEIVE);
  const {action}=body,store=workflow.store,native=workflow.native(approver);
  let batch;
  if(action==="stock_preview"||action==="stock_prepare"){
    const p=await preview({stock,actor,body,workflow,templates});
    if(action==="stock_preview") return {table:p.table,token:p.token};
    if(body.confirmed!==true||p.token!==body.token) fail("ตารางหรือหลักฐานเปลี่ยน ให้เจ้าของยืนยันใหม่");
    const existing=await store.findAssistantImport({actor,requestId:p.requestId});
    const keys=await reserve(workflow,[...p.info.merchant,...p.info.paid],existing?.transactionNo||"");
    const view=await workflow.importAssistant({actor,stockPlan:p.token,body:{requestId:p.requestId,templateId:p.template.templateId,
      files:body.files,extraction:{fields:{...p.context.invoice,vendorName:p.context.payee.name},lines:p.context.lines}}});
    batch=await workflow.startStock({id:view.batch.id,actor,plan:p,keys});
  }else batch=await store.stockByRef({actor,refId:body.refId});
  if(!batch.stock||batch.state!=="manual") fail("ตรวจสถานะงานซื้อและลองเตรียมชุดเดิมอีกครั้ง");
  const s=batch.stock;
  const status=async()=>{
    const flow=await native.workflowStatus({batch});
    const pv=flow.steps.find(d=>d.documentKind===voucher);
    const nextAction=flow.workflowStatus==="cancelled"?"cancelled":flow.completedAt?flow.packetProblem?"repair_files":"ask_before_sync":
      !batch.stockApproval?"review":pv.completed?batch.stock.received?"resume_receipt":"wait_for_delivery":
        pv.status==="approved"&&!s.paid.length?"wait_for_transfer":"resume_approval";
    return {batchId:batch.id,refId:s.refId,total:s.total,...flow,nextAction};
  };
  if(action==="stock_status") return status();
  if(action==="stock_sync"){
    if(body.confirmed!==true||!["sheet","drive"].includes(body.target)) fail("ถามเจ้าของก่อนซิงก์");
    await native.checkPurchasePacket(batch);
    return native.syncWorkflow({batch,target:body.target});
  }
  if(action==="stock_receive"){
    if(!batch.stockApproval) fail("รออนุมัติชุดซื้อ");
    const files=await workflow.readStockFiles(body.files);
    const received=delivery(body.delivery,s.items,files,s.orderDate);
    if(s.received && hash(s.received)!==hash(received)) fail("ข้อมูลรับสินค้าไม่ตรงกับครั้งก่อน");
    if(!s.received){
      if(received.photos.some(h=>batch.stockPaymentHashes?.includes(h))) fail("รูปซ้ำกับสลิป");
      if(new Set([...batch.evidenceHashes,...received.photos]).size!==batch.evidenceHashes.length+files.length) fail("รูปซ้ำ");
      batch=await store.stockPatch({actor,id:batch.id,revision:batch.revision,patch:{stock:{...s,received}}});
    }
    if(!received.photos.every(h=>batch.evidenceHashes.includes(h))){
      const step=batch.templateSnapshot.documentSteps.length;
      batch=(await workflow.addEvidence({actor,id:batch.id,files:body.files.map(f=>({...f,evidenceType:"businessEvidence",evidenceSteps:[step]}))})).batch;
    }
  }
  if((await status()).completedAt) return status();
  if(hash((await latest(stock,s.items)).lines)!==hash(batch.confirmedContext.lines)) fail("สินค้าเปลี่ยนหรือปิดใช้งาน");
  if(s.owner && !batch.stockPayment){
    const account=await stock.accountOf(actor.userId);
    if(!account||account.accountNo!==s.repayment[0].number||account.bankName.toLowerCase()!==s.repayment[0].bank||account.accountName!==s.payee)
      fail("บัญชีรับคืนเปลี่ยน ให้เจ้าของตรวจก่อน");
  }
  if(action==="stock_prepare"){
    if(batch.stockApproval) return status();
    const documents=await native.preparePurchase(batch);
    const token=hash([s.refId,documents.map(d=>[d.documentNo,d.reviewToken])]);
    return {...await status(),documents,token};
  }
  if(action==="stock_approve"){
    if(body.confirmed!==true||s.total!==body.total) fail("ตรวจยอดยืนยัน");
    if(!batch.stockApproval){
      const documents=await native.preparePurchase(batch);
      if(hash([s.refId,documents.map(d=>[d.documentNo,d.reviewToken])])!==body.token) fail("เอกสารเปลี่ยน ส่ง PDF ใหม่");
      await native.preflightPurchase(documents);
      batch=await store.stockPatch({id:batch.id,actor,revision:batch.revision,patch:{stockApproval:{token:body.token,
        documents:documents.map(d=>({documentNo:d.documentNo,kind:d.documentKind,token:d.reviewToken})),at:new Date().toISOString()}}});
    }
    if(batch.stockApproval.token!==body.token) fail("ตรวจฉบับที่อนุมัติ");
    for(const d of batch.stockApproval.documents){
      if(d.kind===goods) continue;
      await native.approveStep({batch,documentNo:d.documentNo,reviewToken:d.token,netPayment:s.total,purchase:true});
    }
  }else if(action==="stock_pay"){
    if(!batch.stockApproval||s.paid.length) fail("ตรวจสถานะใบสำคัญจ่าย");
    const files=await workflow.readStockFiles(body.files);
    if(files.some(f=>batch.evidenceHashes.includes(f.hash)||s.received?.photos.includes(f.hash))) fail("สลิปซ้ำกับหลักฐานที่ส่งแล้ว");
    const proofs=checkSlips(body.payments,files,s.repayment,s.total);
    const keys=await reserve(workflow,[...s.merchant,...proofs],batch.transactionNo);
    const token=hash(proofs);
    if(batch.stockPayment&&batch.stockPayment!==token) fail("สลิปไม่ตรงกับครั้งก่อน");
    const step=(await native.workflowStatus({batch})).steps.find(d=>d.documentKind===voucher);
    if(!["approved","completed"].includes(step.status)) fail("ต้องอนุมัติชุดก่อน");
    if(!batch.stockPayment) batch=await store.stockPatch({id:batch.id,actor,revision:batch.revision,keys,patch:{stockPayment:token,stockPaymentHashes:files.map(f=>f.hash)}});
    if(!step.completed) await native.payPurchase(batch,step,proofs,files);
  }else if(action!=="stock_receive") fail("ตรวจคำสั่ง");
  const flow=await status();
  if(batch.stock.received && batch.stockApproval && flow.steps.find(x=>x.documentKind===voucher).completed){
    if(!batch.stock.received.photos.every(h=>batch.evidenceHashes.includes(h))) fail("ส่งรูปเดิมอีกครั้งเพื่อรับให้ครบ");
    if(hash((await latest(stock,s.items)).lines)!==hash(batch.confirmedContext.lines)) fail("ตรวจ SKU ก่อนรับ");
    const reviewed=batch.stockApproval.documents.find(d=>d.kind===goods)||batch.stockReceiptReview;
    if(!reviewed){
      const [doc]=await native.preparePurchase(batch,true);
      await native.preflightPurchase([doc]);
      batch=await store.stockPatch({actor,id:batch.id,revision:batch.revision,patch:{stockReceiptReview:{documentNo:doc.documentNo,token:doc.reviewToken}}});
    }
    const receipt=reviewed||batch.stockReceiptReview;
    await native.approveStep({batch,documentNo:receipt.documentNo,reviewToken:receipt.token,netPayment:s.total,purchase:true});
    await native.completeWorkflow({batch});
  }
  return status();
}
module.exports={scope,actions,purchase,hash,date,latest};
