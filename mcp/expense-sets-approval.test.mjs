// One approval, pulling back and closing of monthly sets through the real stdio MCP. Never production.
import {chmod,readFile,writeFile,rm} from "node:fs/promises";
import {join} from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {fixture,bill,pdfText,approval,approvalOfSet,today,transfer,draftSet,approvedSet,logic,python,sha} from "./expense-sets.fixture.mjs";
import {fakeGoogle} from "./google.fixture.mjs";

const payloadOf=async(root,kind,no)=>(await (kind==="expense_request"?logic.getSubmittedExpenseRequest(root,no):kind==="substitute_receipt"?logic.getSubmittedSubstituteReceipt(root,no):logic.getWorkflowDocument(root,kind,no))).payload;
const payloads=(f,steps)=>Promise.all(steps.filter(s=>s.documentNo).map(s=>payloadOf(f.root,s.documentKind,s.documentNo)));
const post=async(f,path,body={},headers={})=>{
  const login=await fetch(f.base+"/api/auth/mock-session",{method:"POST",headers:{origin:f.base}});
  const r=await fetch(f.base+path,{method:"POST",headers:{cookie:login.headers.get("set-cookie").split(";")[0],origin:f.base,"content-type":"application/json",...headers},body:JSON.stringify(body)});
  return {status:r.status,body:await r.json().catch(()=>({}))};
};

test("the document team prepares drafts, and the server refuses every decision with its key",{timeout:120000},async t=>{
  const f=await fixture(t);
  const team=await f.docsTeam();
  const a=await draftSet({...f,...team,create:(title,more)=>team.ok("set_create",{templateId:"director_expense_transfer",title,accountingMonth:"2026-09",businessPurpose:"ประจำเดือน",requesterName:"Owner",...more})},"team");
  const A={batchId:a.batchId};
  await team.ok("set_save_bill",{...A,billId:"1",bill:{purpose:"แก้โดยทีมเอกสาร"}});
  const prepared=await team.ok("prepare_step",A);
  assert.deepEqual([prepared.nextAction,prepared.approval.canApprove,prepared.documents.length],["ask_owner_approval",false,2]);
  const [slip]=f.pictures(["team-slip"]);
  const [request]=prepared.documents;
  const before=await payloads(f,prepared.steps);
  const unchanged=async()=>assert.deepEqual(await payloads(f,prepared.steps),before);
  const denied=/ทีมเอกสารเตรียมและแก้ร่างได้เท่านั้น/;
  for(const [name,args] of [["set_approve",approvalOfSet(a.batchId,prepared)],["approve_step",approval(a.batchId,request)],["complete_workflow",A],
    ["revise_step",{...A,documentNo:request.documentNo,reviewToken:request.reviewToken,reason:"x",changes:{title:"y"}}],
    ["set_pull_back",{...A,reason:"x",confirmNotTransferred:true}],["set_close",transfer(slip,a)],["set_discard_slip",{...A,reason:"x",confirmOwnerDecision:true}],
    ["sync_sheet",{...A,confirmSync:true}],["sync_drive",{...A,confirmSync:true}],["set_duplicate",{...A,billId:"1",matchIds:["x"],reason:"y",confirmOwnerDecision:true}]])
    await team.refused(denied,name,args);
  // The same without this program: the server decides, not the tool list.
  for(const body of [{action:"set_approve",...A},{action:"complete",...A},{action:"set_close"},{action:"set_pull_back",...A},{action:"sync_drive",...A},{action:"import",duplicateDecision:{}}]) {
    const r=await f.post(body,f.docsKey);
    assert.deepEqual([r.status,r.body.code],[403,"DOCS_TEAM_DENIED"],JSON.stringify([body,r]));
  }
  assert.equal((await f.post({action:"status",...A},"0".repeat(64))).status,401);
  await unchanged();
  // Accounting takes it over from there.
  assert.equal((await f.ok("set_approve",approvalOfSet(a.batchId,prepared))).nextAction,"close_set");
  await team.refused(denied,"set_pull_back",{...A,reason:"x",confirmNotTransferred:true});
  await team.refused(denied,"set_close",transfer(slip,a));
  assert.ok((await payloads(f,prepared.steps.slice(0,2))).every(p=>p.status==="completed"));
});

