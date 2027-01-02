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
