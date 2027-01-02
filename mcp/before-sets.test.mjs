import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFile,readdir} from "node:fs/promises";
import {dirname,join,relative} from "node:path";
import {openBefore} from "./before-sets.fixture.mjs";
import {fakeGoogle} from "./google.fixture.mjs";
import {approval,bill,fixture,logic,pdfText,python,sha,transfer} from "./expense-sets.fixture.mjs";

const COLOURS=["red","green","blue"]; // the receipt, the slip and the photo of every job
// Which of the three pictures a PDF shows, page by page.
const shown=(...files)=>JSON.parse(execFileSync(python,["-c",`
import json,sys
from pypdf import PdfReader
def colour(i):
  p=i.image.convert("RGB"); p=p.getpixel((p.width//2,p.height//2))
  return "${COLOURS}".split(",")[p.index(max(p))] if max(p)-min(p)>90 else None
print(json.dumps([[c for page in PdfReader(f).pages for c in map(colour,page.images) if c] for f in sys.argv[1:]]))
`,...files],{encoding:"utf8"}));
const filesIn=async dir=>(await readdir(dir,{recursive:true,withFileTypes:true})).filter(e=>e.isFile()).map(e=>join(e.parentPath,e.name));

for(const sets of ["1","0"]) test(`jobs from before the monthly sets go on with the switch ${sets==="1"?"on":"off"}`,{timeout:180000},async t=>{
  const {root,jobs,google:saved}=await openBefore();
  const google=await fakeGoogle(t,saved);
  const f=await fixture(t,{root,google,sets,signing:sets==="1",template:sets==="1"});
  const documentsOf=async job=>(await logic.getWorkflowTransactionDetail(root,job.transactionNo)).childDocuments;
  const folderOf=d=>relative(root,dirname(dirname(d.pdfFiles[0].absolutePath)));
  const pdfs=async()=>Object.fromEntries(await Promise.all((await filesIn(join(root,"documents"))).filter(p=>p.endsWith(".pdf")).map(async p=>[relative(root,p),sha(await readFile(p))])));
  const before=await pdfs();
  const approved=[];
  for(const job of Object.values(jobs)) for(const d of await documentsOf(job)) if(d.status==="completed") approved.push(folderOf(d));
  assert.equal(approved.length,2+3+3,"two jobs had one approved document each, two were closed");
  const frozen=Object.keys(before).filter(p=>approved.some(folder=>p.startsWith(`${folder}/`)));
  assert.ok(frozen.length>=approved.length);

  const finish=async job=>{
    let answer=await f.ok("status",{batchId:job.batchId});
    for(let i=0;i<20&&answer.workflowStatus!=="completed";i++) {
      answer=await f.ok("prepare_step",{batchId:job.batchId});
      assert.equal(answer.document.canApprove,true,JSON.stringify(answer.document));
      answer=await f.ok("approve_step",approval(job.batchId,answer.document));
    }
    assert.equal(answer.workflowStatus,"completed",JSON.stringify(answer).slice(0,900));
    return answer;
  };
  const sync=async job=>{for(const to of ["sheet","drive"]) await f.ok(`sync_${to}`,{batchId:job.batchId,confirmSync:true})};
  const rowsOf=(tab,no)=>(google.sheets()[tab]||[]).filter(r=>r[0].includes(no));
  const places=()=>google.files().map(x=>x.path).sort();

  await t.test("draft, waiting and partly approved jobs are finished with the old steps",async()=>{
    for(const name of ["draft-mcp","waiting-mcp","partly-mcp"]) {
      const job=jobs[name],kinds=job.templateId==="director_expense_cash"?["expense_request","cash_spend_declaration","substitute_receipt","payment_voucher"]:["expense_request","substitute_receipt","payment_voucher"];
      const numbers=(await documentsOf(job)).map(d=>d.documentNo);
      await finish(job);
      const documents=await documentsOf(job);
      assert.deepEqual(documents.map(d=>d.documentKind).sort(),[...kinds].sort());
      assert.ok(documents.every(d=>d.status==="completed"));
      assert.ok(numbers.every(n=>documents.some(d=>d.documentNo===n)),"a started document keeps its number");
      assert.equal(documents.find(d=>d.documentKind==="expense_request").payload?.expenseSet,undefined);
    }
    const after=await pdfs();
    for(const p of frozen) assert.equal(after[p],before[p],`${p} was approved before and may not change`);
  });

  await t.test("the packet of each document still holds all its evidence",async()=>{
    for(const [name,job] of Object.entries(jobs)) for(const d of await documentsOf(job)) {
      const want={expense_request:["red","green"],substitute_receipt:["green","blue"]}[d.documentKind];
      if(!want||/^(draft|waiting|partly)-web$/.test(name)) continue;
      // A request has a packet beside it; a substitute receipt carries its evidence in its own PDF.
      const own=await filesIn(join(root,folderOf(d),"pdf"));
      const packet=d.documentKind==="expense_request"?own.filter(p=>/audit-packet/.test(p)):own;
      assert.equal(packet.length,1,`${name} ${d.documentNo}`);
      const [seen]=shown(...packet);
      for(const c of want) assert.ok(seen.includes(c),`${name} ${d.documentNo} ${c}: ${seen}`);
    }
    for(const name of ["draft-mcp","waiting-mcp","partly-mcp","december","january"]) {
      const packet=await f.ok("download_packet",{batchId:jobs[name].batchId});
      const [seen]=shown(packet.path);
      assert.match(pdfText(packet.path),/ชุดรวมเอกสาร Workflow/,"only monthly sets lose the summary page");
      for(const c of COLOURS) assert.ok(seen.includes(c),`${name} whole packet ${c}: ${seen}`);
    }
  });

  await t.test("a second sync adds no row and no file, also for January",async()=>{
    const old={places:places(),sheets:google.sheets()};
    assert.equal(rowsOf("2026-12",jobs.december.transactionNo).length,1);
    assert.equal(rowsOf("2027-01",jobs.january.transactionNo).length,1);
    for(const job of [jobs.december,jobs.january,jobs.december,jobs.january]) await sync(job);
    assert.deepEqual(places(),old.places);
    // The first sync ran before the files were in Drive, so only the empty link of that row is filled.
    const linkless=rows=>rows.map(r=>r.slice(0,13));
    assert.deepEqual(linkless(google.sheets()["2026-12"]),linkless(old.sheets["2026-12"]));
    assert.equal(rowsOf("2027-01",jobs.january.transactionNo).length,1);
    // January counts from the tab with one row per bill, so its old job gets that row once.
    const bills=rowsOf("2027-01 รายบิล",jobs.january.transactionNo);
    assert.equal(bills.length,1);
    assert.ok(bills[0].includes(107)||bills[0].includes("107.00"),JSON.stringify(bills));
    assert.equal(google.sheets()["2026-12 รายบิล"],undefined);
  });

  await t.test("a new bill of December or earlier takes the old steps and counts from the summary row",async()=>{
    for(const [month,n] of [["2026-12","1"],["2026-09","2"]]) {
      const a=await f.ok("import",{paths:f.pictures([`new-${n}`]),evidenceTypes:["receipt"],evidenceSteps:[[1,2]],templateId:"director_expense_transfer",extraction:{fields:{
        accountingMonth:month,expenseDate:`${month}-21`,documentNo:`NEW-${n}`,vendorName:`ร้านใหม่ ${n}`,description:"เทป",requesterName:"ผู้เบิก ตัวอย่าง",businessPurpose:"ใช้ในสำนักงาน"},
        lines:[{description:"เทป",quantity:"1",unitCost:"50",amountBeforeVat:"50",vatAmount:"0"}]}});
      const d=await f.ok("create_draft",{batchId:a.batchId,revision:a.revision,documentNo:`NEW-${n}`,confirmManual:true});
      const job={batchId:a.batchId,transactionNo:d.transactionNo};
      await finish(job);
      await sync(job); await sync(job);
      assert.equal(rowsOf(month,job.transactionNo).length,1);
      assert.equal(google.sheets()[`${month} รายบิล`],undefined);
    }
    for(const name of ["draft-mcp","waiting-mcp","partly-mcp"]) { await sync(jobs[name]); await sync(jobs[name]) }
    const rows=google.sheets()["2026-12"].slice(1);
    assert.equal(rows.length,1+3+1);
    assert.equal(rows.reduce((sum,r)=>sum+Number(r[12]),0),4*107+50);
  });

  await t.test(sets==="1"?"a monthly set works beside them":"monthly sets stay closed",async()=>{
    const info={templateId:"director_expense_transfer",title:"ชุดใหม่",accountingMonth:"2027-01",businessPurpose:"ค่าใช้จ่าย",requesterName:"Owner"};
    if(sets==="0") return void await f.refused(/ยังไม่ได้เปิดชุดหลายบิล/,"set_create",info);
    const a=await f.ok("set_create",info);
    const s=await f.ok("set_save_bill",{batchId:a.batchId,billId:"1",bill:bill("X",{expenseDate:"2027-01-03",note:"จ่ายด้วยบัตร"}),paths:f.pictures(["set-x"]),evidenceTypes:["receipt"]});
    await f.ok("set_create_draft",{batchId:a.batchId,revision:s.revision,confirmManual:true});
  });
  const after=await pdfs();
  for(const p of frozen) assert.equal(after[p],before[p],`${p} was approved before and may not change`);
});