test("a team member on the web cannot approve, complete or sync either",{timeout:60000},async t=>{
  const f=await fixture(t,{signing:false,env:{SWEET_HOUSE_MOCK_ROLE:"employee"}});
  const a=await draftSet(f,"web role");
  const [request,...others]=a.steps.filter(s=>s.documentNo);
  const before=await payloads(f,a.steps);
  const paths=[...["review","approve","reject","complete"].map(x=>`expense-requests/${request.documentNo}/${x}`),
    ...["complete","sync-sheets","sync-drive"].map(x=>`workflow-transactions/${a.transactionNo}/${x}`),
    ...others.flatMap(d=>["approve","complete"].map(x=>d.documentKind==="substitute_receipt"?`substitute-receipts/${d.documentNo}/${x}`:`workflow-documents/${d.documentKind}/${d.documentNo}/${x}`))];
  for(const path of paths) assert.equal((await post(f,`/api/${path}`)).status,403,path);
  // The MCP decides with the account's own role.
  await f.refused(/./,"set_pull_back",{batchId:a.batchId,reason:"x",confirmNotTransferred:true});
  assert.deepEqual(await payloads(f,a.steps),before);
});

test("approving a set is all or nothing, recorded on every document, and safe to repeat",{timeout:180000},async t=>{
  const wrapper=`/tmp/expense-python-${process.pid}-${Date.now()}`;
  const flag=`${wrapper}.fail`;
  // The PDF of the second document can be made to fail.
  await writeFile(wrapper,`#!/bin/sh\nif [ -f "${flag}" ]; then echo x >> "${flag}"; if [ "$(wc -l < "${flag}")" -ge 3 ]; then exit 1; fi; fi\nexec "${python}" "$@"\n`,{mode:0o755});
  t.after(()=>Promise.all([rm(wrapper,{force:true}),rm(flag,{force:true})]));
  const f=await fixture(t,{env:{SWEET_HOUSE_PYTHON:wrapper}});
  const a=await draftSet(f,"atomic",2);
  const prepared=await f.ok("prepare_step",{batchId:a.batchId});
  const args=approvalOfSet(a.batchId,prepared);
  const before=await payloads(f,prepared.steps);
  const unchanged=async why=>{
    assert.deepEqual(await payloads(f,prepared.steps),before,why);
    const s=await f.ok("set_status",{batchId:a.batchId});
    assert.deepEqual([s.nextAction,s.steps.map(x=>x.status)],["ask_owner_approval",["pending_approval","pending_approval","draft"]],why);
  };
  await writeFile(flag,"");
  await f.refused(/./,"set_approve",args);
  assert.equal((await readFile(flag,"utf8")).length>0,true);
  await rm(flag);
  await unchanged("PDF of the second document fails");
  // The first document is already stored when the second cannot be written.
  const receipt=join(f.root,before[1].folderPath);
  const pdfs=async()=>(await f.ok("review_document",{batchId:a.batchId,documentNo:before[0].requestNo})).document.pdfFiles.map(x=>x.sha256);
  const shown=await pdfs();
  await chmod(receipt,0o555);
  await f.refused(/./,"set_approve",args);
  await chmod(receipt,0o755);
  await unchanged("storing the second document fails");
  assert.deepEqual(await pdfs(),shown);
  await f.refused(/ยอด/,"set_approve",{...args,netPayment:"1.00"});
  await unchanged("another amount");

  // Two at once: one approval each, never two.
  const both=await Promise.all([f.ok("set_approve",args),f.ok("set_approve",args)]);
  assert.deepEqual(both.map(x=>x.approved.alreadyApproved).sort(),[false,true]);
  assert.equal((await f.ok("set_approve",args)).approved.alreadyApproved,true);
  const [request,certificate,voucher]=await payloads(f,prepared.steps);
  const entries=[request,certificate].map(p=>p.statusHistory.filter(h=>h.toStatus==="approved"));
  assert.deepEqual(entries.map(x=>x.length),[1,1]);
  assert.deepEqual(entries.map(([h])=>[h.via,h.actorUserId,h.reviewToken,h.setReviewToken]),prepared.documents.map(d=>["mcp","fixture",d.reviewToken,args.setReviewToken]));
  assert.deepEqual([request,certificate].map(p=>[p.status,p.approvedBy,!!p.approvedAt]),[["completed","Fixture Owner",true],["completed","Fixture Owner",true]].map(x=>[x[0],request.approvedBy,true]));
  assert.match(request.approvedBy,/Fixture Owner/);
  assert.equal(voucher.status,"draft");
});

