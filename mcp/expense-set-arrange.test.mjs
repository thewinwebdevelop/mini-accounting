// Where a monthly set shows its evidence, and in what order. Isolated backend, real stdio MCP, Google in memory.
import {execFileSync} from "node:child_process";
import {test} from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture,bill,approvalOfSet,pdfText,python,sha,today,transfer} from "./expense-sets.fixture.mjs";
import {fakeGoogle} from "./google.fixture.mjs";

// The evidence pages of a PDF in order: the attachment number and the document they are stamped with.
const stamps=path=>execFileSync(python,["-c",`
import sys,re
from pypdf import PdfReader
for page in PdfReader(sys.argv[1]).pages:
    for no,doc in re.findall(r"^\\s*แนบ (\\S+) ·.* · (\\S+)\\s*$",page.extract_text(),re.M): print(no,doc)
`,path],{encoding:"utf8",maxBuffer:5e7}).trim().split("\n").filter(Boolean);
// Of every document: what its fullest PDF shows.
const shown=step=>Object.fromEntries(step.documents.map(d=>[d.documentKind,
  d.pdfFiles.map(x=>stamps(x.path)).sort((a,b)=>b.length-a.length)[0].map(x=>{const [no,doc]=x.split(" ");assert.equal(doc,d.documentNo);return no})]));
// The attachment numbers the request itself prints in its table. The stamps on evidence pages do not count.
const listed=p=>{
  const d=p.documents.find(x=>x.documentKind==="expense_request");
  const text=pdfText(d.pdfFiles.find(x=>x.sendToOwner).path).split("\n").filter(l=>!/แนบ \S+ ·/.test(l)).join("\n");
  return [...new Set(text.match(/A\d-\d{3}/g)||[])].sort();
};
const place=s=>s.bills.map(b=>[b.billId,b.files.map(x=>[x.name.replace(".png",""),x.attachmentNo,x.shownOnStep])]);
const fileId=(s,name)=>s.bills.flatMap(b=>b.files).find(x=>x.name===name+".png").fileId;

// Two bills whose files arrive in a mixed order: photo first, then slip and receipt.
async function twoBills(f,title,more={}) {
  const files=f.pictures(["photo1","slip1","receipt1","photo2","slip2","receipt2"].map(n=>title+n));
  const a=await f.create(title,more);
  const A={batchId:a.batchId};
  const types=["businessEvidence","vendorPaymentSlip","receipt"];
  const facts=n=>bill(title+n,{expenseDate:`2026-09-0${n}`,...(more.templateId==="director_expense_cash"?{}:{note:"จ่ายด้วยบัตร"})});
  await f.ok("set_save_bill",{...A,billId:"1",bill:facts(1),paths:files.slice(0,3),evidenceTypes:types});
  let s=await f.ok("set_save_bill",{...A,billId:"2",bill:facts(2),paths:files.slice(3),evidenceTypes:types});
  s=await f.ok("set_create_draft",{...A,revision:s.revision,confirmManual:true});
  return {A,s,id:name=>fileId(s,title+name)};
}
const IN_ORDER=["A1-001","A3-001","A5-001","A1-002","A3-002","A5-002"];

test("unless told otherwise, evidence goes bill by bill after the substitute receipt, or after the request without one",{timeout:240000},async t=>{
  const f=await fixture(t);
  for(const [title,templateId,kinds] of [
    ["T","director_expense_transfer",{expense_request:[],substitute_receipt:IN_ORDER}],
    ["C","director_expense_cash",{expense_request:[],substitute_receipt:IN_ORDER}],
    ["D","complete_docs",{expense_request:IN_ORDER}]]) {
    const {A,s}=await twoBills(f,title,{templateId});
    const step=templateId==="complete_docs"?1:2;
    assert.deepEqual(place(s).map(([id,files])=>[id,files.map(x=>x[1])]),[["1",IN_ORDER.slice(0,3)],["2",IN_ORDER.slice(3)]],title);
    assert.ok(s.bills.flatMap(b=>b.files).every(x=>x.shownOnStep===step),title);
    const p=await f.ok("prepare_step",A);
    assert.deepEqual(shown(p),kinds,title);
    assert.deepEqual(listed(p),[...kinds.expense_request].sort(),title);
    assert.deepEqual(p.evidenceByStep.map(x=>x.files.map(y=>y.attachmentNo)),p.evidenceByStep.map(x=>x.step===step?IN_ORDER:[]),title);
  }
});

