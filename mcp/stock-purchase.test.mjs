import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {execFileSync} from "node:child_process";
import {fixture,logic,python} from "./expense-sets.fixture.mjs";
const require=createRequire(import.meta.url);
const inventory=require("../forms/inventory.logic.js");
const {getDefaultWorkflowTemplates}=require("../forms/workflow.logic.js");

async function setup(t,owner=false){
  const f=await fixture(t,{template:false,env:{EXPENSE_MCP_STOCK:"1"}});
  for(const template of getDefaultWorkflowTemplates().slice(0,2)) await logic.saveWorkflowTemplate({rootDir:f.root,template});
  const headers={...await f.session(),origin:f.base,"content-type":"application/json"};
  const url=f.base+"/api/document-approvers";
  const {revision}=await (await fetch(url,{headers})).json();
  const saved=await fetch(url,{method:"POST",headers,body:JSON.stringify({revision,approver:{userId:"fixture",name:"Mock Owner",position:"Director",startDate:"2026-01-01",
    documentKinds:getDefaultWorkflowTemplates()[1].documentSteps.map(s=>s.documentKind)}})});
  assert.ok(saved.ok,await saved.text());
  const tools=f.tools(await f.connect({SWEET_HOUSE_MCP_STOCK:"1"}));
  const {ok}=tools;
  const category=inventory.listProductCategories(f.root)[0].name;
  const product=inventory.createProduct(f.root,{productCode:"SH-9101",name:"Mock",category});
  const sku=inventory.createStockSku(f.root,{productId:product.id,sku:"SH-9101-A",color:"A"});
  const account={holder:"MockPay",bank:"test",number:"00000001"};
  const other={holder:"MockTwo",bank:"test",number:"00000002"};
  const entry={kind:"vendor",name:"Test Seller",shopName:"Mock Shop",accounts:[account,other].map(a=>({...a,chatRef:"test"}))};
  const {token}=await ok("propose_stock",{entry});
  const {vendorId}=await ok("register_stock",{entry,token,confirmed:true});
  const slip={...account,date:"2026-10-12",reference:"mock-01",amount:"20.00"};
  const [bill,a,b,refund,photo]=f.pictures(["bill","first","second","refund","photo"]);
  const payment={...slip,holder:"Owner",number:"0000001234",bank:"ธนาคารตัวอย่าง",reference:"mock-03",date:"2026-10-20"};
  const order={purchaseKey:"mock-order",title:"Goods",purpose:"Resale",orderDate:"2026-10-10",payer:owner?"owner":"company",
    cleanPurchase:true,billName:"Test Seller",billTotal:"20",vendorId,requesterName:"Owner",destinations:(owner?[account]:[account,other]).map(({bank,number})=>({bank,number})),
    items:[{stockSkuId:String(sku.id),quantity:2,unitCost:"10"}],
    ...(owner?{merchantSlips:[slip]}:
      {payments:[{...slip,amount:"9"},{...slip,...other,amount:"11",reference:"mock-02"}]})};
  const args={order,paths:owner?[bill,a]:[bill,a,b],evidenceTypes:owner?["receipt","vendorPaymentSlip"]:["receipt","reimbursementSlip","reimbursementSlip"],
    evidenceSteps:owner?[[2],[2]]:[[2],[3],[3]]};
  return {...f,...tools,args,payment,refund,photo};
}
for(const owner of [false,true]) test("purchase approval and transfer "+(owner?"reimbursement":"split"),{timeout:120000},async t=>{
  const {args,payment,refund,ok,refused,root}=await setup(t,owner);
  await refused(/ยอดบิล/,"stock_preview",{...args,order:{...args.order,billTotal:"19"}});
  if(!owner){
    const [first,second]=args.order.payments;
    await refused(/บัญชี/,"stock_preview",{...args,order:{...args.order,payments:[first,{...first,amount:second.amount,reference:second.reference}]}});
  }
  const {table,token}=await ok("stock_preview",args);
  const {refId,total}=table;
  await refused(/ตาราง/,"stock_prepare",{...args,token:"old",confirmed:true});
  const review=await ok("stock_prepare",{...args,token,confirmed:true});
  assert.equal(review.documents.length,owner?4:3);
  for(const d of review.documents){
    assert.ok(d.pdfFiles[0].path,d.pdfError);
    const out=execFileSync(python,["-c","from pypdf import PdfReader;import sys;print(''.join(p.extract_text() for p in PdfReader(sys.argv[1]).pages))",d.pdfFiles[0].path],{encoding:"utf8"});
    assert.match(out,/SH-9101-A/);
  }
  const approve={refId,total,token:review.token,confirmed:true};
  await refused(/เปลี่ยน/,"stock_approve",{...approve,token:"stale"});
  let status=await ok("stock_approve",approve);
  if(owner){
    assert.equal(status.currentStep.status,"approved");
    await refused(/ซ้ำ/,"stock_pay",{refId,paths:[args.paths[0]],payments:[payment]});
    await refused(/บัญชี/,"stock_pay",{refId,paths:[refund],payments:[{...payment,number:"00000004"}]});
    status=await ok("stock_pay",{refId,paths:[refund],payments:[payment]});
  }
  assert.equal(status.currentStep.documentKind,"goods_receipt");
  const pv=status.steps.at(-2);
  assert.equal((await logic.getWorkflowDocument(root,"payment_voucher",pv.documentNo)).payload.transferProof.amount,total);
  assert.equal((await ok("stock_approve",approve)).completedSteps,status.completedSteps);
  const again={...args,order:{...args.order,purchaseKey:"second"}};
  const preview=await ok("stock_preview",again);
  await refused(/สลิป/,"stock_prepare",{...again,token:preview.token,confirmed:true});
});