test("a document changed after the owner saw the set stops the whole approval",{timeout:120000},async t=>{
  const f=await fixture(t);
  const a=await draftSet(f,"edited",2);
  const A={batchId:a.batchId};
  const first=await f.ok("prepare_step",A);
  // Pressing "ตรวจแล้ว" adds a date only, so the same approval still counts later.
  const pressed=await post(f,`/api/expense-requests/${first.documents[0].documentNo}/review`);
  assert.equal(pressed.status,200,JSON.stringify(pressed.body).slice(0,300));
  const certificate=first.documents[1];
  const second=await f.ok("revise_step",{...A,documentNo:certificate.documentNo,reviewToken:certificate.reviewToken,reason:"หัวข้อผิด",changes:{title:"หัวข้อใหม่"}});
  assert.notEqual(second.approval.setReviewToken,first.approval.setReviewToken);
  await f.refused(/เปลี่ยน/,"set_approve",approvalOfSet(a.batchId,first));
  assert.ok((await payloads(f,second.steps)).every(p=>p.status!=="completed"&&!p.approvedAt));
  // Turned down on the web and not sent again: nothing of the set can be approved.
  const turned=await post(f,`/api/substitute-receipts/${certificate.documentNo}/reject`,{reason:"ไม่ถูก"});
  assert.equal(turned.status,200,JSON.stringify(turned.body).slice(0,300));
  await f.refused(/ยังไม่ได้ส่ง|เปลี่ยน/,"set_approve",approvalOfSet(a.batchId,second));
  assert.equal((await f.ok("set_status",A)).nextAction,"revise_step");
  const rejected=(await f.ok("review_document",{...A,documentNo:certificate.documentNo})).document;
  const third=await f.ok("revise_step",{...A,documentNo:certificate.documentNo,reviewToken:rejected.reviewToken,reason:"แก้แล้ว",changes:{title:"หัวข้อถูก"}});
  const done=await f.ok("set_approve",approvalOfSet(a.batchId,third));
  assert.equal(done.nextAction,"close_set");
  assert.ok((await payloads(f,done.steps))[0].signers.reviewer.reviewedAt);
});