test("accounting moves the photo of bill 2 to the request and changes the order; every PDF, the approver and Drive follow",{timeout:240000},async t=>{
  const google=await fakeGoogle(t);
  const f=await fixture(t,{google});
  const {A,s,id}=await twoBills(f,"M");
  const no=s.steps[0].documentNo;
  const originals=Object.values(await f.rawOf(no)).sort();
  let now=await f.ok("set_arrange",{...A,billOrder:["2"],evidenceOrder:[{billId:"1",fileIds:[id("photo1")]}],moves:[{fileIds:[id("photo2")],step:1}]});
  const wanted=[["2",[["Mreceipt2","A1-001",2],["Mslip2","A3-001",2],["Mphoto2","A5-001",1]]],["1",[["Mphoto1","A5-002",2],["Mreceipt1","A1-002",2],["Mslip1","A3-002",2]]]];
  assert.deepEqual(place(now),wanted);
  assert.deepEqual(now.warnings.filter(x=>/ไม่เหลือหลักฐาน/.test(x)),[]);
  // Read again, and the same order a second time changes nothing.
  assert.deepEqual(place(await f.ok("set_status",A)),wanted);
  now=await f.ok("set_arrange",{...A,moves:[{billId:"2",fileIds:[id("photo2")],step:1}]});
  assert.deepEqual(place(now),wanted);
  // The stored request keeps both choices, and every original byte for byte.
  const request=await f.request(no);
  assert.deepEqual(request.expenseLines.map(x=>x.documentNo||x.billNo),["B-M2","B-M1"]);
  assert.deepEqual(request.expenseSet.evidence.map(x=>[x.attachmentNo,x.billId,x.showOn]),wanted.flatMap(([b,files])=>files.map(x=>[x[1],b,x[2]===1?"expense_request":"substitute_receipt"])));
  assert.deepEqual(Object.values(await f.rawOf(no)).sort(),originals);

  const p=await f.ok("prepare_step",A);
  const onPaper={expense_request:["A5-001"],substitute_receipt:["A1-001","A3-001","A5-002","A1-002","A3-002"]};
  assert.deepEqual(shown(p),onPaper);
  assert.deepEqual(listed(p),["A5-001"],"the request names only the file moved to it");
  // The approver's page on the web reads the same places.
  const page=(await f.web(`/api/expense-requests/${no}`)).body;
  assert.deepEqual((page.payload||page.request||page).expenseSet.evidence,request.expenseSet.evidence);
  const approved=await f.ok("set_approve",approvalOfSet(A.batchId,p));
  const reviewed=await Promise.all(p.documents.map(d=>f.ok("review_document",{...A,documentNo:d.documentNo})));
  assert.deepEqual(shown({documents:reviewed.map(r=>r.document)}),onPaper,"approved as it was shown");

  const [slip]=f.pictures(["refund"]);
  const closed=await f.ok("set_close",transfer(slip,{refId:s.refId,netPayment:p.approval.netPayment}));
  assert.deepEqual([closed.closed,closed.record],[true,{recorded:true,problems:[]}]);
  const packet=stamps((await f.ok("download_packet",A)).path);
  const numbers=Object.fromEntries(closed.steps.map(x=>[x.documentKind,x.documentNo]));
  assert.deepEqual(packet.slice(0,6),[...onPaper.expense_request.map(x=>`${x} ${numbers.expense_request}`),...onPaper.substitute_receipt.map(x=>`${x} ${numbers.substitute_receipt}`)]);
  assert.equal(packet.length,7,"each file once, then the refund slip");
  assert.match(packet[6],new RegExp(`^\\S+ ${numbers.payment_voucher}$`));
  // Drive has every original once, unchanged, and nothing else of the evidence.
  const sent=google.files().map(x=>sha(x.content));
  for(const hash of originals) assert.equal(sent.filter(x=>x===hash).length,1);
  const named=google.files().filter(x=>originals.includes(sha(x.content))).map(x=>x.path.split("/").at(-1));
  assert.deepEqual([named.filter(x=>x.includes(numbers.expense_request)).length,named.filter(x=>x.includes(numbers.substitute_receipt)).length],[1,5],named.join("\n"));
  assert.ok(approved.approved);
});

