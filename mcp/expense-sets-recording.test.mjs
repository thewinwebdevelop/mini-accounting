// A closed monthly set is recorded in Google Sheet and Drive by itself. Google is in memory here.
import test from "node:test";
import assert from "node:assert/strict";
import {readFile,rename,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {approvedSet,bill,fixture,pdfText,transfer} from "./expense-sets.fixture.mjs";
import {fakeGoogle} from "./google.fixture.mjs";

const PAID="2027-02-04";
const MONTH="2027-01";
const BILLS=`${MONTH} รายบิล`;
async function january(t) {
  const google=await fakeGoogle(t);
  const f=await fixture(t,{clock:`${PAID}T03:00:00Z`,google});
  const kinds=[{category:"วัสดุแพ็คสินค้า",description:"กล่อง"},{category:"อื่น ๆ",description:"หมึก"}];
  const set=await approvedSet(f,"january",2,{accountingMonth:MONTH},i=>({expenseDate:"2027-01-05",...kinds[i]}));
  const [slip]=f.pictures(["january-slip"]);
  const rows=tab=>google.sheets()[tab]||[];
  return {f,google,set,rows,
    close:()=>f.ok("set_close",transfer(slip,set,{transferDate:PAID})),
    retry:()=>f.ok("complete_workflow",{batchId:set.batchId}),
    status:()=>f.ok("set_status",{batchId:set.batchId}),
    paths:()=>google.files().map(x=>x.path).sort(),
    // Exactly one summary row, one row per bill and no file twice.
    once() {
      assert.deepEqual([rows(MONTH).length,rows(BILLS).length],[2,3]);
      const all=google.files().map(x=>x.path);
      assert.equal(new Set(all).size,all.length,"a file is in Drive twice");
    }};
}
const workflowOf=async f=>JSON.parse(JSON.stringify((await f.web("/api/workflow-transactions/TXN-2027-01-0001")).body));

test("a January set closed on 4 February goes into the Sheet and Drive of January without asking",{timeout:240000},async t=>{
  const a=await january(t);
  const {f,google,set}=a;
  assert.deepEqual([google.files().length,Object.keys(google.sheets()).length],[0,0],"recorded before it was closed");
  const closed=await a.close();
  assert.deepEqual([closed.closed,closed.record,closed.nextAction],[true,{recorded:true,problems:[]},"done"]);
  a.once();
  assert.deepEqual(Object.keys(google.sheets()).sort(),[MONTH,BILLS],"only the tabs of the accounting month");
  const [head,...bills]=a.rows(BILLS);
  const at=name=>head.indexOf(name);
  assert.deepEqual(bills.map(r=>[r[at("หมวด")],r[at("Ref ID")],r[at("Transaction ID")],r[at("ยอดจ่าย")]]),
    [["วัสดุแพ็คสินค้า",set.refId,set.transactionNo,107],["อื่น ๆ",set.refId,set.transactionNo,107]]);
  // The month's expenses are counted from the bills alone; the summary row says the same once more.
  assert.equal(bills.reduce((n,r)=>n+r[at("ยอดจ่าย")],0),Number(set.netPayment));
  assert.equal(a.rows(MONTH)[1][12],Number(set.netPayment));
  assert.ok(a.paths().every(p=>p.includes(MONTH)&&!p.includes("2027-02")),a.paths().join("\n"));

  // The full account number is for the payee and preparers only.
  const [{account:{accountNo,last4}}]=(await f.ok("set_round",{accountingMonth:MONTH})).sets;
  assert.match(accountNo,/^\d{10}$/);
  assert.equal(JSON.stringify(google.sheets()).includes(accountNo),false,"in the sheet");
  assert.equal(f.log().includes(accountNo),false,"in the log");
  let printed=0;
  for(const file of google.files().filter(x=>x.path.endsWith(".pdf"))) {
    const path=join(f.folder,"from-drive.pdf");
    await writeFile(path,file.content);
    const text=pdfText(path);
    assert.equal(text.includes(accountNo),false,file.path);
    printed+=text.includes(last4);
  }
  assert.ok(printed,"no PDF shows the last 4 digits, so this check proves nothing");

  // The packet for the chat and the one on Drive are the same file, and it starts with the request.
  const packet=await f.ok("download_packet",{batchId:set.batchId});
  const text=pdfText(packet.path);
  const onDrive=google.files().filter(x=>/workflow-transaction\.pdf$/.test(x.path));
  assert.equal(onDrive.length,1);
  assert.ok(onDrive[0].content.equals(await readFile(packet.path)));
  assert.doesNotMatch(text,/ชุดรวมเอกสาร Workflow|รายการไฟล์หลักฐาน/);
  assert.match(text.slice(0,300),/ใบเบิกจ่ายค่าใช้จ่าย\s+เลขที่ REQ-2027-01-0001/);

  // Again: nothing is sent a second time.
  const before=[a.paths(),google.files().map(x=>x.versions),google.calls.length];
  assert.equal((await a.close()).alreadyClosed,true);
  assert.equal((await a.retry()).record.recorded,true);
  assert.deepEqual([a.paths(),google.files().map(x=>x.versions),google.calls.length],before);
  const docs=await f.docsTeam();
  await docs.refused(/ทีมเอกสาร|สิทธิ์/,"sync_sheet",{batchId:set.batchId,confirmSync:true});
  await docs.refused(/ทีมเอกสาร|สิทธิ์/,"sync_drive",{batchId:set.batchId,confirmSync:true});
});

for(const [down,up,isDown] of [["googleDrive","googleSheet",(method,path)=>path.startsWith("/upload/")],["googleSheet","googleDrive",(method,path)=>path.startsWith("/v4/")]]) {
  test(`when ${down} fails the set stays closed, and trying again adds nothing twice`,{timeout:240000},async t=>{
    const a=await january(t);
    let uploads=0;
    // Drive fails after some files have arrived, which is where doubles would come from.
    a.google.state.fail=(method,path)=>isDown(method,path)&&(down!=="googleDrive"||++uploads>3);
    const closed=await a.close();
    assert.deepEqual([closed.closed,closed.record.recorded,closed.record.problems.map(p=>p.target),closed[up],closed.nextAction],[true,false,[down],"synced","retry_record"]);
    assert.notEqual(closed[down],"synced");
    const {completedAt}=await workflowOf(a.f);
    const again=await a.retry();
    assert.deepEqual([again.record.recorded,again.workflowStatus],[false,"completed"]);
    assert.match((await a.f.ok("set_round",{accountingMonth:MONTH})).sets[0].warnings.join(),/ยังลง Google Sheet หรือ Google Drive ไม่ครบ/);
    a.google.state.fail=null;
    const fixed=await a.retry();
    assert.deepEqual([fixed.record,fixed.nextAction,fixed.googleSheet,fixed.googleDrive],[{recorded:true,problems:[]},"done","synced","synced"]);
    a.once();
    const after=await workflowOf(a.f);
    assert.deepEqual([after.completedAt,after.status],[completedAt,"completed"]);
    assert.deepEqual((await a.f.ok("set_round",{accountingMonth:MONTH})).sets[0].warnings,[]);
  });
}

test("bills that do not add up to the request are never shown as recorded",{timeout:240000},async t=>{
  const a=await january(t);
  a.google.state.fail=(method,path)=>path.startsWith("/v4/");
  await a.close();
  a.google.state.fail=null;
  // Only damaged data gets here: the request itself is checked before it is sent.
  const {folderPath}=await a.f.request(a.set.prepared.documents[0].documentNo);
  const file=join(a.f.root,folderPath,"data","submission.json");
  const good=await readFile(file,"utf8");
  const bad=JSON.parse(good);
  bad.expenseLines[0].amountBeforeVat="90.00";
  await writeFile(file,JSON.stringify(bad));
  const {record,googleSheet,nextAction}=await a.retry();
  assert.deepEqual([record.recorded,record.problems.map(p=>p.target),nextAction],[false,["googleSheet"],"retry_record"]);
  assert.match(record.problems[0].message,/ไม่ตรง/);
  assert.notEqual(googleSheet,"synced");
  assert.deepEqual([a.rows(MONTH).length,a.rows(BILLS).length],[0,0]);
  await writeFile(file,good);
  assert.equal((await a.retry()).record.recorded,true);
  a.once();
});

test("a lost or unreadable file is named, and nothing is recorded until it is back",{timeout:240000},async t=>{
  const a=await january(t);
  const {folderPath}=await a.f.request(a.set.prepared.documents[0].documentNo);
  const raw=join(a.f.root,folderPath,"raw");
  const [lost,broken]=Object.keys(await a.f.rawOf(a.set.prepared.documents[0].documentNo));
  const good=await readFile(join(raw,broken));
  await rename(join(raw,lost),join(a.f.root,"lost"));
  await writeFile(join(raw,broken),good.subarray(0,40));
  const closed=await a.close();
  assert.deepEqual([closed.closed,closed.record.recorded,closed.nextAction],[true,false,"retry_record"]);
  for(const name of [lost,broken]) assert.ok(closed.record.problems[0].message.includes(name),closed.record.problems[0].message);
  assert.deepEqual([a.google.files().length,Object.keys(a.google.sheets()).length],[0,0]);
  const status=await a.status();
  assert.deepEqual(status.problemFiles.map(p=>p.name).sort(),[lost,broken].sort());
  const packet=await a.f.ok("download_packet",{batchId:a.set.batchId});
  assert.match(packet.packetProblem,/ไม่สมบูรณ์/);
  // There is no summary page: a page in the place of each of the two files says so.
  const text=pdfText(packet.path);
  assert.doesNotMatch(text,/รายการไฟล์หลักฐาน/);
  assert.deepEqual([...new Set(text.match(/ยังไม่สมบูรณ์ กรุณาตรวจสอบไฟล์ \S+/g))].map(x=>x.split(" ").pop()).sort(),[lost,broken].sort());
  await rename(join(a.f.root,"lost"),join(raw,lost));
  await writeFile(join(raw,broken),good);
  assert.equal((await a.retry()).record.recorded,true);
  a.once();
  const whole=await a.f.ok("download_packet",{batchId:a.set.batchId});
  assert.equal(whole.packetProblem,undefined);
});

test("a set whose workflow is closed on the web is recorded too",{timeout:240000},async t=>{
  const a=await january(t);
  a.google.state.fail=()=>true;
  await a.close();
  a.google.state.fail=null;
  // The voucher was closed but the workflow was not, as after an interrupted call.
  const {folderPath}=await workflowOf(a.f);
  const file=join(a.f.root,folderPath,"data","workflow-transaction.json");
  const {completedAt,completedBy,...open}=JSON.parse(await readFile(file,"utf8"));
  assert.ok(completedAt);
  await writeFile(file,JSON.stringify({...open,status:"in_progress"}));
  const {cookie}=await a.f.session();
  const response=await fetch(`${a.f.base}/api/workflow-transactions/${a.set.transactionNo}/complete`,{method:"POST",headers:{cookie,origin:a.f.base,"content-type":"application/json"},body:"{}"});
  const body=await response.json();
  assert.deepEqual([response.status,body.record],[200,{recorded:true,problems:[]}],JSON.stringify(body).slice(0,500));
  a.once();
  assert.equal((await a.status()).nextAction,"done");
});