test("an approved set is pulled back before the transfer with its earlier version, and never after it",{timeout:180000},async t=>{
  const f=await fixture(t);
  const a=await approvedSet(f,"pullback",2);
  const A={batchId:a.batchId};
  const old=(await f.ok("review_document",{...A,documentNo:a.prepared.documents[0].documentNo})).document;
  const back={...A,reason:"ยอดบิล 2 ผิด",confirmNotTransferred:true};
  await f.refused(/ดึงกลับ/,"set_save_bill",{...A,billId:"2",bill:{note:"x"}});
  const pulled=await f.ok("set_pull_back",back);
  assert.deepEqual([pulled.steps.map(x=>x.status),pulled.nextAction,pulled.pulledBack.refId],[["draft","draft","draft"],"prepare_set",a.refId]);
  const versions=pulled.pulledBack.earlierVersions;
  assert.deepEqual(versions.map(v=>[v.version,v.reason,v.status]),[["001",back.reason,"completed"],["001",back.reason,"completed"]]);
  assert.match(versions[0].by,/Fixture Owner/);
  const request=await payloadOf(f.root,"expense_request",old.documentNo);
  assert.deepEqual([request.approvedAt,request.submittedAt,request.signers,request.rejectionReason],[undefined,undefined,undefined,undefined]);
  const kept=JSON.parse(await readFile(join(f.root,request.folderPath,"versions/001/document.json"),"utf8"));
  assert.deepEqual([kept.status,kept.totals.netPayment],["completed",kept.totals.netPayment]);
  // The PDF that was approved can still be read, byte for byte.
  const pdf=versions[0].pdfFiles.find(x=>old.pdfFiles.some(y=>y.sha256===x.sha256));
  assert.ok(pdf);
  const read=await f.post({action:"pdf",...A,documentNo:old.documentNo,fileName:pdf.fileName,sha256:pdf.sha256});
  assert.equal(sha(Buffer.from(read.body.dataBase64,"base64")),pdf.sha256);
  assert.equal((await f.ok("set_pull_back",back)).pulledBack.alreadyPulledBack,true);
  await f.refused(/เป็นร่างอยู่แล้ว/,"set_pull_back",{...back,reason:"อีกเหตุผล"});

  // Corrected, sent again and approved again as a whole. The old approval is worth nothing.
  await f.ok("set_save_bill",{...A,billId:"2",bill:{amountBeforeVat:"200.00",vatAmount:"14.00",paidAmount:"214.00"}});
  const again=await f.ok("prepare_step",A);
  assert.deepEqual([again.approval.netPayment,again.documents.map(d=>d.netPayment),again.voucherDraft.netPayment],["321.00",["321.00","321.00"],"321.00"]);
  assert.deepEqual(again.documents.map(d=>d.documentNo),a.prepared.documents.map(d=>d.documentNo));
  await f.refused(/เปลี่ยน/,"set_approve",approvalOfSet(a.batchId,a.prepared));
  const [slip]=f.pictures(["pullback-slip"]);
  const pays=transfer(slip,{...a,netPayment:"321.00"});
  await f.refused(/ยังไม่ได้รับอนุมัติครบ/,"set_close",pays);
  await f.ok("set_approve",approvalOfSet(a.batchId,again));
  assert.equal((await f.ok("set_close",pays)).closed,true);
  await f.refused(/ปิดใบสำคัญจ่ายแล้ว|เสร็จ|ปิด/,"set_pull_back",{...back,reason:"หลังโอน"});
  assert.equal((await payloadOf(f.root,"expense_request",old.documentNo)).status,"completed");

  // A pending set can be taken back as well, and a slip that waits stops it.
  const b=await draftSet(f,"pullback2");
  await f.ok("prepare_step",{batchId:b.batchId});
  assert.equal((await f.ok("set_pull_back",{batchId:b.refId,reason:"ลืมบิล",confirmNotTransferred:true})).steps[0].status,"draft");
  await f.ok("set_approve",approvalOfSet(b.batchId,await f.ok("prepare_step",{batchId:b.batchId})));
  assert.equal((await f.ok("set_close",transfer(f.pictures(["pb2"])[0],b,{amount:"1.00"}))).closed,false);
  await f.refused(/มีสลิปโอนเงินของชุดนี้แล้ว/,"set_pull_back",{batchId:b.batchId,reason:"แก้",confirmNotTransferred:true});
});

