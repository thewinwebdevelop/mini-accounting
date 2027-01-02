// The evidence of a January set in Google Drive: one folder for every bill. Google is in memory here.
import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {approvalOfSet,bill,fixture,pdfText,python,sha,transfer} from "./expense-sets.fixture.mjs";
import {fakeGoogle} from "./google.fixture.mjs";
import {billFolders} from "../forms/set-evidence.logic.js";
import {sanitizeDriveName} from "../forms/google-drive.logic.js";

const SHARED="หลักฐานใช้ร่วมหลายบิล",REFUND="สลิปโอนคืนผู้เบิก";
const LONG="ร้าน/ตัวอย่าง "+"ชื่อยาวมาก".repeat(12);
// `of` says which pictures each bill has; the same name in two bills is the same file.
async function january(t,of,{more=()=>({}),arrange}={}) {
  const google=await fakeGoogle(t);
  const f=await fixture(t,{clock:"2027-02-04T03:00:00Z",google});
  const names=[...new Set(of.flat())];
  const path=Object.fromEntries(f.pictures([...names,"refund"]).map((p,i)=>[[...names,"refund"][i],p]));
  const made=await f.create("ชุดมกราคม",{accountingMonth:"2027-01"});
  const A={batchId:made.batchId};
  let s;
  for(const [i,files] of of.entries()) s=await f.ok("set_save_bill",{...A,billId:`b${i+1}`,paths:files.map(n=>path[n]),
    evidenceTypes:files.map(n=>n.startsWith("slip")||n.startsWith("shared")?"vendorPaymentSlip":n.startsWith("photo")?"businessEvidence":"receipt"),
    bill:bill(i+1,{expenseDate:"2027-01-05",note:"จ่ายด้วยบัตร",...more(i+1)})});
  s=await f.ok("set_create_draft",{...A,revision:s.revision,confirmManual:true});
  if(arrange) s=await f.ok("set_arrange",{...A,...arrange(name=>s.bills.flatMap(b=>b.files).find(x=>x.name===`${name}.png`).fileId)});
  const prepared=await f.ok("prepare_step",A);
  await f.ok("set_approve",approvalOfSet(made.batchId,prepared));
  const original=Object.fromEntries(await Promise.all(Object.entries(path).map(async([n,p])=>[sha(await readFile(p)),n])));
  const inRaw=p=>p.split("/raw/")[1];
  return {f,google,prepared,no:s.steps[0].documentNo,
    close:()=>f.ok("set_close",transfer(path.refund,{refId:made.refId,netPayment:prepared.approval.netPayment},{transferDate:"2027-02-04"})),
    retry:()=>f.ok("complete_workflow",A),
    // folder under raw/ -> the pictures in it, by content
    tree() {
      const tree=Object.fromEntries(google.folders().map(inRaw).filter(Boolean).sort().map(d=>[d,[]]));
      for(const x of google.files()) if(inRaw(x.path)) (tree[inRaw(x.path).split("/").slice(0,-1).join("/")]??=[]).push(original[sha(x.content)]||x.path);
      for(const list of Object.values(tree)) list.sort();
      return tree;
    },
    once() {
      for(const list of [google.folders(),google.files().map(x=>x.path),google.files().filter(x=>inRaw(x.path)).map(x=>sha(x.content))]) assert.equal(new Set(list).size,list.length,"something is in Drive twice");
    }};
}
const own=n=>[`receipt${n}`,`slip${n}`,`photo${n}`];
const no=n=>String(n).padStart(2,"0");