test("a bill without evidence at the substitute receipt is warned about, and wrong or late orders are refused",{timeout:240000},async t=>{
  const f=await fixture(t);
  const {A,s,id}=await twoBills(f,"W");
  const no=s.steps[0].documentNo;
  const untouched=await f.request(no);
  await f.refused(/ไม่พบบิล/,"set_arrange",{...A,billOrder:["9"]});
  await f.refused(/ไม่พบไฟล์/,"set_arrange",{...A,moves:[{fileIds:["aaaaaaaaaaaa"],step:1}]});
  await f.refused(/ไม่พบไฟล์/,"set_arrange",{...A,moves:[{billId:"1",fileIds:[id("photo2")],step:1}]});
  await f.refused(/ไม่พบไฟล์/,"set_arrange",{...A,evidenceOrder:[{billId:"1",fileIds:[id("photo2")]}]});
  await f.refused(/ไม่มีเอกสารขั้น 4/,"set_arrange",{...A,moves:[{billId:"1",step:4}]});
  await f.refused(/ระบุ/,"set_arrange",A);
  await f.refused(/ระบุ/,"set_arrange",{...A,moves:[{step:1}]});
  // One wrong part and nothing of the order is kept.
  await f.refused(/ไม่พบไฟล์/,"set_arrange",{...A,billOrder:["2"],moves:[{billId:"2",step:1},{fileIds:["aaaaaaaaaaaa"],step:1}]});
  await f.refused(/ใบเดียว/,"set_save_bill",{...A,billId:"1",paths:f.pictures(["Wmore"]),evidenceTypes:["receipt"],evidenceSteps:[[1,2]]});
  assert.deepEqual(await f.request(no),untouched);

  let now=await f.ok("set_arrange",{...A,moves:[{billId:"2",step:1}]});
  const alone=x=>x.warnings.filter(w=>/ใบรับรองแทนใบเสร็จไม่เหลือหลักฐานของบิลนี้/.test(w));
  assert.equal(alone(now).length,1);
  assert.match(alone(now)[0],/W2/);
  const first=await f.ok("prepare_step",A);
  assert.deepEqual(shown(first),{expense_request:IN_ORDER.slice(3),substitute_receipt:IN_ORDER.slice(0,3)});
  assert.equal(alone(first.approval).length,1,"the owner is told before approving");

  const back={...A,moves:[{billId:"2",step:2}]};
  await f.refused(/ดึงกลับเป็นร่างก่อน/,"set_arrange",back);
  const sent=await f.request(no);
  await f.ok("set_approve",approvalOfSet(A.batchId,first));
  for(const change of [back,{...A,billOrder:["2"]},{...A,evidenceOrder:[{billId:"1",fileIds:[id("photo1")]}]}]) await f.refused(/ดึงกลับเป็นร่างก่อน/,"set_arrange",change);
  assert.deepEqual((await f.request(no)).expenseSet,sent.expenseSet);

  // After a pull-back the move is allowed, the earlier approval is void, and the PDFs are new.
  await f.ok("set_pull_back",{...A,reason:"ย้ายหลักฐาน",confirmNotTransferred:true});
  now=await f.ok("set_arrange",back);
  assert.equal(alone(now).length,0);
  const second=await f.ok("prepare_step",A);
  assert.deepEqual(shown(second),{expense_request:[],substitute_receipt:IN_ORDER});
  assert.deepEqual([listed(first),listed(second)],[IN_ORDER.slice(3).sort(),[]]);
  await f.refused(/เปลี่ยน/,"set_approve",approvalOfSet(A.batchId,first));
  await f.ok("set_approve",approvalOfSet(A.batchId,second));
});

test("a chosen place goes with the bill to another set, and a file added later joins its own bill",{timeout:240000},async t=>{
  const f=await fixture(t);
  const {A,id}=await twoBills(f,"X");
  const other=await twoBills(f,"Y");
  await f.ok("set_arrange",{...A,moves:[{fileIds:[id("photo1")],step:1}]});
  const moved=await f.ok("set_move",{...A,billIds:["1"],toBatchId:other.A.batchId}).catch(e=>e);
  // Both sets have a bill "1", so the move is refused until it has a free name.
  assert.match(String(moved.message),/1/);
  await f.ok("set_remove",{...other.A,billId:"1"});
  const {to}=await f.ok("set_move",{...A,billIds:["1"],toBatchId:other.A.batchId});
  assert.deepEqual(place(to).at(-1),["1",[["Xreceipt1","A1-002",2],["Xslip1","A3-002",2],["Xphoto1","A5-002",1]]]);
  const late=await f.ok("set_save_bill",{...A,billId:"2",paths:f.pictures(["Xtax"]),evidenceTypes:["fullTaxInvoice"],evidenceSteps:[[1]]});
  assert.deepEqual(place(late),[["2",[["Xreceipt2","A1-001",2],["Xtax","A2-001",1],["Xslip2","A3-001",2],["Xphoto2","A5-001",2]]]]);
  // The general command does not put a file of a bill on a second document.
  await f.refused(/expense_set_arrange/,"add_evidence",{...A,paths:[join(f.folder,"Xphoto2.png")],evidenceTypes:["businessEvidence"],evidenceSteps:[[3]]});
  assert.deepEqual(shown(await f.ok("prepare_step",A)),{expense_request:["A2-001"],substitute_receipt:["A1-001","A3-001","A5-001"]});
});