test("a matching slip closes the voucher once, with the real transfer date and the request's approval",{timeout:180000},async t=>{
  const f=await fixture(t);
  const get=async()=>(await fetch(f.base+"/api/document-approvers",{headers:{cookie:(await fetch(f.base+"/api/auth/mock-session",{method:"POST",headers:{origin:f.base}})).headers.get("set-cookie").split(";")[0]}})).json();
  const named=await post(f,"/api/document-approvers",{revision:(await get()).revision,approver:{userId:"fixture",name:"ผู้อนุมัติ ตัวอย่าง",position:"กรรมการ",documentKinds:["expense_request","substitute_receipt","payment_voucher"],startDate:"2026-01-01"}});
  assert.equal(named.status,200,JSON.stringify(named.body));
  const a=await approvedSet(f,"close");
  const A={batchId:a.batchId};
  const [slip,other]=f.pictures(["close-slip","close-other"]);
  const voucherNo=a.prepared.voucherDraft.documentNo;
  // The web cannot finish the voucher without the slip.
  await post(f,`/api/workflow-documents/payment_voucher/${voucherNo}/submit`);
  await post(f,`/api/workflow-documents/payment_voucher/${voucherNo}/approve`);
  const byHand=await post(f,`/api/workflow-documents/payment_voucher/${voucherNo}/complete`);
  assert.deepEqual([byHand.status,/สลิป/.test(byHand.body.error)],[409,true],JSON.stringify(byHand));
  // The memo may carry more than the Ref ID. Two calls at once close it once.
  const args=transfer(slip,a,{refId:`ค่าใช้จ่าย ${a.refId.toLowerCase()} ก.ย.`});
  const both=await Promise.all([f.ok("set_close",args),f.ok("set_close",args)]);
  assert.deepEqual(both.map(x=>[x.closed,x.alreadyClosed]).sort(),[[true,false],[true,true]]);
  assert.equal((await f.ok("set_close",args)).alreadyClosed,true);
  const s=await f.ok("set_status",A);
  assert.deepEqual([s.workflowStatus,s.slip.status,s.nextAction],["completed","closed","retry_record"]);
  const voucher=await payloadOf(f.root,"payment_voucher",voucherNo);
  assert.equal(voucher.statusHistory.filter(h=>h.toStatus==="completed").length,1);
  assert.deepEqual([voucher.transferProof.date,voucher.transferProof.reference,voucher.paymentDate,voucher.completedBy],[today(),args.bankReference,today(),"ทีมบัญชีผ่าน MCP (Fixture Owner)"]);
  assert.equal(voucher.evidenceFiles.transferSlip.length,1);
  await f.refused(/ใช้สลิปอื่นปิดซ้ำไม่ได้/,"set_close",{...args,slipPath:other,bankReference:"OTHER-1"});
  const text=pdfText((await f.ok("review_document",{...A,documentNo:voucherNo})).document.pdfFiles.find(x=>x.sendToOwner).path);
  for(const value of [a.refId,"ผู้จ่าย ตัวอย่าง",`วันที่ ${today()}`]) assert.ok(text.includes(value),value);
  assert.equal(voucher.approverSnapshot.name,"ผู้อนุมัติ ตัวอย่าง");

  // A voucher nobody touched takes over who approved the request, and when.
  const b=await approvedSet(f,"inherit");
  assert.equal((await f.ok("set_close",transfer(other,b))).closed,true);
  const request=await payloadOf(f.root,"expense_request",b.prepared.documents[0].documentNo);
  const inherited=await payloadOf(f.root,"payment_voucher",b.prepared.voucherDraft.documentNo);
  assert.deepEqual([inherited.approvedAt,inherited.approvedBy,inherited.approverSnapshot],[request.approvedAt,request.approvedBy,request.approverSnapshot]);
  assert.equal(inherited.statusHistory.find(h=>h.toStatus==="approved").approvalOf,request.requestNo);
});

test("a slip that differs never closes a set, and only the owner settles what may be settled",{timeout:180000},async t=>{
  const f=await fixture(t);
  const a=await approvedSet(f,"differs");
  const A={batchId:a.batchId};
  const voucherNo=a.prepared.voucherDraft.documentNo;
  const files=f.pictures(["m1","m2","m3","m4","m5","m6"]);
  const open=async()=>assert.equal((await payloadOf(f.root,"payment_voucher",voucherNo)).status,"draft");
  const tomorrow=new Date(Date.now()+31*3600e3).toISOString().slice(0,10);
  // Without a set nothing is closed and nothing is kept.
  await f.refused(/ไม่มี Ref ID/,"set_close",transfer(files[0],a,{refId:""}));
  await f.refused(/ไม่พบชุด EXP20260977/,"set_close",transfer(files[0],a,{refId:"EXP20260977"}));
  await f.refused(/วันที่โอน/,"set_close",transfer(files[0],a,{transferDate:tomorrow}));
  assert.equal((await f.ok("set_status",A)).slip,undefined);
  const accept={ownerDecision:{reason:"เจ้าของดูแล้ว",confirmOwnerDecision:true}};
  const cases=[["amount",{amount:"106.00"}],["payeeName",{payeeName:`ร้าน differs-1`}],["payeeName",{payeeName:"คนอื่น"}],["refId",{batchId:a.batchId,refId:""}],["refId",{batchId:a.batchId,refId:"EXP20260977"}],["date",{transferDate:"2026-09-30"}]];
  for(const [i,[field,more]] of cases.entries()) {
    // A decision given before anybody saw the difference does not count.
    const r=await f.ok("set_close",{...transfer(files[i],a,more),bankReference:`M-${i}`,...(i<3&&accept)});
    assert.deepEqual([r.closed,r.mismatches.map(m=>m.field),r.nextAction,r.slip.status],[false,[field],"ask_owner_decision","waiting"],JSON.stringify(r).slice(0,600));
    await open();
  }
  for(const i of [0,1]) {
    const args={...transfer(files[i],a,cases[i][1]),bankReference:`M-${i}`};
    await f.ok("set_close",args);
    await f.refused(/ยืนยันให้ปิดไม่ได้/,"set_close",{...args,...accept});
    await open();
  }
  // Another name for the same person: the owner looks at it and accepts.
  const named={...transfer(files[2],a,cases[2][1]),bankReference:"M-2"};
  await f.ok("set_close",named);
  const closed=await f.ok("set_close",{...named,...accept});
  assert.equal(closed.closed,true);
  const proof=(await payloadOf(f.root,"payment_voucher",voucherNo)).transferProof;
  assert.deepEqual([proof.acceptedByOwner.reason,proof.acceptedByOwner.mismatches.length],["เจ้าของดูแล้ว",1]);
  // Slips that were only tried are free again.
  const b=await approvedSet(f,"differs2");
  assert.equal((await f.ok("set_close",{...transfer(files[0],b),bankReference:"M-0"})).closed,true);
});