test("30 bills have 30 folders with their own evidence, and a shared file is stored once beside them",{timeout:300000},async t=>{
  // The transfer of bills 4, 5 and 6 is one slip, and bill 6 has nothing else.
  const of=Array.from({length:30},(_,i)=>own(i+1));
  of[3][1]=of[4][1]="shared1"; of[5]=["shared1"];
  const a=await january(t,of,{more:n=>n===2?{vendorName:"ร้านกล่อง",amountBeforeVat:"450.00",vatAmount:"0.00",paidAmount:"450.00"}:n===3?{documentNo:""}:n===7?{vendorName:LONG}:{},
    // Evidence of one bill is shown with two documents.
    arrange:id=>({moves:[{fileIds:[id("photo2")],step:1}]})});
  const closed=await a.close();
  assert.deepEqual([closed.closed,closed.record],[true,{recorded:true,problems:[]}]);
  const tree=a.tree();
  const folders=Object.keys(tree);
  assert.equal(folders.filter(d=>/^บิล \d\d - 2027-01-05 - .+ - \d+\.\d\d$/.test(d)).length,30,folders.join("\n"));
  assert.deepEqual(folders.filter(d=>!d.startsWith("บิล ")).sort(),[REFUND,SHARED].sort());
  assert.deepEqual(tree["บิล 02 - 2027-01-05 - ร้านกล่อง - 450.00"],own(2).sort());
  for(const [i,files] of of.entries()) {
    const d=folders.filter(x=>x.startsWith(`บิล ${no(i+1)} - `));
    assert.equal(d.length,1);
    assert.deepEqual(tree[d[0]],files.filter(n=>n!=="shared1").sort(),d[0]);
  }
  assert.deepEqual([tree[SHARED],tree[REFUND]],[["shared1"],["refund"]]);
  a.once();
  // A shop name can neither open a folder of its own nor outgrow what a computer can store.
  const long=folders.find(d=>d.startsWith("บิล 07"));
  assert.match(long,/ - ร้าน-ตัวอย่าง ชื่อยาวมาก.* - 107\.00$/);
  // The whole name of a long shop stays. Only one that no computer can store is cut.
  assert.ok(folders.some(d=>d.includes(sanitizeDriveName(LONG))));
  const [cut]=billFolders({expenseSet:{},expenseLines:[{date:"2027-01-05",vendor:"ก".repeat(400),paidAmount:"99999999.99"}]}).folders;
  assert.match(cut,/^บิล 01 - 2027-01-05 - ก+… - 99999999\.99$/);assert.ok(cut.length<=255);
  // Every original arrived, and every one is stored once with the set as before.
  const sent=google=>google.files().map(x=>sha(x.content));
  for(const hash of Object.values(await a.f.rawOf(a.no))) assert.ok(sent(a.google).includes(hash));
  // The numbers are those of the table in the request. A bill without a number stays without one.
  const request=await a.f.request(a.no);
  assert.deepEqual(request.expenseLines.map(x=>x.billId),of.map((_,i)=>`b${i+1}`));
  assert.equal(request.expenseLines[2].billNo,"");
  const bills=a.google.sheets()["2027-01 รายบิล"];
  assert.equal(bills[3][bills[0].indexOf("เลขบิล")],"");
});

for(const [what,isDown] of [["a folder",(m,p,b)=>m==="POST"&&p==="/drive/v3/files"&&b.mimeType.endsWith(".folder")],["a file",(m,p)=>p.startsWith("/upload-session/")]])
  test(`when ${what} does not arrive the set is not shown as sent, and sending again makes nothing twice`,{timeout:240000},async t=>{
    const a=await january(t,[own(1),own(2),["shared1",...own(3)],["shared1"]]);
    let calls=0;
    a.google.state.fail=(...call)=>isDown(...call)&&++calls>(what==="a folder"?9:4);
    const closed=await a.close();
    assert.deepEqual([closed.closed,closed.record.recorded,closed.record.problems.map(p=>p.target),closed.nextAction],[true,false,["googleDrive"],"retry_record"]);
    assert.ok(a.google.folders().length,"nothing had arrived, so this proves nothing");
    a.google.state.fail=null;
    assert.deepEqual((await a.retry()).record,{recorded:true,problems:[]});
    a.once();
    assert.deepEqual(Object.values(a.tree()).flat().sort(),["refund","shared1",...own(1),...own(2),...own(3)].sort());
  });

test("a slip of bill 2 in the folder of bill 1, or a file that is gone, is named and never counts as sent",{timeout:240000},async t=>{
  const a=await january(t,[own(1),own(2)]);
  const slip=()=>a.google.files().find(x=>x.path.includes("/บิล 0")&&x.path.endsWith("A3_vendor-payment-slip_002.png"));
  const reading=q=>q&&!q.includes("name = ");
  const onFirstRead=change=>{let done=false;a.google.state.fail=(m,p,b,q)=>{if(!done&&reading(q)){done=true;change()}return false}};
  const name=p=>p.split("/raw/")[1];
  let right;
  onFirstRead(()=>{right=name(slip().path);a.google.move(right,"/raw/บิล 01 - 2027-01-05 - ร้าน 1 - 107.00")});
  const closed=await a.close();
  assert.deepEqual([closed.closed,closed.record.recorded,closed.googleDrive==="synced",closed.nextAction],[true,false,false,"retry_record"]);
  const [{target,message}]=closed.record.problems;
  assert.equal(target,"googleDrive");
  assert.ok(message.includes(`ไม่พบ raw/${right}`),message);
  assert.match(message,/ไม่ควรอยู่ที่นี่ raw\/บิล 01 - [^,]*A3_vendor-payment-slip_002\.png/);
  // Sending again cannot hide the copy in the wrong folder.
  a.google.state.fail=null;
  const again=await a.retry();
  assert.equal(again.record.recorded,false);
  assert.match(again.record.problems[0].message,/ไม่ควรอยู่ที่นี่ raw\/บิล 01/);
  a.google.remove("ร้าน 1 - 107.00/"+right.split("/")[1]);
  onFirstRead(()=>a.google.remove(right));
  const gone=await a.retry();
  assert.deepEqual([gone.record.recorded,gone.record.problems[0].message.includes(`ไม่พบ raw/${right}`)],[false,true]);
  a.google.state.fail=null;
  assert.deepEqual((await a.retry()).record,{recorded:true,problems:[]});
  a.once();
  assert.deepEqual(Object.values(a.tree()),[own(1).sort(),own(2).sort(),["refund"]]);
});