for(const early of [false,true]) test("stock comes in once after payment, delivery "+(early?"at start":"later"),{timeout:120000},async t=>{
  const {args,payment,refund,photo,ok,refused,root,session,base}=await setup(t,early);
  const balance=()=>inventory.listInventoryBalances(root)[0].quantityOnHand;
  const delivery={condition:"complete",countedBy:"owner_confirmed",receivedDate:"2026-10-14",
    counts:args.order.items.map(({stockSkuId,quantity})=>({stockSkuId,quantity}))};
  if(early){
    args.order.delivery=delivery;
    args.paths.push(photo);
    args.evidenceTypes.push("businessEvidence");
    args.evidenceSteps.push([5]);
  }
  const preview=await ok("stock_preview",args);
  const review=await ok("stock_prepare",{...args,token:preview.token,confirmed:true});
  const {refId,total,batchId,transactionNo}=review;
  assert.equal(review.documents.length,early?5:3);
  assert.equal(balance(),0);
  const approve={refId,total,token:review.token,confirmed:true};
  let flow=await ok("stock_approve",approve);
  assert.equal(balance(),0);
  if(early){
    assert.equal(flow.currentStep.status,"approved");
    const gr=review.documents.at(-1);
    await assert.rejects(logic.approveWorkflowDocument({rootDir:root,documentKind:"goods_receipt",documentNo:gr.documentNo}),/MCP/);
    flow=await ok("stock_pay",{refId,paths:[refund],payments:[payment]});
  }else{
    const receipt={refId,paths:[photo],delivery};
    await refused(/จำนวน/,"stock_receive",{...receipt,delivery:{...delivery,counts:[{...delivery.counts[0],quantity:1}]}});
    await refused(/วันที่/,"stock_receive",{...receipt,delivery:{...delivery,receivedDate:"2099-01-01"}});
    flow=await ok("stock_receive",receipt);
    await ok("stock_receive",receipt);
  }
  assert.equal(flow.workflowStatus,"completed");
  assert.equal(flow.nextAction,"ask_before_sync",flow.packetProblem);
  assert.equal(flow.googleDrive,"not_synced");
  assert.equal(flow.googleSheet,"not_synced");
  await ok("stock_approve",approve);
  assert.equal(balance(),2);
  const gr=await logic.getWorkflowDocument(root,"goods_receipt",flow.steps.at(-1).documentNo);
  assert.equal(gr.payload.receivedDate,delivery.receivedDate);
  const packet=await ok("download_packet",{batchId});
  const first=execFileSync(python,["-c","from pypdf import PdfReader;import sys;print(PdfReader(sys.argv[1]).pages[0].extract_text())",packet.path],{encoding:"utf8"});
  assert.match(first,/SH-9101-A/);
  const result=await fetch(base+"/api/workflow-transactions/"+transactionNo,{headers:await session()});
  assert.equal((await result.json()).status,"completed");
  if(!early){
    const {chromium}=await import("@playwright/test");
    const browser=await chromium.launch();
    try{
      const page=await browser.newPage();
      await page.request.post(base+"/api/auth/mock-session",{headers:{origin:base}});
      await page.goto(base+"/workflow-transaction?transactionNo="+transactionNo);
      await page.locator("#workflowPacketLink").waitFor();
      await page.reload();
      await page.locator("#workflowPacketLink").waitFor();
      assert.equal(await page.locator("#transactionNumber").innerText(),transactionNo);
      assert.ok((await page.locator("#transactionTitleDisplay").innerText()).includes(refId));
      assert.ok((await page.locator("body").innerText()).includes(gr.payload.documentNo));
      await page.goto(base+"/workflow-document?documentKind=goods_receipt&documentNo="+gr.payload.documentNo+"&transactionNo="+transactionNo);
      await page.reload();
      const line=page.locator('#lineItems [name="description"]').first();
      await line.waitFor();
      assert.match(await line.inputValue(),/SH-9101-A/);
      assert.equal(await page.locator('[name="receivedDate"]').first().inputValue(),delivery.receivedDate);
      assert.equal(await page.locator('#lineItems [name="quantity"]').first().inputValue(),"2");
    }finally{await browser.close()}
  }
  const {writeFile}=await import("node:fs/promises");
  const {join}=await import("node:path");
  await writeFile(join(root,gr.payload.folderPath,"raw",gr.payload.rawFiles[0]),"corrupt");
  await refused(/ไฟล์/,"download_packet",{batchId});
  await refused(/ไฟล์/,"stock_sync",{refId,target:"drive",confirmed:true});
});