test("one slip closes one set: the same file or the same bank transfer is refused for another",{timeout:240000},async t=>{
  const f=await fixture(t);
  const [a,b,c]=[await approvedSet(f,"slipA"),await approvedSet(f,"slipB"),await approvedSet(f,"slipC")];
  const files=f.pictures(["sa","sa-again","sb","sc","sd"]);
  const first=transfer(files[0],a,{bankReference:"0142 50-AB77"});
  assert.equal((await f.ok("set_close",first)).closed,true);
  const used=new RegExp(`${a.refId}|${a.prepared.voucherDraft.documentNo}`);
  await f.refused(used,"set_close",transfer(files[0],b));
  // Photographed again, and the reference typed a little differently.
  await f.refused(used,"set_close",transfer(files[1],b,{bankReference:"014250ab77"}));
  assert.equal((await f.ok("set_status",{batchId:b.batchId})).slip,undefined);
  // Two sets ask for one slip at the same moment: one gets it.
  const race=await Promise.all([f.run("set_close",{...transfer(files[2],b),bankReference:"RACE-1"}),f.run("set_close",{...transfer(files[2],c),bankReference:"RACE-1"})]);
  assert.deepEqual(race.map(r=>r.bad).sort(),[false,true],JSON.stringify(race).slice(0,800));
  const loser=race[0].bad?b:c;
  assert.match(race.find(r=>r.bad).error,/สลิปนี้ใช้/);
  // A slip recorded with the wrong set is released by the owner, then closes the right one.
  const d=await approvedSet(f,"slipD");
  const wrong={...transfer(files[3],d,{batchId:loser.batchId}),bankReference:"D-1"};
  assert.equal((await f.ok("set_close",wrong)).closed,false);
  await f.refused(new RegExp(loser.refId),"set_close",{...transfer(files[3],d),bankReference:"D-1"});
  await f.ok("set_discard_slip",{batchId:loser.batchId,reason:"แนบผิดชุด",confirmOwnerDecision:true});
  await f.refused(/ไม่มีสลิป/,"set_discard_slip",{batchId:loser.batchId,reason:"แนบผิดชุด",confirmOwnerDecision:true});
  assert.equal((await f.ok("set_close",{...transfer(files[3],d),bankReference:"D-1"})).closed,true);
  assert.equal((await f.ok("set_close",{...transfer(files[4],loser),bankReference:"E-1"})).closed,true);
  assert.equal((await f.ok("set_status",{batchId:loser.batchId})).workflowStatus,"completed");
});