test("nothing is sent while the request gives a file to another bill",{timeout:240000},async t=>{
  const a=await january(t,[own(1),own(2)]);
  a.google.state.fail=()=>true;
  assert.equal((await a.close()).record.recorded,false);
  a.google.state.fail=null;
  const {folderPath}=await a.f.request(a.no);
  const file=join(a.f.root,folderPath,"data","submission.json");
  const good=await readFile(file,"utf8");
  const bad=JSON.parse(good);
  bad.expenseLines[0].attachmentNos.push(bad.expenseLines[1].attachmentNos.pop());
  await writeFile(file,JSON.stringify(bad));
  const again=await a.retry();
  assert.equal(again.record.recorded,false);
  assert.match(JSON.stringify(again.record),/ไม่ตรงกับบิล b2/);
  assert.equal(a.google.files().length,0);
  await writeFile(file,good);
  assert.equal((await a.retry()).record.recorded,true);
  a.once();
});

test("every evidence page of the packet has the folder of its bill as heading, and the originals stay as they were",{timeout:240000},async t=>{
  const pages=path=>execFileSync(python,["-c","import sys,json;from pypdf import PdfReader;print(json.dumps([' '.join((p.extract_text() or '').replace('ํา','ำ').split()) for p in PdfReader(sys.argv[1]).pages]))",path],{encoding:"utf8",maxBuffer:1<<26});
  const a=await january(t,[[...own(1),"shared1"],[...own(2),"shared1"],own(3)],{more:n=>n===2?{vendorName:"ร้านกล่อง",amountBeforeVat:"450.00",vatAmount:"0.00",paidAmount:"450.00"}:n===3?{vendorName:LONG}:{},
    arrange:id=>({moves:[{fileIds:[id("photo2")],step:1}]})});
  assert.deepEqual((await a.close()).record,{recorded:true,problems:[]});
  const tree=a.tree(),folders=Object.keys(tree).filter(d=>d.startsWith("บิล "));
  const packet=a.google.files().find(x=>!x.path.includes("/raw/")&&!x.path.includes("__")&&x.path.endsWith(".pdf"));
  const path=join(a.f.root,"packet-of-drive.pdf");
  await writeFile(path,packet.content);
  const evidence=JSON.parse(pages(path)).filter(p=>/แนบ (A\d-\d{3}|\d+) ·/.test(p));
  // One page for every picture, and the same number of pages with the name of each folder.
  assert.equal(evidence.length,11);
  const count=heading=>evidence.filter(p=>p.replace(/\s/g,"").includes(`${heading}แนบ`.replace(/\s/g,""))).length;
  assert.deepEqual(folders.map(count),[3,3,3],evidence.join("\n"));
  assert.deepEqual([count(`${SHARED} - บิล 01, 02`),count(REFUND)],[1,1]);
  assert.equal(evidence.filter(p=>p.includes("บิล 02 - 2027-01-05 - ร้านกล่อง - 450.00")&&/แนบ A3-003 · สลิปจ่ายเงินให้ผู้ขาย · /.test(p)).length,1);
  // tree() names the pictures by content: each is in Drive exactly as it was given.
  assert.deepEqual(Object.values(tree).flat().sort(),["refund","shared1",...own(1),...own(2),...own(3)].sort());
});

test("a bill without a number prints a dash",{timeout:240000},async t=>{
  const a=await january(t,[["receipt1"]],{more:()=>({documentNo:"",vendorName:"ร้านกล่อง"})});
  const text=pdfText(a.prepared.documents[0].pdfFiles[0].path);
  assert.match(text,/ร้านกล่อง[\s\S]{0,200}-/);
});
