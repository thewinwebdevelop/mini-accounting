import test from "node:test";
import assert from "node:assert/strict";
import {createCloudRuntimeMock} from "../e2e/fixtures/cloud-runtime-mock.mjs";

test("stock purchase survives an empty filesystem between approval, delivery and download",async t=>{
  const first=await createCloudRuntimeMock({stock:true});
  let app=first;
  t.after(()=>app.stop());
  const state=first.cloudState;
  const rows=state.stockRows={
    inventory_products:[{source_id:1,product_code:"SH-9101",name:"Test",status:"active"}],
    inventory_stock_skus:[{source_id:2,product_source_id:1,sku:"SH-9101-A",color:"A",status:"active"}],
    vendors:[{source_id:"a",name:"Seller",status:"active"}],
    stock_shop_members:[{vendor_id:"a",shop_id:"a",shop_name:"Shop"}],
    stock_shop_accounts:["1","2"].map(n=>({vendor_id:"a",account_no:"0000000"+n,bank:"mock",holder:"Payee "+n})),
    inventory_stock_movements:[]
  };
  state.stockId=2;
  const call=async (action,body)=>{
    const r=await fetch(new URL("/api/expense-assistant",app.baseUrl),{method:"POST",headers:{"content-type":"application/json","x-expense-key":app.expenseKey},body:JSON.stringify({action,...body})});
    const result=await r.json();
    assert.ok(r.ok,action+" "+r.status+" "+result.error);
    return result;
  };
  const image=(n,evidenceType,evidenceSteps)=>({name:n+".png",evidenceType,evidenceSteps,dataBase64:Buffer.concat([
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64"),Buffer.from(n)]).toString("base64")});
  const order={purchaseKey:"cloud",title:"Test",purpose:"Resale",orderDate:"2026-10-10",payer:"company",cleanPurchase:true,
    vendorId:"a",billName:"Seller",requesterName:"Owner",items:[{stockSkuId:"2",quantity:2,unitCost:"10"}],
    destinations:rows.stock_shop_accounts.map(a=>({bank:a.bank,number:a.account_no})),
    payments:rows.stock_shop_accounts.map((a,i)=>({bank:a.bank,number:a.account_no,holder:a.holder,date:"2026-10-11",amount:"10",reference:"test-cloud-"+i}))};
  const args={order,files:[image("bill","receipt",[2]),image("slip1","reimbursementSlip",[3]),image("slip2","reimbursementSlip",[3])]};
  const preview=await call("stock_preview",args);
  const {token,total,refId,batchId}=await call("stock_prepare",{...args,token:preview.token,confirmed:true});
  const approval={token,total,refId,confirmed:true};
  await assert.rejects(call("stock_approve",approval),/อนุมัติ/);
  state.approverRevisions=[{type:"approver",id:"a",before:null,changedBy:"owner-1",changedAt:"2026-01-01T00:00:00.000Z",
    after:{userId:"owner-1",name:"Owner",position:"Director",documentKinds:["purchase_order","substitute_receipt","payment_voucher","goods_receipt"],startDate:"2026-01-01",endDate:""}}];
  app=await first.restartApp();
  const review=await call("stock_approve",approval);
  assert.equal(review.nextAction,"wait_for_delivery");
  await app.stop();
  app=await first.restartApp();
  const pv=review.steps.at(-2).documentNo;
  const response=await fetch(new URL("/api/workflow-documents/payment_voucher/"+pv,app.baseUrl),{headers:{cookie:"sweet_house_session="+app.ownerToken}});
  const data=await response.json();
  assert.ok(response.ok,data.error);
  assert.equal(data.transferProof.transfers.length,2);
  assert.equal(data.rawFiles.length,2);
  const {chromium}=await import("@playwright/test");
  const browser=await chromium.launch();
  try{
    const context=await browser.newContext({baseURL:app.baseUrl});
    await context.addCookies([{name:"sweet_house_session",value:app.ownerToken,url:app.baseUrl}]);
    const page=await context.newPage();
    await page.goto("/workflow-document?documentKind=payment_voucher&documentNo="+pv+"&transactionNo="+review.transactionNo);
    await page.reload();
    await page.locator("#slipInfo").filter({hasText:"test-cloud-1"}).waitFor({timeout:7000});
    assert.match(await page.locator("#slipInfo").innerText(),/Payee 1.*test-cloud-0.*Payee 2.*test-cloud-1/);
    assert.equal(await page.locator("#slipFields").isVisible(),false);
  }finally{await browser.close();}

  const delivery={refId,files:[image("arrival")],delivery:{condition:"complete",countedBy:"counted",receivedDate:"2026-10-12",counts:[{stockSkuId:"2",quantity:2}]}};
  const closed=await call("stock_receive",delivery);
  assert.equal(closed.workflowStatus,"completed");
  await app.stop();
  app=await first.restartApp();
  assert.equal((await call("stock_receive",delivery)).workflowStatus,"completed");
  assert.equal(rows.inventory_stock_movements.length,1);
  assert.equal(rows.inventory_stock_movements[0].quantity,2);
  await call("packet",{batchId});
  state.driveCredentials={
    "google-drive-config":{clientId:"fixture",clientSecret:"fixture",driveBasePath:"workflow"},
    "google-drive-token":{access_token:"fixture",refresh_token:"fixture",expiresAt:Date.now()+3600000}
  };
  for(const target of ["drive","sheet"]){
    await assert.rejects(call("stock_sync",{refId,target}),/ถามเจ้าของ/);
    const synced=await call("stock_sync",{refId,target,confirmed:true});
    assert.equal(synced.googleDrive,"synced");
    assert.equal(synced.googleSheet,target==="drive"?"not_synced":"synced");
  }
  assert.equal(rows.inventory_stock_movements.length,1);
});
