import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {chmod,mkdtemp,rm,writeFile,mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {randomBytes,createHash} from "node:crypto";
import {createRequire} from "node:module";
import {DatabaseSync} from "node:sqlite";

test("expense stdio talks to isolated API, duplicate import, draft and restricted key",{timeout:30000},async t=>{
  const root=await mkdtemp(join(tmpdir(),"expense-mcp-"));
  const key=randomBytes(32).toString("hex");
  const secret=join(root,"key");
  await writeFile(secret,key,{mode:0o600});
  const app=spawn(process.execPath,["local-server.mjs"],{env:{
    PATH:process.env.PATH,HOME:process.env.HOME,SWEET_HOUSE_PYTHON:process.env.SWEET_HOUSE_PYTHON||"",
    PORT:"0",SWEET_HOUSE_ROOT_DIR:root,SWEET_HOUSE_AUTH_MODE:"line",LINE_WORKFLOW_ENABLED:"1",
    SWEET_HOUSE_SESSION_SECRET:randomBytes(32).toString("hex"),EXPENSE_MCP_OWNER:"fixture",
    EXPENSE_MCP_HASH:createHash("sha256").update(key).digest("hex")
  },stdio:["ignore","pipe","inherit"]});
  t.after(async()=>{app.kill();await rm(root,{recursive:true,force:true})});
  let base;
  for await(const line of createInterface({input:app.stdout})){
    const m=line.match(/localhost:(\d+)\//);
    if(m){base="http://127.0.0.1:"+m[1];break}
  }
  assert.ok(base);
  const headers={"x-expense-key":key,"content-type":"application/json"};
  assert.equal((await fetch(base+"/api/expense-assistant",{method:"POST",body:"{}"})).status,401);
  assert.equal((await fetch(base+"/api/workflow-documents",{headers})).status,401);
  assert.equal((await fetch(base+"/api/expense-assistant",{method:"POST",headers,body:'{"action":"approve"}'})).status,400);
  const connect=async (write,file=null)=>{
    const c=new Client({name:"test",version:"1"});
    await c.connect(new StdioClientTransport({command:process.execPath,args:["mcp/expenses.mjs",base,...(file===null?[secret]:[])],env:{SWEET_HOUSE_MCP_WRITE:write,SWEET_HOUSE_EXPENSE_KEY_FILE:file??""}}));
    t.after(()=>c.close());
    return c;
  };
  const ro=await connect("0");
  assert.deepEqual((await ro.listTools()).tools.map(t=>t.name),["expense_templates","expense_status"]);
  assert.equal((await ro.callTool({name:"expense_templates",arguments:{}})).isError,false);
  const restricted=join(root,"restricted");
  await writeFile(restricted,"fixture-only",{mode:0o600});
  const denied=await connect("0",restricted);
  const result=await denied.callTool({name:"expense_templates",arguments:{}});
  assert.equal(result.isError,true);
  assert.match(result.content[0].text,/ปฏิเสธสิทธิ์/);
  await chmod(restricted,0o644);
  for (const [file,expected] of [[restricted,/อ่านไฟล์สิทธิ์/],["",/SWEET_HOUSE_EXPENSE_KEY_FILE/],[join(root,"missing"),/อ่านไฟล์สิทธิ์/]]) {
    const client=await connect("0",file);
    const reply=await client.callTool({name:"expense_templates",arguments:{}});
    assert.equal(reply.isError,true);
    assert.match(reply.content[0].text,expected);
    assert.ok(!reply.content[0].text.includes(root));
  }
  const c=await connect("1",secret);
  const call=async(name,args={},bad=false)=>{
    const r=await c.callTool({name,arguments:args});
    assert.equal(!!r.isError,bad,r.content[0].text);
    if(!bad)return JSON.parse(r.content[0].text);
  };
  assert.equal((await call("expense_templates")).templates.length,4);
  const path=join(root,".codex-attachments","invoice.png");
  await mkdir(join(root,".codex-attachments"));
  await writeFile(path,Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64"));
  const data={paths:[path],templateId:"director_expense_transfer",extraction:{fields:{
    accountingMonth:"2026-11",expenseDate:"2026-11-01",documentNo:"TEST-1",vendorName:"Shop",description:"Paper",requesterName:"Owner",businessPurpose:"Office"
  },lines:[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]}};
  await call("expense_import",{...data,paths:[secret]},true);
  const a=await call("expense_import",data);
  assert.equal(a.netPayment,"107.00");
  assert.equal((await call("expense_import",data)).batchId,a.batchId);
  const draft={batchId:a.batchId,revision:a.revision,documentNo:a.documentNo,confirmManual:true};
  await call("expense_create_draft",{...draft,revision:0},true);
  const b=await call("expense_create_draft",draft);
  assert.equal(b.state,"manual",JSON.stringify(b));
  assert.equal(b.steps[0].status,"draft");
  await call("expense_create_draft",draft,true);
  assert.equal((await call("expense_status",{batchId:a.batchId})).transactionNo,b.transactionNo);
});

const require=createRequire(import.meta.url);
const logic=require("../forms/local-server.logic.js");
const {buildWorkflowDocumentPayload}=require("../forms/workflow-document.logic.js");

// Isolated backend, temporary data and a random key. Never production.
async function approvalFixture(t,{role="",approve="1"}={}) {
  const root=await mkdtemp(join(tmpdir(),"expense-approve-"));
  const key=randomBytes(32).toString("hex");
  const secret=join(root,"key");
  await writeFile(secret,key,{mode:0o600});
  const app=spawn(process.execPath,["local-server.mjs"],{env:{
    PATH:process.env.PATH,HOME:process.env.HOME,SWEET_HOUSE_PYTHON:process.env.SWEET_HOUSE_PYTHON||"",
    PORT:"0",SWEET_HOUSE_ROOT_DIR:root,LINE_WORKFLOW_ENABLED:"1",
    SWEET_HOUSE_SESSION_SECRET:randomBytes(32).toString("hex"),EXPENSE_MCP_OWNER:"fixture",
    EXPENSE_MCP_HASH:createHash("sha256").update(key).digest("hex"),EXPENSE_MCP_APPROVE:approve,
    SWEET_HOUSE_AUTH_MODE:role?"mock":"line",SWEET_HOUSE_MOCK_USER_ID:"fixture",SWEET_HOUSE_MOCK_ROLE:role,
    SWEET_HOUSE_MOCK_DISPLAY_NAME:"Fixture Owner"
  },stdio:["ignore","pipe","inherit"]});
  t.after(async()=>{app.kill();await rm(root,{recursive:true,force:true})});
  let base;
  for await(const line of createInterface({input:app.stdout})){
    const m=line.match(/localhost:(\d+)\//);
    if(m){base="http://127.0.0.1:"+m[1];break}
  }
  assert.ok(base);
  const post=async body=>{
    const r=await fetch(base+"/api/expense-assistant",{method:"POST",headers:{"x-expense-key":key,"content-type":"application/json"},body:JSON.stringify(body)});
    return {status:r.status,body:await r.json()};
  };
  const connect=async env=>{
    const c=new Client({name:"test",version:"1"});
    await c.connect(new StdioClientTransport({command:process.execPath,args:["mcp/expenses.mjs",base,secret],env}));
    t.after(()=>c.close());
    return c;
  };
  const draft=async documentNo=>{
    const a=(await post({action:"import",templateId:"director_expense_transfer",extraction:{fields:{
      accountingMonth:"2026-11",expenseDate:"2026-11-01",documentNo,vendorName:"Shop",description:"Paper",requesterName:"Owner",businessPurpose:"Office"
    },lines:[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]},
      files:[{name:"invoice.png",dataBase64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}]})).body;
    const b=(await post({action:"draft",batchId:a.batchId,revision:a.revision,documentNo,confirmManual:true})).body;
    assert.equal(b.state,"manual",JSON.stringify(b));
    return {batchId:b.batchId,transactionNo:b.transactionNo,no:b.steps[0].documentNo};
  };
  const submit=no=>logic.saveExpenseSubmission({rootDir:root,payload:{requestNo:no}});
  const stored=async no=>(await logic.getSubmittedExpenseRequest(root,no)).payload;
  return {root,post,connect,draft,submit,stored};
}
const approvals=payload=>payload.statusHistory.filter(h=>h.toStatus==="approved");

test("approval is off by default on both sides and needs an approving role",{timeout:60000},async t=>{
  const off=await approvalFixture(t,{role:"owner",approve:""});
  const a=await off.draft("OFF-1");
  await off.submit(a.no);
  for (const action of ["review","approve"]) assert.equal((await off.post({action,batchId:a.batchId,documentNo:a.no})).status,404);
  assert.equal((await off.stored(a.no)).status,"pending_approval");
  const names=async env=>(await (await off.connect(env)).listTools()).tools.map(x=>x.name);
  assert.ok(!(await names({SWEET_HOUSE_MCP_WRITE:"1"})).some(n=>/approve|review/.test(n)));
  const tools=(await (await off.connect({SWEET_HOUSE_MCP_APPROVE:"1"})).listTools()).tools;
  assert.deepEqual(tools.map(x=>x.name),["expense_templates","expense_status","expense_review_document","expense_approve_document"]);
  assert.equal(tools[2].annotations.readOnlyHint,true);
  assert.equal(tools[3].annotations.destructiveHint,true);

  for (const role of ["","employee"]) {
    const f=await approvalFixture(t,{role});
    const d=await f.draft("ROLE-1");
    await f.submit(d.no);
    const review=(await f.post({action:"review",batchId:d.batchId})).body;
    assert.equal(review.canApprove,false);
    const r=await f.post({action:"approve",batchId:d.batchId,documentNo:d.no,reviewToken:review.reviewToken,netPayment:review.netPayment,confirmApproval:true});
    assert.equal(r.status,403);
    assert.equal((await f.stored(d.no)).status,"pending_approval");
  }
});

test("approval binds to the reviewed version, runs once and records MCP audit",{timeout:60000},async t=>{
  const f=await approvalFixture(t,{role:"owner"});
  const d=await f.draft("APP-1");
  const other=await f.draft("APP-2");
  const c=await f.connect({SWEET_HOUSE_MCP_APPROVE:"1"});
  const call=async(name,args)=>{
    const r=await c.callTool({name,arguments:args});
    let data; try{data=JSON.parse(r.content[0].text)}catch{data={error:r.content[0].text}}
    return {bad:!!r.isError,...data};
  };
  const review=(extra={})=>call("expense_review_document",{batchId:d.batchId,...extra});
  const approve=(r,extra={})=>call("expense_approve_document",{batchId:d.batchId,documentNo:d.no,reviewToken:r.reviewToken,netPayment:r.netPayment,confirmApproval:true,...extra});
  const pending=async()=>assert.equal((await f.stored(d.no)).status,"pending_approval");

  const draft=await review();
  assert.equal(draft.status,"draft");
  assert.equal(draft.canApprove,false);
  assert.match((await approve(draft)).error,/ส่งอนุมัติ/);
  assert.equal((await f.stored(d.no)).status,"draft");

  await f.submit(d.no);
  await f.submit(other.no);
  assert.match((await approve(draft)).error,/เปลี่ยนหลังจากที่ตรวจ/);
  const r=await review();
  assert.equal(r.documentNo,d.no);
  assert.equal(r.netPayment,"107.00");
  assert.equal(r.paymentTargetName,"Shop");
  assert.equal(r.lines[0].description,"Paper");
  assert.equal(r.evidence.length,1);
  assert.equal(r.canApprove,true);
  assert.equal((await review()).reviewToken,r.reviewToken);
  assert.match((await approve(r,{netPayment:"108.00"})).error,/ยอดที่ยืนยันไม่ตรง/);
  assert.equal((await approve(r,{confirmApproval:false})).bad,true);
  assert.equal((await f.post({action:"approve",batchId:d.batchId,documentNo:d.no,reviewToken:r.reviewToken,netPayment:r.netPayment})).status,400);
  assert.equal((await f.post({action:"approve",batchId:d.batchId,documentNo:other.no,reviewToken:r.reviewToken,netPayment:r.netPayment,confirmApproval:true})).status,404);
  assert.equal((await f.post({action:"review",batchId:"00000000-0000-4000-8000-000000000000"})).status,404);
  await pending();

  // An edit after the review, even one that keeps the total, must be reviewed again.
  const before=await f.stored(d.no);
  const file=join(f.root,before.folderPath,"data","submission.json");
  await writeFile(file,JSON.stringify({...before,paymentAccountNo:"999"}));
  assert.match((await approve(r)).error,/เปลี่ยนหลังจากที่ตรวจ/);
  await pending();

  const latest=await review();
  assert.equal(latest.paymentAccountNo,"999");
  const results=await Promise.all([approve(latest),approve(latest)]);
  assert.deepEqual(results.map(x=>[x.bad,x.status]),[[false,"approved"],[false,"approved"]],JSON.stringify(results));
  assert.deepEqual(results.map(x=>x.alreadyApproved).sort(),[false,true]);
  const saved=await f.stored(d.no);
  assert.equal(saved.approvedBy,"Fixture Owner (ผ่าน AI/MCP)");
  assert.equal(approvals(saved).length,1);
  assert.deepEqual([approvals(saved)[0].via,approvals(saved)[0].actorUserId,approvals(saved)[0].reviewToken],["mcp","fixture",latest.reviewToken]);
  assert.equal(saved.sheetSync.syncStatus,"managed_by_workflow");
  assert.equal((await approve(latest)).alreadyApproved,true);
  assert.match((await approve(latest,{reviewToken:"0".repeat(64)})).error,/อนุมัติไปแล้ว โดย Fixture Owner/);
  assert.equal((await f.stored(d.no)).updatedAt,saved.updatedAt);
  assert.equal((await f.stored(other.no)).status,"pending_approval");

  // Audit survives the next lifecycle step and the next document of the workflow uses the same gate.
  await logic.completeExpenseRequest({rootDir:f.root,requestNo:d.no,completedBy:"web"});
  assert.equal(approvals(await f.stored(d.no))[0].via,"mcp");
  const voucher=await logic.saveWorkflowDocument({rootDir:f.root,payload:buildWorkflowDocumentPayload({sequence:1,documentKind:"payment_voucher",accountingMonth:"2026-11",documentDate:"2026-11-02",
    title:"Voucher",requesterName:"Owner",payeeName:"Owner",businessPurpose:"Office",ownerUserId:"fixture",transactionNo:d.transactionNo,
    workflowTemplateId:"director_expense_transfer",workflowStepId:"step-002",lines:[{description:"Paper",quantity:"1",unitCost:"107",vatMode:"manual",vatAmount:"0"}]})});
  await logic.submitWorkflowDocument({rootDir:f.root,documentKind:"payment_voucher",documentNo:voucher.documentNo,submittedBy:"web"});
  const v=await review();
  assert.equal(v.documentNo,voucher.documentNo);
  assert.equal(v.netPayment,"107.00");
  assert.equal((await approve(v,{documentNo:v.documentNo})).status,"approved");
  const pv=(await logic.getWorkflowDocument(f.root,"payment_voucher",v.documentNo)).payload;
  assert.equal(pv.approvedBy,"Fixture Owner (ผ่าน AI/MCP)");
  assert.equal(approvals(pv)[0].via,"mcp");

  // A batch that belongs to another account stays out of reach.
  const db=new DatabaseSync(join(f.root,"data","line-workflow.sqlite"));
  const state=JSON.parse(db.prepare("SELECT data FROM workflow_state WHERE id=1").get().data);
  state.batches[other.batchId].ownerUserId="someone-else";
  db.prepare("UPDATE workflow_state SET data=? WHERE id=1").run(JSON.stringify(state));
  db.close();
  for (const action of ["review","approve"]) assert.equal((await f.post({action,batchId:other.batchId,documentNo:other.no,reviewToken:r.reviewToken,netPayment:"107.00",confirmApproval:true})).status,403);
  assert.equal((await f.stored(other.no)).status,"pending_approval");
});
