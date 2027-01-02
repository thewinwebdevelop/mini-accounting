import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {chmod,lstat,mkdtemp,readFile,readdir,rm,stat,symlink,utimes,writeFile,mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename,join} from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {randomBytes,randomUUID,createHash} from "node:crypto";
import {createRequire} from "node:module";
import {DatabaseSync} from "node:sqlite";
import {createMockProviders} from "../e2e/fixtures/mock-providers.mjs";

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
  assert.deepEqual((await ro.listTools()).tools.map(t=>t.name),["expense_templates","expense_status","expense_download_packet"]);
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
  const data={paths:[path],evidenceSteps:[[1]],templateId:"director_expense_transfer",extraction:{fields:{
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

// Isolated backend, temporary data and a random key. Never production.
async function approvalFixture(t,{role="",approve="1",google=""}={}) {
  const root=await mkdtemp(join(tmpdir(),"expense-approve-"));
  const key=randomBytes(32).toString("hex");
  const secret=join(root,"key");
  await writeFile(secret,key,{mode:0o600});
  // Google always points at loopback: a mock when the test needs one, a closed port otherwise.
  const app=spawn(process.execPath,["local-server.mjs"],{env:{
    PATH:process.env.PATH,HOME:process.env.HOME,SWEET_HOUSE_PYTHON:process.env.SWEET_HOUSE_PYTHON||"",
    GOOGLE_API_BASE_URL:google||"http://127.0.0.1:9",GOOGLE_SHEETS_API_BASE_URL:google||"http://127.0.0.1:9",GOOGLE_OAUTH_TOKEN_URL:(google||"http://127.0.0.1:9")+"/token",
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
    await c.connect(new StdioClientTransport({command:process.execPath,args:["mcp/expenses.mjs",base,secret],env:{SWEET_HOUSE_EXPENSE_PDF_DIR:join(root,"mcp-pdf"),...env}}));
    t.after(()=>c.close());
    return c;
  };
  const client=async(env={SWEET_HOUSE_MCP_WRITE:"1",SWEET_HOUSE_MCP_APPROVE:"1"})=>{
    const c=await connect(env);
    return async(name,args)=>{
      const r=await c.callTool({name,arguments:args});
      let data; try{data=JSON.parse(r.content[0].text)}catch{data={error:r.content[0].text}}
      return {bad:!!r.isError,...data};
    };
  };
  const draft=async(documentNo,{templateId="director_expense_transfer",lines,fields}={})=>{
    const a=(await post({action:"import",templateId,extraction:{fields:{
      accountingMonth:"2026-11",expenseDate:"2026-11-01",documentNo,vendorName:"Shop",description:"Paper",requesterName:"Owner",businessPurpose:"Office",...fields
    },lines:lines||[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]},
      files:[{name:"invoice.png",dataBase64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}]})).body;
    const b=(await post({action:"draft",batchId:a.batchId,revision:a.revision,documentNo,confirmManual:true})).body;
    assert.equal(b.state,"manual",JSON.stringify(b));
    return {batchId:b.batchId,transactionNo:b.transactionNo,no:b.steps[0].documentNo};
  };
  const submit=no=>logic.saveExpenseSubmission({rootDir:root,payload:{requestNo:no}});
  const stored=async no=>(await logic.getSubmittedExpenseRequest(root,no)).payload;
  return {root,base,post,connect,client,draft,submit,stored};
}
// What a reader sees on each page: text, drawing operations and images.
// File metadata such as the creation time is left out.
const pdfPages=folder=>JSON.parse(execFileSync(process.env.SWEET_HOUSE_PYTHON||"python3",["-c",`
import glob,hashlib,json,os,sys
from pypdf import PdfReader
h=lambda b:hashlib.sha256(b).hexdigest()
print(json.dumps({os.path.basename(f):[[p.extract_text(),h(p.get_contents().get_data()),sorted(h(i.data) for i in p.images)] for p in PdfReader(f).pages] for f in glob.glob(os.path.join(sys.argv[1],"*.pdf"))}))
`,folder],{encoding:"utf8",maxBuffer:1e8}));
const approvals=payload=>payload.statusHistory.filter(h=>h.toStatus==="approved");

test("each imported file keeps its evidence category on the web and in the PDF",{timeout:60000},async t=>{
  const f=await approvalFixture(t,{role:"owner"});
  const call=await f.client();
  const folder=join(f.root,".codex-attachments");
  await mkdir(folder);
  // Five different one-colour images standing in for the real evidence.
  execFileSync(process.env.SWEET_HOUSE_PYTHON||"python3",["-c",`
import sys
from PIL import Image
for i in range(5): Image.new("RGB",(60,60),(40*i,90,200-40*i)).save(f"{sys.argv[1]}/{i}.png")
`,folder]);
  const wanted=[
    ["receipt","A1","ใบเสร็จรับเงิน","A1_receipt_001.png"],
    ["otherEvidence","A6","หลักฐานประกอบอื่น","A6_other-evidence_001.png"],
    ["businessEvidence","A5","รูปสินค้า / หลักฐานการใช้งานจริง","A5_business-evidence_001.png"],
    ["vendorPaymentSlip","A3","สลิปจ่ายเงินให้ผู้ขาย","A3_vendor-payment-slip_001.png"],
    ["reimbursementSlip","A4","สลิปโอนคืนพนักงาน / หลักฐานบริษัทจ่ายตรง","A4_reimbursement-slip_001.png"]
  ];
  const evidenceTypes=wanted.map(x=>x[0]);
  const args={templateId:"director_expense_transfer",paths:wanted.map((_,i)=>join(folder,`${i}.png`)),evidenceTypes,evidenceSteps:wanted.map(()=>[1,2]),extraction:{fields:{
    accountingMonth:"2026-11",expenseDate:"2026-11-01",documentNo:"EVIDENCE-5",vendorName:"Shop",description:"Paper",requesterName:"Owner",businessPurpose:"Office"
  },lines:[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]}};

  for (const types of [undefined,evidenceTypes.slice(1),["unknown",...evidenceTypes.slice(1)]])
    assert.equal((await call("expense_import",{...args,evidenceTypes:types})).bad,true);
  const copies=await call("expense_import",{...args,paths:[args.paths[0],args.paths[0]],evidenceTypes:["receipt","otherEvidence"],evidenceSteps:[[1],[1]]});
  assert.match(copies.error,/ไฟล์เดียวกัน/);

  const a=await call("expense_import",args);
  assert.equal(a.bad,false,JSON.stringify(a));
  assert.deepEqual(a.evidence.map(x=>[x.evidenceType,x.ref,x.label]),wanted.map(x=>x.slice(0,3)));
  assert.equal((await call("expense_import",args)).batchId,a.batchId);
  assert.equal((await call("expense_import",{...args,evidenceTypes:[...evidenceTypes].reverse()})).bad,true);

  const b=await call("expense_create_draft",{batchId:a.batchId,revision:a.revision,documentNo:"EVIDENCE-5",confirmManual:true});
  assert.equal(b.bad,false,JSON.stringify(b));
  const first=await call("expense_prepare_step",{batchId:a.batchId});
  assert.equal(first.bad,false,JSON.stringify(first));
  const stored=await f.stored(first.document.documentNo);
  const packet=Object.entries(pdfPages(join(f.root,stored.folderPath,"pdf"))).find(([name])=>/audit-packet/.test(name))[1].map(p=>p[0].replace(/\s+/g," "));
  for (const [i,[key,ref,label,name]] of wanted.entries()) {
    // The web form reads evidenceFiles, the PDF reads evidence.
    assert.deepEqual(stored.evidenceFiles[key].map(x=>[x.storedName,x.originalName]),[[name,`${i}.png`]]);
    assert.deepEqual([stored.evidence[key].ref,stored.evidence[key].label,stored.evidence[key].files],[ref,label,[name]]);
    assert.deepEqual(await readFile(join(f.root,stored.folderPath,"raw",name)),await readFile(args.paths[i]));
    // The evidence page itself carries a small number with its category; no cover page comes before it.
    assert.equal(packet.filter(text=>text.includes(`แนบ ${ref}-001 · ${label} · ${first.document.documentNo}`)).length,1,`${name}\n${packet.join("\n")}`);
  }
  assert.ok(!packet.some(text=>text.includes("เอกสารแนบท้าย")));
  assert.equal(stored.rawFiles.length,5);

  // The substitute receipt has its own categories: the payment slip keeps its place.
  const second=await call("expense_approve_step",approveArgs(a.batchId,first.document));
  assert.equal(second.document?.documentKind,"substitute_receipt",JSON.stringify(second));
  const receipt=(await logic.getWorkflowTransactionDetail(f.root,b.transactionNo)).childDocuments.find(x=>x.documentNo===second.document.documentNo);
  const names=await readdir(join(receipt.pdfFiles[0].absolutePath,"..","..","raw"));
  assert.equal(names.length,5);
  assert.equal(names.filter(n=>/payment-slip/.test(n)).length,1);
  assert.equal(names.filter(n=>/other-evidence/.test(n)).length,4);
});

test("each step and its PDF hold only the files assigned to it, and later files can be added",{timeout:90000},async t=>{
  const f=await approvalFixture(t,{role:"owner"});
  const call=await f.client();
  const folder=join(f.root,".codex-attachments");
  await mkdir(folder);
  const names=["app-receipt","driver-slip","order","product","refund-slip"];
  execFileSync(process.env.SWEET_HOUSE_PYTHON||"python3",["-c",`
import sys
from PIL import Image
for i,n in enumerate(sys.argv[2:]): Image.new("RGB",(60,60),(40*i,90,200-40*i)).save(f"{sys.argv[1]}/{n}.png")
`,folder,...names]);
  const file=n=>join(folder,`${n}.png`);
  const lalamove=names.slice(0,4);
  const args={templateId:"director_expense_transfer",paths:lalamove.map(file),
    evidenceTypes:["receipt","vendorPaymentSlip","otherEvidence","businessEvidence"],evidenceSteps:[[2],[2],[2],[2]],extraction:{fields:{
      accountingMonth:"2026-11",expenseDate:"2026-11-01",documentNo:"LALA-1",vendorName:"Lalamove",description:"Delivery",requesterName:"Owner",businessPurpose:"Office"
    },lines:[{description:"Delivery",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"0"}]}};
  const importBad=async extra=>{const r=await call("expense_import",{...args,...extra});assert.equal(r.bad,true);return r.error};
  // Every file needs its step, on every import.
  await importBad({evidenceSteps:undefined});
  assert.match(await importBad({evidenceSteps:[[2]]}),/evidenceSteps/);
  for (const steps of [[],[0],[1.5]]) await importBad({evidenceSteps:[steps,[2],[2],[2]]});
  assert.match(await importBad({evidenceSteps:[[2,2],[2],[2],[2]]}),/ไม่ซ้ำกัน/);
  assert.match(await importBad({evidenceSteps:[[4],[2],[2],[2]]}),/3 ขั้น ไม่มีขั้น 4/);
  assert.match(await importBad({paths:[file("order"),file("order")],evidenceTypes:["receipt","receipt"],evidenceSteps:[[1],[2]]}),/ระบุขั้นไม่ตรงกัน/);

  const a=await call("expense_import",args);
  assert.equal(a.bad,false,JSON.stringify(a));
  assert.deepEqual(a.evidence.map(x=>[x.name,x.steps]),lalamove.map(n=>[`${n}.png`,[2]]));
  assert.deepEqual(a.evidenceByStep.map(x=>[x.step,x.documentKind,x.files.length]),[[1,"expense_request",0],[2,"substitute_receipt",4],[3,"payment_voucher",0]]);
  assert.deepEqual(a.evidenceByStep[1].files.map(x=>x.heading.slice(0,2)),["B4","B1","B4","B4"]);
  assert.equal((await call("expense_import",args)).batchId,a.batchId);
  const other=await importBad({evidenceSteps:[[1],[2],[2],[2]]});
  assert.ok(other.includes(a.batchId)&&/expense_add_evidence/.test(other),other);

  // Step 1 has no files and is still made; its PDF has no annex.
  const b=await call("expense_create_draft",{batchId:a.batchId,revision:a.revision,documentNo:"LALA-1",confirmManual:true});
  assert.equal(b.bad,false,JSON.stringify(b));
  const raw=async doc=>{
    const child=(await logic.getWorkflowTransactionDetail(f.root,b.transactionNo)).childDocuments.find(x=>x.documentNo===doc.documentNo);
    const base=join(child.pdfFiles[0].absolutePath,"..","..");
    const files=await readdir(join(base,"raw")).catch(e=>{if(e.code!=="ENOENT")throw e;return []});
    const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
    const known=Object.fromEntries(await Promise.all(names.map(async n=>[hash(await readFile(file(n))),n])));
    const stored=await Promise.all(files.map(async n=>known[hash(await readFile(join(base,"raw",n)))]));
    // One colour per file, so the pages show which originals are really in the PDFs.
    const colours=JSON.parse(execFileSync(process.env.SWEET_HOUSE_PYTHON||"python3",["-c",`
import glob,json,os,sys
from pypdf import PdfReader
want={(40*i,90,200-40*i):n for i,n in enumerate(sys.argv[2:])}
near=lambda p:next((n for c,n in want.items() if all(abs(a-b)<6 for a,b in zip(c,p))),None)
seen=set()
for f in glob.glob(os.path.join(sys.argv[1],"*.pdf")):
  for page in PdfReader(f).pages:
    for i in page.images:
      im=i.image.convert("RGB"); seen.add(near(im.getpixel((im.width//2,im.height//2))))
print(json.dumps(sorted(x for x in seen if x)))
`,join(base,"pdf"),...names],{encoding:"utf8"}));
    return {stored:stored.sort(),pdf:colours};
  };
  const only=list=>({stored:[...list].sort(),pdf:[...list].sort()});
  const first=await call("expense_prepare_step",{batchId:a.batchId});
  assert.deepEqual(first.document?.evidence,[],JSON.stringify(first));
  assert.deepEqual(await raw(first.document),only([]));

  const second=await call("expense_approve_step",approveArgs(a.batchId,first.document));
  assert.equal(second.document?.documentKind,"substitute_receipt",JSON.stringify(second));
  assert.deepEqual(await raw(second.document),only(lalamove));
  assert.deepEqual(second.document.evidence.map(x=>x.name).sort(),lalamove.map(n=>`${n}.png`).sort());
  assert.ok(second.document.evidence.every(x=>/^B[14] /.test(x.heading)));

  // The refund slip does not exist yet: the voucher waits instead of being made without it.
  const waiting=await call("expense_approve_step",approveArgs(a.batchId,second.document));
  assert.deepEqual([waiting.bad,waiting.approved.status,waiting.document,waiting.continueError,waiting.nextAction],[false,"completed",undefined,undefined,"prepare_step"],JSON.stringify(waiting));
  assert.match(waiting.nextStep,/ขั้น 3 .*expense_add_evidence/);
  const slip={batchId:a.batchId,paths:[file("refund-slip")],evidenceTypes:["reimbursementSlip"],evidenceSteps:[[3]]};
  // A step that already has a document takes no more files, and nothing is stored.
  assert.match((await call("expense_add_evidence",{...slip,evidenceSteps:[[2,3]]})).error,/ขั้น 2 มีเอกสารแล้ว/);
  assert.match((await call("expense_add_evidence",{...slip,evidenceSteps:[[9]]})).error,/ไม่มีขั้น 9/);
  assert.equal((await call("expense_status",{batchId:a.batchId})).evidence.length,4);
  const added=await call("expense_add_evidence",slip);
  assert.equal(added.bad,false,JSON.stringify(added));
  assert.deepEqual(added.evidenceByStep[2].files,[{name:"refund-slip.png",heading:"A4 สลิปโอนคืนพนักงาน / หลักฐานบริษัทจ่ายตรง"}]);
  assert.equal(added.nextStep,"เตรียมเอกสารขั้นปัจจุบัน แล้วส่ง PDF ให้เจ้าของตรวจ");
  assert.equal((await call("expense_add_evidence",slip)).revision,added.revision);
  const third=await call("expense_prepare_step",{batchId:a.batchId});
  assert.equal(third.document?.documentKind,"payment_voucher",JSON.stringify(third));
  assert.deepEqual(await raw(third.document),only(["refund-slip"]));
  // No tax invoice in this batch: the voucher must not claim one, and it names its preparer.
  const voucherText=async(transactionNo,doc)=>{
    const child=(await logic.getWorkflowTransactionDetail(f.root,transactionNo)).childDocuments.find(x=>x.documentNo===doc.documentNo);
    return Object.values(pdfPages(join(child.pdfFiles[0].absolutePath,".."))).flat().map(([text])=>text).join("\n");
  };
  const plain=await voucherText(b.transactionNo,third.document);
  assert.match(plain,/ผู้ขาย\/ผู้ให้บริการ/);
  assert.doesNotMatch(plain,/ผู้ขายตามใบกำกับภาษี/);
  assert.match(plain,/\(Owner\)/);

  // The tax invoice is filed under step 1 only, and the voucher still knows about it.
  const taxed=await call("expense_import",{...args,paths:[file("order"),file("refund-slip")],evidenceTypes:["fullTaxInvoice","reimbursementSlip"],evidenceSteps:[[1,2],[3]],
    extraction:{...args.extraction,fields:{...args.extraction.fields,documentNo:"LALA-TAX"}}});
  assert.equal(taxed.bad,false,JSON.stringify(taxed));
  const taxedDraft=await call("expense_create_draft",{batchId:taxed.batchId,revision:taxed.revision,documentNo:"LALA-TAX",confirmManual:true});
  let step=await call("expense_prepare_step",{batchId:taxed.batchId});
  for (const kind of ["substitute_receipt","payment_voucher"]) {
    step=await call("expense_approve_step",approveArgs(taxed.batchId,step.document));
    assert.equal(step.document?.documentKind,kind,JSON.stringify(step));
  }
  assert.match(await voucherText(taxedDraft.transactionNo,step.document),/ผู้ขายตามใบกำกับภาษี/);
  // A correction keeps what the voucher knows about the tax invoice.
  const fixed=await call("expense_revise_step",{batchId:taxed.batchId,documentNo:step.document.documentNo,reviewToken:step.document.reviewToken,reason:"ชื่อผู้เบิกผิด",changes:{requesterName:"Owner Two"}});
  assert.equal(fixed.bad,false,JSON.stringify(fixed));
  const corrected=await voucherText(taxedDraft.transactionNo,fixed.document);
  assert.match(corrected,/ผู้ขายตามใบกำกับภาษี/);
  assert.match(corrected,/\(Owner Two\)/);
  assert.deepEqual(third.document.evidence,added.evidenceByStep[2].files);
  const done=await call("expense_approve_step",approveArgs(a.batchId,third.document));
  assert.equal(done.workflowStatus,"completed",JSON.stringify(done));
  assert.match((await call("expense_add_evidence",slip)).error,/ปิดแล้ว/);
});

test("a wrong step can be corrected, a substitute receipt needs a file and older imports still work",{timeout:90000},async t=>{
  const f=await approvalFixture(t,{role:"owner"});
  const image="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const photo=n=>Buffer.concat([Buffer.from(image,"base64"),Buffer.from([n])]).toString("base64");
  const item=(name,data,evidenceSteps,evidenceType="receipt")=>({name,dataBase64:data,evidenceType,evidenceSteps});
  const steps=r=>r.evidence.map(x=>x.steps);
  const ask=async(body,status=200)=>{const r=await f.post(body);assert.equal(r.status,status,JSON.stringify(r.body));return r.body};

  // Imported without steps, as by an older client: on every step, shown as such.
  const old=await f.draft("OLD-1");
  const before=await ask({action:"status",batchId:old.batchId});
  assert.deepEqual(steps(before),[[1,2,3]]);
  // Step 1 has its document, so the file stays there; the rest follows the correction.
  const moved=await ask({action:"evidence",batchId:old.batchId,files:[item("again.png",image,[2])]});
  assert.deepEqual([moved.evidence.length,steps(moved)],[1,[[1,2]]]);
  await ask({action:"evidence",batchId:old.batchId,files:[item("again.png",image,[2],"otherEvidence")]},409);

  const extraction={fields:{accountingMonth:"2026-11",expenseDate:"2026-11-01",documentNo:"FIX-1",vendorName:"Shop",description:"Paper",requesterName:"Owner",businessPurpose:"Office"},
    lines:[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]};
  const start={action:"import",templateId:"director_expense_transfer",extraction};
  await ask({...start,files:[item("a.png",photo(1),[1]),{name:"b.png",dataBase64:photo(2)}]},400);
  const a=await ask({...start,files:[item("a.png",photo(1),[2])]});
  const batchId=a.batchId;
  await ask({action:"evidence",batchId,files:[{name:"b.png",dataBase64:photo(2)}]},400);
  // Before the draft the same file simply moves, and the older revision is refused.
  const fixed=await ask({action:"evidence",batchId,files:[item("a.png",photo(1),[1],"fullTaxInvoice")]});
  assert.deepEqual([steps(fixed),fixed.evidence[0].evidenceType],[[[1]],"fullTaxInvoice"]);
  await ask({action:"draft",batchId,revision:a.revision,documentNo:"FIX-1",confirmManual:true},409);
  await ask({action:"draft",batchId,revision:fixed.revision,documentNo:"FIX-1",confirmManual:true});
  const first=(await ask({action:"prepare",batchId})).document;
  const waiting=await ask({action:"approve",...approveArgs(batchId,first)});
  assert.match(waiting.nextStep,/อย่างน้อย 1 ไฟล์/);
  // Refused before a number is taken.
  assert.match((await ask({action:"prepare",batchId},409)).error,/ใบรับรองแทนใบเสร็จต้องมีหลักฐาน/);
  assert.equal((await ask({action:"status",batchId})).currentStep.status,"not_started");
  // A file added while the step is being prepared is on it or refused, never lost.
  const [add,made]=await Promise.all([f.post({action:"evidence",batchId,files:[item("b.png",photo(2),[2,3])]}),f.post({action:"prepare",batchId})]);
  assert.equal(add.status,200,JSON.stringify(add.body));
  const second=made.status===200 ? made.body : await ask({action:"prepare",batchId});
  assert.deepEqual(second.document.evidence.map(x=>x.name),["b.png"]);
  // Deliberately on two steps: the voucher is prepared right away with the same file.
  const third=await ask({action:"approve",...approveArgs(batchId,second.document)});
  assert.deepEqual([third.document?.documentKind,third.document?.evidence.map(x=>x.name)],["payment_voucher",["b.png"]],JSON.stringify(third));
});

test("approval is off by default on both sides and needs an approving role",{timeout:60000},async t=>{
  const off=await approvalFixture(t,{role:"owner",approve:""});
  const a=await off.draft("OFF-1");
  await off.submit(a.no);
  for (const action of ["review","approve","revise","complete","sync_sheet","sync_drive"]) assert.equal((await off.post({action,batchId:a.batchId,documentNo:a.no})).status,404);
  assert.equal((await off.stored(a.no)).status,"pending_approval");
  const names=async env=>(await (await off.connect(env)).listTools()).tools.map(x=>x.name);
  assert.ok(!(await names({SWEET_HOUSE_MCP_WRITE:"1"})).some(n=>/approve|review|revise|complete|sync/.test(n)));
  const tools=(await (await off.connect({SWEET_HOUSE_MCP_APPROVE:"1"})).listTools()).tools;
  assert.deepEqual(tools.map(x=>x.name),["expense_templates","expense_status","expense_download_packet","expense_review_document","expense_approve_step","expense_revise_step","expense_complete_workflow","expense_sync_sheet","expense_sync_drive"]);
  assert.ok(tools.slice(0,4).every(x=>x.annotations.readOnlyHint));
  assert.ok(tools.slice(4).every(x=>x.annotations.destructiveHint));

  for (const role of ["","employee"]) {
    const f=await approvalFixture(t,{role});
    const d=await f.draft("ROLE-1");
    await f.submit(d.no);
    const review=(await f.post({action:"review",batchId:d.batchId})).body.document;
    assert.equal(review.canApprove,false);
    const target={batchId:d.batchId,documentNo:d.no,reviewToken:review.reviewToken};
    for (const body of [{action:"approve",netPayment:review.netPayment,confirmApproval:true},{action:"revise",reason:"x",changes:{title:"x"}},{action:"complete"},{action:"sync_sheet",confirmSync:true},{action:"sync_drive",confirmSync:true}])
      assert.equal((await f.post({...target,...body})).status,403,body.action);
    assert.equal((await f.stored(d.no)).status,"pending_approval");
  }
});

test("MCP approves only for a named approver and stores the real name",{timeout:60000},async t=>{
  const {createDocumentApprovers}=require("../forms/document-approver.logic.js");
  const f=await approvalFixture(t,{role:"owner"});
  const d=await f.draft("NAMED-1");
  await f.submit(d.no);
  const call=await f.client({SWEET_HOUSE_MCP_APPROVE:"1"});
  const user=userId=>({userId,displayName:userId,status:"active",role:"owner"});
  const approvers=createDocumentApprovers({rootDir:f.root,directory:{listUsers:()=>[],listPositions:()=>[],getUser:user}});
  const add=(revision,userId,name)=>approvers.saveApprover(user("fixture"),{revision,approver:{userId,name,position:"Test position",documentKinds:["expense_request"],startDate:"2026-01-01",endDate:""}});
  const review=async()=>(await call("expense_review_document",{batchId:d.batchId})).document;
  const approve=r=>call("expense_approve_step",{batchId:d.batchId,documentNo:d.no,reviewToken:r.reviewToken,netPayment:r.netPayment,confirmApproval:true});

  await add(0,"mock-other-approver","Other Person");
  const blocked=await review();
  assert.equal(blocked.canApprove,false);
  assert.match(blocked.approvalBlocked,/ไม่ใช่ผู้มีสิทธิ์อนุมัติ/);
  assert.match((await approve(blocked)).error,/ปฏิเสธสิทธิ์/);
  assert.equal((await f.stored(d.no)).status,"pending_approval");

  await add(1,"fixture","Real Name");
  const allowed=await review();
  assert.equal(allowed.canApprove,true);
  assert.equal((await approve(allowed)).approved.status,"completed");
  const saved=await f.stored(d.no);
  assert.deepEqual([saved.approvedBy,saved.approverSnapshot],["Fixture Owner (ผ่าน AI/MCP)",{userId:"fixture",name:"Real Name",position:"Test position"}]);
});

test("MCP asks the named approver of every step, including the cash and payee documents",{timeout:120000},async t=>{
  const {createDocumentApprovers}=require("../forms/document-approver.logic.js");
  const f=await approvalFixture(t,{role:"owner"});
  const d=await f.draft("NAMED-ALL",{templateId:"outsource_expense_cash"});
  const user=userId=>({userId,displayName:userId,status:"active",role:"owner"});
  const approvers=createDocumentApprovers({rootDir:f.root,directory:{listUsers:()=>[],listPositions:()=>[],getUser:user}});
  // One entry per account, moved to the kind of the current step.
  const save=async approver=>{
    const state=await approvers.read(user("fixture"));
    return approvers.saveApprover(user("fixture"),{revision:state.revision,id:state.approvers.find(x=>x.userId===approver.userId)?.id,approver});
  };
  const ok=async body=>{const r=await f.post({batchId:d.batchId,...body});assert.equal(r.status,200,JSON.stringify(r.body));return r.body};
  const kinds=[];
  let prepared=await ok({action:"prepare"});
  for(let step=0;step<5;step++){
    const r=prepared.document;
    const {documentKind}=r;
    const named=(userId,name)=>({userId,name,position:"Test position",documentKinds:[documentKind],startDate:"2026-01-01",endDate:""});
    const approval={action:"approve",batchId:d.batchId,documentNo:r.documentNo,reviewToken:r.reviewToken,netPayment:r.netPayment,confirmApproval:true};
    assert.equal(r.canApprove,true,`${documentKind}: the role decides while nobody is named`);
    await save(named("mock-other-approver","Other Person"));
    assert.equal((await ok({action:"review"})).document.canApprove,false,documentKind);
    assert.equal((await f.post(approval)).status,403,documentKind);
    await save(named("fixture","Real Name"));
    await ok(approval);
    const saved=documentKind==="expense_request" ? await f.stored(r.documentNo)
      : documentKind==="substitute_receipt" ? (await logic.getSubmittedSubstituteReceipt(f.root,r.documentNo)).payload
      : (await logic.getWorkflowDocument(f.root,documentKind,r.documentNo)).payload;
    assert.deepEqual([saved.status,saved.approverSnapshot?.name],["completed","Real Name"],documentKind);
    kinds.push(documentKind);
    if(step<4) prepared=await ok({action:"prepare"});
  }
  assert.deepEqual(kinds,["expense_request","cash_spend_declaration","substitute_receipt","payment_voucher","payee_acknowledgement"]);
});

test("approval binds to the reviewed version, runs once and records MCP audit",{timeout:60000},async t=>{
  const f=await approvalFixture(t,{role:"owner"});
  const d=await f.draft("APP-1");
  const other=await f.draft("APP-2");
  const call=await f.client({SWEET_HOUSE_MCP_APPROVE:"1"});
  const review=async(extra={})=>(await call("expense_review_document",{batchId:d.batchId,...extra})).document;
  const approve=(r,extra={})=>call("expense_approve_step",{batchId:d.batchId,documentNo:d.no,reviewToken:r.reviewToken,netPayment:r.netPayment,confirmApproval:true,...extra});
  const pending=async()=>assert.equal((await f.stored(d.no)).status,"pending_approval");

  const draft=await review();
  assert.equal(draft.status,"draft");
  assert.equal(draft.canApprove,false);
  assert.match((await approve(draft)).error,/รออนุมัติ/);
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

  // So must a PDF that is no longer the file the owner read, or no PDF at all.
  const seen=await review();
  assert.equal(seen.paymentAccountNo,"999");
  const pdf=join(f.root,before.folderPath,"pdf",seen.pdfFiles[0].fileName);
  const bytes=await readFile(pdf);
  assert.deepEqual(await readFile(seen.pdfFiles[0].path),bytes);
  await writeFile(pdf,Buffer.concat([bytes,Buffer.from("\n%changed")]));
  assert.match((await approve(seen)).error,/เปลี่ยนหลังจากที่ตรวจ/);
  assert.equal((await f.post({action:"pdf",batchId:d.batchId,documentNo:d.no,...seen.pdfFiles[0]})).status,409);
  const folder=join(f.root,before.folderPath,"pdf");
  const kept=await Promise.all(seen.pdfFiles.map(async x=>[join(folder,x.fileName),await readFile(join(folder,x.fileName))]));
  for (const [file] of kept) await rm(file);
  const without=await review();
  assert.equal(without.canApprove,false);
  assert.match((await approve(without)).error,/ยังไม่มี PDF/);
  for (const [file,content] of kept) await writeFile(file,content);
  await writeFile(pdf,bytes);
  await pending();

  const latest=await review();
  const results=await Promise.all([approve(latest),approve(latest)]);
  // Either request may arrive first.
  assert.deepEqual(results.map(x=>[x.bad,x.approved?.status,x.approved?.alreadyApproved]).sort((a,b)=>a[2]-b[2]),[[false,"completed",false],[false,"completed",true]],JSON.stringify(results));
  // Both answers continue with the same next document.
  assert.equal(results[0].document.documentKind,"substitute_receipt");
  assert.equal(results[0].document.documentNo,results[1].document.documentNo);
  assert.equal(results[0].nextAction,"ask_owner_approval");
  const saved=await f.stored(d.no);
  assert.equal(saved.approvedBy,"Fixture Owner (ผ่าน AI/MCP)");
  assert.equal(approvals(saved).length,1);
  assert.deepEqual([approvals(saved)[0].via,approvals(saved)[0].actorUserId,approvals(saved)[0].reviewToken],["mcp","fixture",latest.reviewToken]);
  assert.equal(saved.sheetSync.syncStatus,"managed_by_workflow");
  assert.equal((await approve(latest)).approved.alreadyApproved,true);
  assert.match((await approve(latest,{reviewToken:"0".repeat(64)})).error,/อนุมัติไปแล้ว โดย Fixture Owner/);
  assert.equal((await f.stored(d.no)).updatedAt,saved.updatedAt);
  assert.equal((await f.stored(other.no)).status,"pending_approval");

  // A batch that belongs to another account stays out of reach.
  const db=new DatabaseSync(join(f.root,"data","line-workflow.sqlite"));
  const state=JSON.parse(db.prepare("SELECT data FROM workflow_state WHERE id=1").get().data);
  state.batches[other.batchId].ownerUserId="someone-else";
  db.prepare("UPDATE workflow_state SET data=? WHERE id=1").run(JSON.stringify(state));
  db.close();
  for (const action of ["status","prepare","pdf","review","approve","revise","complete","sync_sheet","sync_drive"]) assert.equal((await f.post({action,batchId:other.batchId,documentNo:other.no,reviewToken:r.reviewToken,netPayment:"107.00",confirmApproval:true})).status,403);
  assert.equal((await f.stored(other.no)).status,"pending_approval");
});

const approveArgs=(batchId,doc)=>({batchId,documentNo:doc.documentNo,reviewToken:doc.reviewToken,netPayment:doc.netPayment,confirmApproval:true});

test("the template list lets the owner choose: complete, active only, read-only and no default",{timeout:60000},async t=>{
  const f=await approvalFixture(t,{role:"owner",approve:""});
  const login=await fetch(f.base+"/api/auth/mock-session",{method:"POST",headers:{origin:f.base}});
  const cookie=login.headers.get("set-cookie").split(";")[0];
  const web=async path=>(await fetch(f.base+path,{headers:{cookie}})).json();
  const call=await f.client({});
  const list=async()=>{const r=await call("expense_templates",{});assert.equal(r.bad,false,JSON.stringify(r));return r};
  const labels=Object.fromEntries((await web("/api/workflow-document-types")).documentTypes.map(d=>[d.documentKind,d.label]));
  const covers=async()=>{
    const shown=await list();
    const onWeb=(await web("/api/workflow-templates")).templates.filter(x=>x.active!==false);
    assert.deepEqual([...shown.templates,...shown.webOnlyTemplates].map(x=>x.name).sort(),onWeb.map(x=>x.name).sort());
    for (const x of shown.templates) {
      const w=onWeb.find(y=>y.templateId===x.templateId);
      assert.deepEqual([x.name,x.description,x.stepCount],[w.name,w.description,w.documentSteps.length]);
      assert.deepEqual(x.documentSteps.map(s=>[s.step,s.documentKind,s.documentName]),w.documentSteps.map((s,i)=>[i+1,s.documentKind,labels[s.documentKind]]));
    }
    return shown;
  };
  const first=await covers();
  assert.equal(first.templates.length,4);
  assert.equal(first.webOnlyTemplates.length,2);
  assert.ok(first.webOnlyTemplates.every(x=>/สต็อก/.test(x.reason) && !x.templateId));

  // Every listed input is really needed, and the listed ones are enough.
  const full={accountingMonth:"2026-11",expenseDate:"2026-11-01",vendorName:"Shop",requesterName:"Owner",businessPurpose:"Office"};
  const lines=[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"0"}];
  const files=[{name:"invoice.png",dataBase64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}];
  const start=(templateId,documentNo,change=x=>x)=>f.post(change({action:"import",templateId,files,extraction:{fields:{...full,documentNo},lines}}));
  const ready=r=>r.status===200 && !r.body.errors.length;
  for (const x of first.templates) {
    const ok=await start(x.templateId,`OK-${x.templateId}`);
    assert.ok(ready(ok),JSON.stringify(ok));
    assert.deepEqual([ok.body.templateId,ok.body.templateName],[x.templateId,x.name]);
    for (const {field} of x.requiredInputs) {
      const missing=await start(x.templateId,`NO-${field}-${x.templateId}`,b=>{
        if (field==="paths") b.files=[];
        else if (field==="lines") b.extraction.lines=[];
        else b.extraction.fields[field]="";
        return b;
      });
      assert.ok(!ready(missing),`${x.templateId} ${field}`);
    }
  }

  // Nothing is chosen for the owner, and an imported invoice keeps its template.
  for (const id of [undefined,"","unknown","stock_no_tax_invoice_company_bank"]) assert.equal((await start(id,"NONE")).status,400);
  assert.equal((await start("director_expense_cash","OK-director_expense_transfer")).status,409);
  const writer=await f.client({SWEET_HOUSE_MCP_WRITE:"1"});
  assert.equal((await writer("expense_import",{paths:["/x.pdf"],evidenceSteps:[[1]],extraction:{fields:{...full,documentNo:"NONE",description:""},lines}})).bad,true);

  // The list is read fresh every time: a closed template disappears and cannot start.
  const save=async template=>logic.saveWorkflowTemplate({rootDir:f.root,template});
  const cash=(await logic.listWorkflowTemplates(f.root)).find(x=>x.templateId==="director_expense_cash");
  await save({...cash,active:false});
  await save({templateId:"custom_flow",name:"แบบที่ตั้งเอง",active:true,documentSteps:[{documentKind:"payment_voucher"}]});
  const later=await covers();
  assert.ok(!later.templates.some(x=>x.templateId===cash.templateId));
  assert.match(later.webOnlyTemplates.find(x=>x.name==="แบบที่ตั้งเอง").reason,/ยังไม่รองรับ/);
  assert.equal((await start(cash.templateId,"CLOSED")).status,400);
});

test("every expense template runs step by step to completion without touching Google",{timeout:240000,concurrency:4},async t=>{
  const kinds={
    director_expense_transfer:["expense_request","substitute_receipt","payment_voucher"],
    director_expense_cash:["expense_request","cash_spend_declaration","substitute_receipt","payment_voucher"],
    outsource_expense_cash:["expense_request","cash_spend_declaration","substitute_receipt","payment_voucher","payee_acknowledgement"],
    outsource_expense_transfer:["expense_request","substitute_receipt","payment_voucher","payee_acknowledgement"]
  };
  // Separate backends, so the templates can run side by side.
  await Promise.all(Object.entries(kinds).map(([templateId,expected])=>t.test(templateId,async t=>{
    const google=await createMockProviders();
    t.after(()=>google.stop());
    const f=await approvalFixture(t,{role:"owner",google:google.baseUrls.google});
    // Even a template that asks for Drive on completion must wait for the owner's answer.
    const template=(await logic.listWorkflowTemplates(f.root)).find(x=>x.templateId===templateId);
    await logic.saveWorkflowTemplate({rootDir:f.root,template:{...template,syncGoogleDrive:true}});
    const company={legalName:"หจก. ทดสอบ เชียงใหม่",taxId:"0503500000001",branch:"สำนักงานใหญ่",address:"1 ถนนทดสอบ ตำบลศรีภูมิ เชียงใหม่ 50200"};
    await mkdir(join(f.root,"config"),{recursive:true});
    await writeFile(join(f.root,"config","company-settings.json"),JSON.stringify(company));
    const login=await fetch(f.base+"/api/auth/mock-session",{method:"POST",headers:{origin:f.base}});
    const cookie=login.headers.get("set-cookie").split(";")[0];
    const call=await f.client();
    const d=await f.draft(`LOOP-${templateId}`,{templateId,
      fields:{vendorName:"ร้านกระดาษตัวอย่าง",description:"ซื้อกระดาษสำนักงาน",requesterName:"ผู้เบิก ตัวอย่าง",businessPurpose:"ใช้ในสำนักงาน"},
      lines:[{description:"กระดาษ A4 ชนิดหนา",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]});
    const start=await call("expense_status",{batchId:d.batchId});
    assert.equal(start.nextAction,"prepare_step");
    assert.equal(start.currentStep.documentNo,d.no);
    let answer=await call("expense_prepare_step",{batchId:d.batchId});
    const numbers=[];
    for (const [i,kind] of expected.entries()) {
      const doc=answer.document;
      assert.equal(answer.bad,false,JSON.stringify(answer));
      assert.deepEqual([doc.documentKind,doc.status,doc.step,doc.totalSteps,doc.canApprove,doc.netPayment,answer.nextAction],
        [kind,"pending_approval",i+1,expected.length,true,"107.00","ask_owner_approval"],JSON.stringify(answer));
      // Nothing is set up here: a single bill still goes on, and says what will be blank.
      const unset={expense_request:[/ผู้ตรวจเอกสารบัญชี/,/บัญชีรับเงิน/],payment_voucher:[/ผู้จ่ายเงิน/]}[kind] || [];
      assert.equal(doc.warnings?.length || 0,unset.length,JSON.stringify(doc.warnings));
      unset.forEach((pattern,at)=>assert.match(doc.warnings[at],pattern));
      assert.equal(doc.pdfFiles.filter(x=>x.sendToOwner).length,1);
      for (const pdf of doc.pdfFiles) {
        const bytes=await readFile(pdf.path);
        assert.equal(bytes.subarray(0,5).toString(),"%PDF-");
        assert.equal(createHash("sha256").update(bytes).digest("hex"),pdf.sha256);
        assert.equal((await stat(pdf.path)).mode&0o777,0o600);
        assert.ok(pdf.path.includes(doc.documentNo));
      }
      numbers.push(doc.documentNo);
      // The owner reads the system's own PDF: the file the web page opens, drawn by the system's generator.
      const child=async()=>(await logic.getWorkflowTransactionDetail(f.root,d.transactionNo)).childDocuments.find(x=>x.documentNo===doc.documentNo);
      const before=await child();
      assert.deepEqual(before.pdfFiles.map(x=>x.name).sort(),doc.pdfFiles.map(x=>x.fileName).sort());
      const seen=join(f.root,"seen",doc.documentNo);
      await mkdir(seen,{recursive:true});
      for (const pdf of doc.pdfFiles) {
        const web=await fetch(new URL(before.pdfFiles.find(x=>x.name===pdf.fileName).url,f.base),{headers:{cookie}});
        assert.equal(web.status,200);
        const bytes=await readFile(pdf.path);
        assert.deepEqual(Buffer.from(await web.arrayBuffer()),bytes);
        await writeFile(join(seen,pdf.fileName),bytes);
      }
      const folder=join(before.pdfFiles[0].absolutePath,"..","..");
      const reviewed=pdfPages(seen);
      const light=!["expense_request","substitute_receipt"].includes(kind);
      const direct=join(f.root,"direct",doc.documentNo);
      const payloadFile=join(folder,"data",light?"workflow-document.json":kind==="expense_request"?"submission.json":"substitute-receipt.json");
      execFileSync(process.env.SWEET_HOUSE_PYTHON||"python3",[light?"scripts/generate_workflow_document_pdf.py":"scripts/generate_expense_pdfs.py","--payload",payloadFile,"--output-dir",direct,...(light?[]:["--raw-dir",join(folder,"raw")])]);
      const drawn=pdfPages(direct);
      assert.ok(Object.keys(drawn).length);
      for (const [name,pages] of Object.entries(drawn)) assert.deepEqual(reviewed[name],pages,name);
      for (const [name,pages] of Object.entries(reviewed)) {
        const words=pages[0][0];
        for (const part of [company.taxId,doc.documentNo,...(kind==="expense_request"&&!/audit-packet/.test(name)?["2026-11-01"]:[])]) assert.ok(words.includes(part),`${name} shows ${part}`);
      }
      // Reading it again for the owner moves nothing.
      assert.equal((await call("expense_review_document",{batchId:d.batchId})).document.reviewToken,doc.reviewToken);
      assert.deepEqual([(await child()).status,(await child()).updatedAt,google.requests.length],["pending_approval",before.updatedAt,0]);
      // Nothing moves on without the owner: completing early is refused and preparing again returns the same version.
      assert.match((await call("expense_complete_workflow",{batchId:d.batchId})).error,/ยังไม่เสร็จสิ้นทุกขั้นตอน/);
      const again=await call("expense_prepare_step",{batchId:d.batchId});
      assert.deepEqual([again.document.documentNo,again.document.reviewToken],[doc.documentNo,doc.reviewToken]);
      answer=await call("expense_approve_step",approveArgs(d.batchId,doc));
      assert.equal(answer.continueError,undefined,answer.continueError);
      assert.equal(answer.approved.status,"completed");
      // Completing renders the file again. The approval date fills its blank, and everything else stays as reviewed.
      const today=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Bangkok"}).format(new Date());
      const approved=pdfPages(join(folder,"pdf"));
      assert.deepEqual(Object.keys(approved),Object.keys(reviewed));
      let dated=0;
      for (const [name,pages] of Object.entries(approved)) for (const [n,[text,...rest]] of pages.entries()) {
        const undated=text.replace(/(ลงชื่อผู้อนุมัติ\n *วันที่ )(\S+)/g,(all,label,day)=>{ assert.equal(day,today); return `${label}........../........../..........`; });
        assert.equal(undated,reviewed[name][n][0],name);
        if (undated===text) assert.deepEqual(rest,reviewed[name][n].slice(1),name);
        else dated++;
      }
      if (kind==="expense_request") assert.ok(dated>0);
    }
    assert.equal(answer.document,undefined);
    assert.equal(answer.workflowStatus,"completed");
    assert.equal(answer.nextAction,"ask_sync");
    assert.match(answer.nextStep,/Google Sheet และ Google Drive/);
    assert.deepEqual([answer.googleSheet,answer.googleDrive],["not_synced","not_synced"]);
    const tx=await logic.getWorkflowTransactionDetail(f.root,d.transactionNo);
    assert.equal(tx.completedBy,"Fixture Owner (ผ่าน AI/MCP)");
    assert.deepEqual(tx.childDocuments.map(x=>x.documentNo).sort(),numbers.sort());
    assert.ok(tx.childDocuments.every(x=>x.status==="completed"));
    assert.equal((await call("expense_complete_workflow",{batchId:d.batchId})).completedAt,tx.completedAt);
    assert.equal(google.requests.length,0,"no step or completion may call Google");
    assert.ok(!(await readdir(f.root)).includes("stock"));

    // Each sync is its own command and needs its own answer.
    for (const action of ["sync_sheet","sync_drive"]) assert.equal((await f.post({action,batchId:d.batchId})).status,400);
    assert.equal(google.requests.length,0);
    await writeFile(join(f.root,"config","google-drive-config.json"),JSON.stringify({clientId:"fixture",clientSecret:"fixture"}));
    await writeFile(join(f.root,"config","google-drive-token.json"),JSON.stringify({access_token:"fixture",refresh_token:"fixture",expiresAt:Date.now()+3600000}));
    const sync=name=>call(name,{batchId:d.batchId,confirmSync:true});
    const sheets=()=>google.requests.filter(r=>r.path.startsWith("/v4/spreadsheets"));
    const uploads=()=>google.requests.filter(r=>r.path.startsWith("/upload"));
    const [first,second]=templateId.endsWith("cash")?["sheet","drive"]:["drive","sheet"];
    const one=await sync("expense_sync_"+first);
    assert.equal(one.bad,false,JSON.stringify([one,google.requests.slice(-3)]));
    assert.equal(one.nextAction,"ask_sync");
    assert.deepEqual([one.googleSheet,one.googleDrive],first==="sheet"?["synced","not_synced"]:["not_synced","synced"]);
    assert.deepEqual([sheets().length>0,uploads().length>0],[first==="sheet",first==="drive"],"one answer syncs one destination");
    const two=await sync("expense_sync_"+second);
    assert.equal(two.bad,false,JSON.stringify([two,google.requests.slice(-3)]));
    assert.deepEqual([two.googleSheet,two.googleDrive,two.nextAction],["synced","synced","done"]);
    const count=uploads().length;
    assert.ok(count);
    await sync("expense_sync_drive");
    assert.equal(uploads().length,count,"a repeated Drive sync uploads nothing");
  })));
});

test("a refused step is edited under the same number, reviewed again and carried forward",{timeout:120000},async t=>{
  const f=await approvalFixture(t,{role:"accounting"});
  const d=await f.draft("REV-1",{templateId:"director_expense_cash"});
  const call=await f.client();
  const first=(await call("expense_prepare_step",{batchId:d.batchId})).document;
  assert.match((await call("expense_prepare_step",{batchId:d.batchId,changes:{title:"New"}})).error,/ถูกสร้างแล้ว/);
  const edit={batchId:d.batchId,documentNo:d.no,reviewToken:first.reviewToken,reason:"ยอดและผู้ขายผิด",
    changes:{payeeName:"Real Shop",businessPurpose:"Event",lines:[{description:"Paper A4",quantity:"2",unitCost:"100",vatAmount:"14"}]}};
  assert.match((await call("expense_revise_step",{...edit,changes:{paymentChannel:"cash"}})).error,/ไม่มีช่อง/);
  assert.equal((await call("expense_revise_step",{...edit,changes:{}})).bad,true);
  assert.equal((await call("expense_revise_step",{...edit,changes:{status:"approved"}})).bad,true);
  assert.equal((await f.post({...edit,action:"revise",changes:{status:"approved"}})).status,400);
  assert.equal((await f.stored(d.no)).status,"pending_approval");

  const revised=await call("expense_revise_step",edit);
  assert.equal(revised.bad,false,JSON.stringify(revised));
  const doc=revised.document;
  assert.deepEqual([doc.documentNo,doc.status,doc.netPayment,doc.paymentTargetName,doc.canApprove],[d.no,"pending_approval","214.00","Real Shop",true]);
  assert.notEqual(doc.pdfFiles[0].sha256,first.pdfFiles[0].sha256);
  assert.notEqual(doc.pdfFiles[0].path,first.pdfFiles[0].path);
  // Repeating the same edit changes nothing, and the old approval no longer counts.
  assert.equal((await call("expense_revise_step",edit)).document.reviewToken,doc.reviewToken);
  assert.match((await call("expense_approve_step",approveArgs(d.batchId,first))).error,/เปลี่ยนหลังจากที่ตรวจ/);
  const stored=await f.stored(d.no);
  const refusals=stored.statusHistory.filter(h=>h.toStatus==="draft");
  assert.equal(refusals.length,1);
  assert.deepEqual([refusals[0].via,refusals[0].actorUserId,refusals[0].reason],["mcp","fixture","ยอดและผู้ขายผิด"]);

  // A document refused on the web continues through the same edit.
  await logic.rejectExpenseRequest({rootDir:f.root,requestNo:d.no,rejectedBy:"web",reason:"ชื่อเรื่องผิด"});
  const status=await call("expense_status",{batchId:d.batchId});
  assert.deepEqual([status.nextAction,status.currentStep.rejectionReason],["revise_step","ชื่อเรื่องผิด"]);
  assert.match((await call("expense_prepare_step",{batchId:d.batchId})).error,/ไม่ได้รับอนุมัติ/);
  const refused=(await call("expense_review_document",{batchId:d.batchId})).document;
  assert.equal(refused.canApprove,false);
  const fixed=(await call("expense_revise_step",{batchId:d.batchId,documentNo:d.no,reviewToken:refused.reviewToken,reason:"แก้ชื่อเรื่อง",changes:{title:"Paper for event"}})).document;
  assert.equal(fixed.requestTitle,"Paper for event");
  assert.equal(fixed.netPayment,"214.00");
  assert.deepEqual((await f.stored(d.no)).expenseLines.map(l=>l.date),["2026-11-01"]);

  const next=(await call("expense_approve_step",approveArgs(d.batchId,fixed))).document;
  assert.deepEqual([next.documentKind,next.netPayment,next.payeeName,next.businessPurpose],["cash_spend_declaration","214.00","Real Shop","Event"]);
  assert.match((await call("expense_revise_step",{...edit,reviewToken:fixed.reviewToken})).error,/อนุมัติไปแล้ว/);
  assert.equal((await f.stored(d.no)).requestTitle,"Paper for event");

  // Lightweight documents take the same path, and a changed total is pointed out.
  const lower=(await call("expense_revise_step",{batchId:d.batchId,documentNo:next.documentNo,reviewToken:next.reviewToken,reason:"จ่ายจริงน้อยกว่า",
    changes:{documentDate:"2026-11-05",lines:[{description:"Paper A4",quantity:"2",unitCost:"100"}]}})).document;
  assert.deepEqual([lower.documentNo,lower.netPayment,lower.documentDate],[next.documentNo,"200.00","2026-11-05"]);
  assert.match(lower.warnings[0],/214\.00/);
  const receipt=(await call("expense_approve_step",approveArgs(d.batchId,lower))).document;
  assert.deepEqual([receipt.documentKind,receipt.netPayment,receipt.receiptDate],["substitute_receipt","200.00","2026-11-05"]);
  const sr=(await call("expense_revise_step",{batchId:d.batchId,documentNo:receipt.documentNo,reviewToken:receipt.reviewToken,reason:"ช่องทางจ่ายผิด",changes:{paymentChannel:"เงินสด",payeeTaxId:"1234567890123"}})).document;
  assert.deepEqual([sr.documentNo,sr.paymentChannel,sr.payeeTaxId],[receipt.documentNo,"เงินสด","1234567890123"]);
});

test("a cut-off loop resumes from stored state and asks when a receipt cannot be filled",{timeout:120000},async t=>{
  const f=await approvalFixture(t,{role:"owner"});
  // 3 units for 99.99 + 7 VAT has no exact unit price on a substitute receipt.
  const d=await f.draft("RES-1",{lines:[{description:"Paper",quantity:"3",unitCost:"33.33",amountBeforeVat:"99.99",vatAmount:"7"}]});
  const call=await f.client();
  const doc=(await call("expense_prepare_step",{batchId:d.batchId})).document;
  // The approval was stored and then the chat died before the step completed.
  await logic.approveExpenseRequest({rootDir:f.root,requestNo:d.no,approvedBy:"x",audit:{via:"mcp",actorUserId:"fixture",reviewToken:doc.reviewToken}});
  assert.equal((await call("expense_status",{batchId:d.batchId})).currentStep.status,"approved");
  const resumed=await call("expense_approve_step",approveArgs(d.batchId,doc));
  assert.deepEqual([resumed.approved.status,resumed.approved.alreadyApproved,resumed.nextAction],["completed",true,"prepare_step"],JSON.stringify(resumed));
  assert.match(resumed.continueError,/changes\.lines/);
  assert.equal(resumed.currentStep.documentKind,"substitute_receipt");
  assert.equal((await logic.getWorkflowTransactionDetail(f.root,d.transactionNo)).childDocuments.length,1);

  // A new connection knows only the batch.
  const later=await f.client();
  assert.equal((await later("expense_status",{batchId:d.batchId})).nextAction,"prepare_step");
  const both=await Promise.all([1,2].map(()=>later("expense_prepare_step",{batchId:d.batchId,changes:{lines:[{description:"Paper (3 pcs)",quantity:"1",unitCost:"106.99"}]}})));
  const receipt=both.find(x=>!x.bad).document;
  assert.equal(receipt.netPayment,"106.99");
  assert.match(receipt.documentNo,/-0001$/);
  assert.equal((await logic.getWorkflowTransactionDetail(f.root,d.transactionNo)).childDocuments.length,2);
  const voucher=await later("expense_approve_step",approveArgs(d.batchId,receipt));
  assert.equal(voucher.continueError,undefined,voucher.continueError);
  // The receipt's rounded line stays on the receipt. The voucher keeps the invoice lines and pays the requester.
  assert.deepEqual([voucher.document.netPayment,voucher.document.lines[0].quantity,voucher.document.payeeName,voucher.document.expenseVendorName],["106.99",3,"Owner","Shop"]);
  assert.match((await later("expense_revise_step",{batchId:d.batchId,documentNo:voucher.document.documentNo,reviewToken:voucher.document.reviewToken,reason:"x",changes:{payeeName:"Other"}})).error,/requesterName/);
  const mine=(await later("expense_revise_step",{batchId:d.batchId,documentNo:voucher.document.documentNo,reviewToken:voucher.document.reviewToken,reason:"ชื่อผู้เบิกผิด",changes:{requesterName:"Owner Two"}})).document;
  assert.deepEqual([mine.payeeName,mine.requesterName,mine.expenseVendorName],["Owner Two","Owner Two","Shop"]);

  const failed=await later("expense_sync_sheet",{batchId:d.batchId,confirmSync:true});
  assert.match(failed.error,/ปิด Workflow/);
  const done=await later("expense_approve_step",approveArgs(d.batchId,mine));
  assert.equal(done.nextAction,"ask_sync");
  // Google is not connected here: the failure is reported and the workflow stays completed.
  for (const name of ["expense_sync_sheet","expense_sync_drive"]) assert.equal((await later(name,{batchId:d.batchId,confirmSync:true})).bad,true);
  const end=await later("expense_status",{batchId:d.batchId});
  assert.deepEqual([end.workflowStatus,end.googleSheet,end.googleDrive],["completed","sync_failed","sync_failed"]);
});

test("downloaded review PDFs are deleted after a day and can be downloaded again",{timeout:120000},async t=>{
  const f=await approvalFixture(t,{role:"owner"});
  const d=await f.draft("OLD-1");
  const dir=join(f.root,"mcp-pdf");
  const day=86400e3;
  const age=(path,ms)=>utimes(path,new Date(Date.now()-ms),new Date(Date.now()-ms));
  const gone=async path=>{for(let i=0;i<100;i++){try{await lstat(path)}catch{return true}await new Promise(r=>setTimeout(r,50))}return false};
  const call=await f.client();
  // Nothing was downloaded yet, so starting creates nothing.
  await assert.rejects(lstat(dir));
  const doc=(await call("expense_prepare_step",{batchId:d.batchId})).document;
  const saved=doc.pdfFiles[0].path;
  const bytes=await readFile(saved);
  const base=saved.slice(0,-".pdf".length);
  const named=(prefix,body)=>join(dir,prefix+"_x_"+createHash("sha256").update(body).digest("hex").slice(0,12)+".pdf");

  const partial=base+".pdf."+randomUUID();
  const recent=named("RECENT","recent"),outside=join(f.root,"bill.pdf"),link=named("LINK","bill");
  const kept=[join(dir,"bill.pdf"),join(dir,"note.txt"),named("OTHER","other").replace(/[a-f0-9]{12}(?=\.pdf$)/,"0123456789ab"),join(dir,"sub",basename(saved))];
  await mkdir(join(dir,"sub"));
  for(const path of [...kept,partial,outside]){await writeFile(path,path===outside?"bill":bytes);await age(path,3*day)}
  await writeFile(recent,"recent");await age(recent,day-3600e3);
  await symlink(outside,link);
  const folderLike=named("DIR","dir");await mkdir(folderLike);await age(folderLike,3*day);
  await age(saved,day+60e3);
  const pdfs=async()=>(await readdir(join(f.root),{recursive:true})).filter(n=>n.endsWith(".pdf")&&!n.startsWith("mcp-pdf")).sort();
  const system=await pdfs();
  assert.ok(system.length>1);

  // A read-only connection cleans up at start.
  await f.connect({});
  assert.deepEqual([await gone(saved),await gone(partial)],[true,true]);
  for(const path of [...kept,recent,outside,link,folderLike]) await lstat(path);
  assert.equal(await readFile(outside,"utf8"),"bill");
  assert.deepEqual(await pdfs(),system);

  // The pending step is unchanged and the same file comes back with a new 24 hours.
  const again=(await call("expense_review_document",{batchId:d.batchId})).document;
  assert.deepEqual([again.reviewToken,again.pdfFiles[0].path,again.pdfError],[doc.reviewToken,saved,undefined]);
  assert.deepEqual(await readFile(saved),bytes);
  assert.ok(Date.now()-(await lstat(saved)).mtimeMs<60e3);

  // While running: the same timer, 3000 times faster.
  await f.connect({NODE_OPTIONS:"--import=data:text/javascript,"+encodeURIComponent("const s=setInterval;globalThis.setInterval=(f,ms)=>s(f,ms/3000)")});
  await new Promise(r=>setTimeout(r,500));
  await lstat(saved);
  await age(saved,day+60e3);
  assert.equal(await gone(saved),true);
  const approved=await call("expense_approve_step",approveArgs(d.batchId,doc));
  assert.equal(approved.approved?.documentNo,doc.documentNo,JSON.stringify(approved));

  // A folder that cannot be cleaned does not affect the commands.
  const locked=join(f.root,"locked");await mkdir(locked);
  const stuck=join(locked,basename(saved));await writeFile(stuck,bytes);await age(stuck,3*day);await chmod(locked,0o500);
  t.after(()=>chmod(locked,0o700).catch(()=>{}));
  const away=join(f.root,"away");await mkdir(away);
  const linked=join(away,basename(saved));await writeFile(linked,bytes);await age(linked,3*day);
  await symlink(away,join(f.root,"linked"));
  for(const SWEET_HOUSE_EXPENSE_PDF_DIR of [locked,join(f.root,"linked"),"relative/pdf"]){
    const other=await f.client({SWEET_HOUSE_EXPENSE_PDF_DIR,SWEET_HOUSE_MCP_WRITE:"1",SWEET_HOUSE_MCP_APPROVE:"1"});
    const status=await other("expense_status",{batchId:d.batchId});
    assert.deepEqual([status.bad,status.nextAction],[false,"ask_owner_approval"]);
    await new Promise(r=>setTimeout(r,300));
  }
  await lstat(stuck);await lstat(linked);
  await chmod(locked,0o700);
});

test("the combined PDF of a completed workflow downloads as the web page's own file",{timeout:120000},async t=>{
  const f=await approvalFixture(t,{role:"owner"});
  const name="99_ชุดรวมเอกสาร_workflow-transaction.pdf";
  const dir=join(f.root,"mcp-pdf");
  const d=await f.draft("PACKET-1");
  const call=await f.client();
  const packet=(batchId=d.batchId)=>call("expense_download_packet",{batchId});
  const downloads=async()=>(await readdir(dir).catch(()=>[])).filter(n=>n.startsWith("TXN-"));
  const refused=async(pattern,batchId)=>{
    const before=await downloads();
    const r=await packet(batchId);
    assert.equal(r.bad,true,JSON.stringify(r));
    assert.match(r.error,pattern);
    assert.equal(r.path,undefined);
    assert.deepEqual(await downloads(),before);
  };
  const detail=()=>logic.getWorkflowTransactionDetail(f.root,d.transactionNo);

  // Open: refused with the progress, even when the web already made a packet.
  await refused(/ยังไม่ปิด \(เสร็จ 0 จาก 3 ขั้น\)/);
  await logic.refreshWorkflowTransaction({rootDir:f.root,transactionNo:d.transactionNo});
  assert.ok((await detail()).pdfFiles.some(x=>x.name===name));
  await refused(/ยังไม่ปิด/);

  let answer=await call("expense_prepare_step",{batchId:d.batchId});
  while(answer.document) answer=await call("expense_approve_step",approveArgs(d.batchId,answer.document));
  assert.equal(answer.workflowStatus,"completed",JSON.stringify(answer));

  // Everything the system stores, to show that a download changes none of it.
  const system=async()=>Object.fromEntries(await Promise.all((await readdir(join(f.root,"documents"),{recursive:true,withFileTypes:true}))
    .filter(x=>x.isFile()).map(async x=>{const p=join(x.parentPath,x.name);return [p,createHash("sha256").update(await readFile(p)).digest("hex")]})));
  const stored=await system();
  // No switch is needed to read.
  const reader=await f.client({});
  const got=await reader("expense_download_packet",{batchId:d.batchId});
  assert.equal(got.bad,false,JSON.stringify(got));
  assert.deepEqual([got.batchId,got.transactionNo,got.fileName,got.dataBase64],[d.batchId,d.transactionNo,name,undefined]);
  const login=await fetch(f.base+"/api/auth/mock-session",{method:"POST",headers:{origin:f.base}});
  const cookie=login.headers.get("set-cookie").split(";")[0];
  const file=(await detail()).pdfFiles.find(x=>x.name===name);
  const web=await fetch(new URL(file.url,f.base),{headers:{cookie}});
  assert.equal(web.status,200);
  const bytes=await readFile(got.path);
  assert.deepEqual(bytes,Buffer.from(await web.arrayBuffer()));
  assert.deepEqual([got.size,got.sha256],[bytes.length,createHash("sha256").update(bytes).digest("hex")]);
  assert.equal((await stat(got.path)).mode&0o777,0o600);
  assert.equal((await stat(dir)).mode&0o777,0o700);
  const text=JSON.stringify(pdfPages(dir)[basename(got.path)]);
  for(const no of [d.transactionNo,...(await detail()).childDocuments.map(x=>x.documentNo)]) assert.ok(text.includes(no),no);
  assert.equal((await packet()).path,got.path);
  assert.deepEqual(await system(),stored);

  // The copy is removed after a day like the review PDFs, and comes back on request.
  const old=new Date(Date.now()-86400e3-60e3);
  await utimes(got.path,old,old);
  await f.connect({});
  for(let i=0;i<100&&(await downloads()).length;i++) await new Promise(r=>setTimeout(r,50));
  assert.deepEqual(await downloads(),[]);
  assert.equal((await packet()).path,got.path);

  // Missing or half written: refused, never replaced by another PDF.
  await rm(file.absolutePath);
  await refused(/ยังไม่พร้อม/);
  await writeFile(file.absolutePath,bytes.subarray(0,bytes.length>>1));
  await refused(/ยังไม่พร้อม/);
  await writeFile(file.absolutePath,bytes);
  assert.equal((await packet()).sha256,got.sha256);

  // Unknown, or made on the web, from LINE, by another account or from another kind of template.
  await refused(/ไม่พบรายการนี้/,randomUUID());
  const edit=async(change,work)=>{
    const db=new DatabaseSync(join(f.root,"data","line-workflow.sqlite"));
    const read=()=>db.prepare("SELECT data FROM workflow_state WHERE id=1").get().data;
    const write=data=>db.prepare("UPDATE workflow_state SET data=? WHERE id=1").run(data);
    const original=read();
    try{
      const state=JSON.parse(original);
      change(state.batches[d.batchId]);
      const changed=JSON.stringify(state);
      write(changed);
      await work();
      assert.equal(read(),changed);
    }finally{write(original);db.close()}
  };
  for(const change of [b=>{b.ownerUserId="someone-else"},b=>{b.source="line"},b=>{b.source="web"},b=>{b.templateSnapshot.templateId="stock_purchase"}])
    await edit(change,()=>refused(/ไม่พบรายการนี้/));
  // A batch of this account that the owner ran in automatic mode is still its own.
  await edit(b=>{b.mode="automatic"},async()=>assert.equal((await packet()).sha256,got.sha256));
  assert.deepEqual(await system(),stored);

  // A folder that cannot be used gives no path.
  const unsaved=await (await f.client({SWEET_HOUSE_EXPENSE_PDF_DIR:"relative/pdf"}))("expense_download_packet",{batchId:d.batchId});
  assert.deepEqual([unsaved.bad,unsaved.path],[true,undefined]);
  assert.match(unsaved.error,/บันทึกชุดรวมเอกสารลงเครื่องไม่สำเร็จ/);

  // Cancelled after completion: no longer a completed workflow.
  await logic.cancelWorkflowTransaction({rootDir:f.root,transactionNo:d.transactionNo,confirmed:true,cancelledBy:"web",sheetDeleter:async()=>({status:"not_found"})});
  assert.equal((await detail()).status,"cancelled");
  await refused(/ถูกยกเลิก/);
});