const WARNING=/ยังไม่ได้ตั้งผู้อนุมัติ.*ช่องผู้อนุมัติใน PDF จะว่าง.*company-settings/;
test("a set says before its approval that no approver is set and where to set one, until the owner does",{timeout:120000},async t=>{
  const f=await fixture(t);
  const a=await draftSet(f,"noapprover");
  const A={batchId:a.batchId};
  const prepared=await f.ok("prepare_step",A);
  const told=r=>r.approval.warnings.filter(w=>WARNING.test(w));
  // One for each kind: the request, the certificate and the voucher that follows. And the approval is still possible.
  assert.deepEqual([told(prepared).length,prepared.nextAction],[3,"ask_owner_approval"],JSON.stringify(prepared.approval));
  const detail=async no=>(await f.web(`/api/expense-requests/${no}`)).body;
  const no=prepared.documents[0].documentNo;
  assert.match((await detail(no)).approverWarnings.join(),WARNING);
  const {revision}=(await f.web("/api/document-approvers")).body;
  const saved=await post(f,"/api/document-approvers",{revision,approver:{userId:"fixture",name:"ผู้อนุมัติ ตัวอย่าง",position:"กรรมการ",documentKinds:["expense_request","substitute_receipt","payment_voucher"],startDate:"2026-01-01"}});
  assert.equal(saved.status,200,JSON.stringify(saved.body));
  assert.deepEqual(told(await f.ok("prepare_step",A)),[]);
  assert.equal((await detail(no)).approverWarnings,undefined);
  await f.ok("set_approve",approvalOfSet(a.batchId,await f.ok("prepare_step",A)));
  assert.equal((await payloadOf(f.root,"expense_request",no)).approverSnapshot.name,"ผู้อนุมัติ ตัวอย่าง");
});

test("the slip of cancelled work stays used until the owner releases it with a reason",{timeout:240000},async t=>{
  const google=await fakeGoogle(t);
  const f=await fixture(t,{google});
  const [waiting,closed,other,last]=[await approvedSet(f,"cancelA"),await approvedSet(f,"cancelB"),await approvedSet(f,"cancelC"),await approvedSet(f,"cancelD")];
  const files=f.pictures(["ca","cb"]);
  const cancel=async set=>{
    const r=await post(f,`/api/workflow-transactions/${(await f.ok("set_status",{batchId:set.batchId})).transactionNo}/cancel`,{confirmed:true});
    return r.status;
  };
  const release=(set,more={})=>({batchId:set.batchId,reason:"งานยกเลิก โอนของชุดใหม่",confirmOwnerDecision:true,...more});
  assert.equal((await f.ok("set_close",{...transfer(files[0],waiting,{amount:"1.00"}),bankReference:"CA-1"})).closed,false);
  assert.equal((await f.ok("set_close",{...transfer(files[1],closed),bankReference:"CB-1"})).closed,true);
  // Work that is closed and not cancelled keeps its slip.
  await f.refused(/ปิดแล้ว/,"set_discard_slip",release(closed));
  for(const [i,[set,target]] of [[waiting,other],[closed,last]].entries()) {
    if(i) {
      // Google is away, so the work is only partly cancelled.
      google.state.fail=()=>true;
      assert.equal(await cancel(set),202);
      await f.refused(/ยังยกเลิกไม่เสร็จ/,"set_discard_slip",release(set));
      google.state.fail=null;
    }
    assert.equal(await cancel(set),200);
    const reuse={...transfer(files[i],target),bankReference:i?"CB-1":"CA-1"};
    await f.refused(/ไปแล้ว/,"set_close",reuse);
    await f.refused(/reason/,"set_discard_slip",{...release(set),reason:undefined});
    const refused=await f.post({action:"set_discard_slip",...release(set)},f.docsKey);
    assert.deepEqual([refused.status,refused.body.code],[403,"DOCS_TEAM_DENIED"]);
    const released=await f.ok("set_discard_slip",release(set));
    assert.equal(released.releasedAfterCancellation,true);
    const {slip,slipHistory,workflowStatus}=await f.ok("set_status",{batchId:set.batchId});
    assert.deepEqual([slip,slipHistory?.length,workflowStatus],[undefined,1,"cancelled"]);
    const [h]=slipHistory;
    assert.deepEqual([h.reason,h.status,h.afterCancellation,h.reference],["งานยกเลิก โอนของชุดใหม่","discarded",true,reuse.bankReference]);
    assert.ok(h.decidedBy&&h.decidedAt&&!h.keys);
    await f.refused(/ปลดไปแล้ว/,"set_discard_slip",release(set));
    assert.equal((await f.ok("set_close",reuse)).closed,true);
  }
  // The cancelled voucher still shows what was paid with it.
  const no=(await f.ok("set_status",{batchId:closed.batchId})).steps.find(s=>s.documentKind==="payment_voucher").documentNo;
  assert.equal((await payloadOf(f.root,"payment_voucher",no)).transferProof.reference,"CB-1");
});
