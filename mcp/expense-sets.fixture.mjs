// An isolated backend and the real stdio MCP for tests of monthly sets. Never production.
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {mkdtemp,mkdir,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {randomBytes,createHash} from "node:crypto";
import {createRequire} from "node:module";
import {saveSigningSettings} from "../tests/helpers/signing-settings.mjs";

export const logic=createRequire(import.meta.url)("../forms/local-server.logic.js");
export const python=process.env.SWEET_HOUSE_PYTHON||"python3";
export const sha=b=>createHash("sha256").update(b).digest("hex");
const COMPLETE={templateId:"complete_docs",name:"เอกสารครบ",active:true,documentSteps:[{documentKind:"expense_request"},{documentKind:"payment_voucher"}]};

export async function fixture(t,{sets="1",approve="1",signing=true,google,clock,root:existing,template=true,env:more={}}={}) {
  // `root` goes on with the files of an earlier server.
  const root=existing||await mkdtemp(join(tmpdir(),"expense-sets-"));
  const key=randomBytes(32).toString("hex");
  const secret=join(root,"key");
  await writeFile(secret,key,{mode:0o600});
  const docsKey=randomBytes(32).toString("hex");
  const docsSecret=join(root,"docs-key");
  await writeFile(docsSecret,docsKey,{mode:0o600});
  if(template) await logic.saveWorkflowTemplate({rootDir:root,template:COMPLETE});
  await google?.connect(root);
  const app=spawn(process.execPath,["local-server.mjs"],{env:{
    PATH:process.env.PATH,HOME:process.env.HOME,SWEET_HOUSE_PYTHON:process.env.SWEET_HOUSE_PYTHON||"",
    GOOGLE_API_BASE_URL:"http://127.0.0.1:9",GOOGLE_SHEETS_API_BASE_URL:"http://127.0.0.1:9",GOOGLE_OAUTH_TOKEN_URL:"http://127.0.0.1:9/token",
    PORT:"0",SWEET_HOUSE_ROOT_DIR:root,LINE_WORKFLOW_ENABLED:"1",EXPENSE_SETS:sets,
    SWEET_HOUSE_SESSION_SECRET:randomBytes(32).toString("hex"),EXPENSE_MCP_OWNER:"fixture",
    EXPENSE_MCP_HASH:sha(key),EXPENSE_MCP_DOCS_HASH:sha(docsKey),EXPENSE_MCP_APPROVE:approve,
    SWEET_HOUSE_AUTH_MODE:"mock",SWEET_HOUSE_MOCK_USER_ID:"fixture",SWEET_HOUSE_MOCK_ROLE:"owner",SWEET_HOUSE_MOCK_DISPLAY_NAME:"Fixture Owner",...google?.env,
    ...(clock&&{TEST_CLOCK:clock,NODE_OPTIONS:`--import=${new URL("./clock.fixture.mjs",import.meta.url)}`}),...more
  },stdio:["ignore","pipe","pipe"]});
  const log=[];
  app.stdout.on("data",b=>log.push(b));
  app.stderr.on("data",b=>{log.push(b);process.stderr.write(b)});
  t.after(async()=>{app.kill();await rm(root,{recursive:true,force:true})});
  let base;
  for await(const line of createInterface({input:app.stdout})){
    const m=line.match(/localhost:(\d+)\//);
    if(m){base="http://127.0.0.1:"+m[1];break}
  }
  assert.ok(base);
  if(signing) await saveSigningSettings({base});
  const connect=async (env,keyFile=secret)=>{
    const c=new Client({name:"test",version:"1"});
    await c.connect(new StdioClientTransport({command:process.execPath,args:["mcp/expenses.mjs",base,keyFile],
      env:{SWEET_HOUSE_EXPENSE_PDF_DIR:join(root,"mcp-pdf"),SWEET_HOUSE_MCP_WRITE:"1",SWEET_HOUSE_MCP_APPROVE:"1",SWEET_HOUSE_MCP_SETS:"1",...env}}));
    t.after(()=>c.close());
    return c;
  };
  const tools=c=>{
    const run=async(name,args)=>{
      const r=await c.callTool({name:"expense_"+name,arguments:args});
      let data; try{data=JSON.parse(r.content[0].text)}catch{data={error:r.content[0].text}}
      return {bad:!!r.isError,...data};
    };
    const ok=async(name,args)=>{const r=await run(name,args);assert.equal(r.bad,false,`${name} ${JSON.stringify(r).slice(0,1500)}`);return r};
    const refused=async(pattern,name,args)=>{const r=await run(name,args);assert.equal(r.bad,true,`${name} ${JSON.stringify(r).slice(0,1500)}`);assert.match(r.error,pattern);return r};
    return {run,ok,refused};
  };
  const {run,ok,refused}=tools(await connect());
  // The document team's key, in a program that wrongly offers every tool.
  const docsTeam=async()=>tools(await connect({},docsSecret));
  const post=(body,withKey=key)=>fetch(base+"/api/expense-assistant",{method:"POST",headers:{"content-type":"application/json","x-expense-key":withKey,origin:base},body:JSON.stringify(body)})
    .then(async r=>({status:r.status,body:await r.json()}));
  const folder=join(root,".codex-attachments");
  await mkdir(folder,{recursive:true});
  // One colour per file, so every original can be recognised again.
  const pictures=(names,size=60)=>{
    execFileSync(python,["-c",`
import sys
from PIL import Image
s=int(sys.argv[2])
for i,n in enumerate(sys.argv[3:]): Image.new("RGB",(s,s),(i%250,i//250*40+90,sum(n.encode())%250)).save(f"{sys.argv[1]}/{n}.png")
`,folder,String(size),...names]);
    return names.map(n=>join(folder,`${n}.png`));
  };
  const create=async(title,more={})=>ok("set_create",{templateId:"director_expense_transfer",title,accountingMonth:"2026-09",businessPurpose:"ค่าใช้จ่ายประจำเดือน",requesterName:"Owner",...more});
  let cookie;
  const session=async()=>({cookie:cookie??=(await fetch(base+"/api/auth/mock-session",{method:"POST",headers:{origin:base}})).headers.get("set-cookie").split(";")[0]});
  // The web form sends its values as one "payload" field beside the files.
  const web=async(path,body)=>{
    await session();
    const form=new FormData();
    if(body) form.set("payload",JSON.stringify(body));
    const r=await fetch(base+path,{...(body&&{method:"POST",body:form}),headers:{cookie,origin:base}});
    return {status:r.status,body:await r.json()};
  };
  const request=async no=>(await logic.getSubmittedExpenseRequest(root,no)).payload;
  const rawOf=async no=>{
    const s=await logic.getSubmittedExpenseRequest(root,no);
    const dir=join(root,s.payload.folderPath||s.folderPath,"raw");
    return Object.fromEntries(await Promise.all((await readdir(dir).catch(()=>[])).sort().map(async n=>[n,sha(await readFile(join(dir,n)))])));
  };
  return {root,base,log:()=>Buffer.concat(log).toString(),key,docsKey,post,docsTeam,connect,tools,run,ok,refused,pictures,folder,create,web,session,request,rawOf};
}
export const bill=(n,more={})=>({documentNo:`B-${n}`,vendorName:`ร้าน ${n}`,expenseDate:"2026-09-05",category:"วัสดุแพ็คสินค้า",purpose:`ใช้งาน ${n}`,
  amountBeforeVat:"100.00",vatAmount:"7.00",paidAmount:"107.00",...more});
export const pdfText=path=>execFileSync(python,["-c","import sys;from pypdf import PdfReader;r=PdfReader(sys.argv[1]);print(len(r.pages));print('\\n'.join(p.extract_text() for p in r.pages))",path],{encoding:"utf8",maxBuffer:1e8});
export const approval=(batchId,doc)=>({batchId,documentNo:doc.documentNo,reviewToken:doc.reviewToken,netPayment:doc.netPayment,confirmApproval:true});
export const approvalOfSet=(batchId,{approval:{setReviewToken,netPayment}})=>({batchId,setReviewToken,netPayment,confirmApproval:true});
export const today=()=>new Date(Date.now()+7*3600e3).toISOString().slice(0,10);
// What accounting reads from a slip that pays this set.
export const transfer=(slipPath,{refId,netPayment},more={})=>({slipPath,refId,payeeName:"นาย Owner",amount:netPayment,transferDate:today(),bankReference:`BANK-${refId}`,...more});
// A monthly transfer set of some bills, as far as a draft request.
export async function draftSet(f,title,n=1,more={},billMore=()=>({})) {
  const a=await f.create(title,more);
  const names=Array.from({length:n},(_,i)=>`${title.replace(/[^A-Za-z0-9]/g,"")}-${i+1}`);
  const files=f.pictures(names);
  let s;
  for(const [i,name] of names.entries()) s=await f.ok("set_save_bill",{batchId:a.batchId,billId:String(i+1),bill:bill(name,{note:"จ่ายด้วยบัตร",...billMore(i)}),paths:[files[i]],evidenceTypes:["receipt"]});
  s=await f.ok("set_create_draft",{batchId:a.batchId,revision:s.revision,confirmManual:true});
  return {batchId:a.batchId,refId:a.refId,netPayment:s.netPayment,steps:s.steps,transactionNo:s.transactionNo};
}
export async function approvedSet(f,title,n=1,more={},billMore) {
  const a=await draftSet(f,title,n,more,billMore);
  const prepared=await f.ok("prepare_step",{batchId:a.batchId});
  return {...a,prepared,approved:await f.ok("set_approve",approvalOfSet(a.batchId,prepared))};
}
