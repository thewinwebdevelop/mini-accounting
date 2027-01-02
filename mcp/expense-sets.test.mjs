// Sets of many bills through the real stdio MCP and an isolated backend. Never production.
import {readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {saveSigningSettings,ACCOUNT,PAYER,REVIEWER} from "../tests/helpers/signing-settings.mjs";
import {fixture,bill,pdfText,approval,approvalOfSet,today,transfer,sha,logic} from "./expense-sets.fixture.mjs";

test("sets stay off until both sides turn them on, and never add approving tools",{timeout:60000},async t=>{
  const on=await fixture(t);
  const names=async env=>(await (await on.connect(env)).listTools()).tools.map(x=>x.name);
  const setTools=["expense_set_create","expense_set_update","expense_set_save_bill","expense_set_remove","expense_set_move","expense_set_arrange","expense_set_status","expense_set_create_draft"];
  assert.deepEqual((await names({SWEET_HOUSE_MCP_SETS:""})).filter(n=>n.includes("_set_")),[]);
  const deciding=["expense_set_duplicate","expense_set_approve","expense_set_pull_back","expense_set_close","expense_set_discard_slip"];
  assert.deepEqual((await names({SWEET_HOUSE_MCP_WRITE:""})).filter(n=>n.includes("_set_")).sort(),[...deciding,"expense_set_round"].sort());
  // A team that only prepares drafts gets no tool that decides anything.
  const preparing=await names({SWEET_HOUSE_MCP_APPROVE:""});
  assert.deepEqual(preparing.filter(n=>n.includes("_set_")).sort(),[...setTools,"expense_set_round"].sort());
  assert.ok(!preparing.some(n=>/approve|complete|revise|sync|duplicate|close|pull_back|discard/.test(n)),preparing.join());
  const off=await fixture(t,{sets:"",approve:""});
  await off.refused(/ยังไม่ได้เปิดชุดหลายบิล/,"set_create",{templateId:"director_expense_transfer",title:"x",accountingMonth:"2026-09",businessPurpose:"y",requesterName:"z"});
  assert.ok(!(await off.ok("templates",{})).templates.some(x=>x.templateId==="complete_docs"||x.setDocumentSteps));
});

test("a set is built, corrected, moved between and locked once it is submitted",{timeout:180000},async t=>{
  const f=await fixture(t);
  const files=f.pictures(["kfc5","kfc6","kfc9","slip9","late","refund"]);
  const a=await f.create("งวด ก.ย. 2026");
  assert.equal(a.billCount,0);
  assert.equal((await f.create("งวด ก.ย. 2026")).batchId,a.batchId);
  const other=await f.create("งวดอื่น",{templateId:"director_expense_transfer"});
  assert.notEqual(other.batchId,a.batchId);
  const A={batchId:a.batchId};
  const days=["05","06","09"];
  for(const [i,d] of days.entries()) await f.ok("set_save_bill",{...A,billId:`KFC-${d}`,bill:bill(d,{vendorName:"KFC",expenseDate:`2026-09-${d}`,category:i?"อื่น ๆ":"ค่าบริการ"}),paths:[files[i]],evidenceTypes:["receipt"]});
  let s=await f.ok("set_save_bill",{...A,billId:"KFC-09",paths:[files[3]],evidenceTypes:["vendorPaymentSlip"],bill:{note:"จ่ายด้วย QR"}});
  // Adding files and one value keeps everything else.
  assert.deepEqual([s.filesSent,s.filesSaved,s.missingFiles,s.fileCount,s.netPayment],[1,1,[],4,"321.00"]);
  assert.deepEqual(s.bills[2].files.map(x=>[x.name,x.attachmentNo,x.shownOnStep]),[["kfc9.png","A1-003",2],["slip9.png","A3-001",2]]);
  assert.equal(s.bills[2].documentNo,"B-09");
  // The same file again is not stored twice.
  s=await f.ok("set_save_bill",{...A,billId:"KFC-09",paths:[files[3]],evidenceTypes:["vendorPaymentSlip"]});
  assert.deepEqual([s.duplicateFiles,s.fileCount],[["slip9.png"],4]);
  // Values that cannot be right are refused and nothing changes.
  await f.refused(/expenseDate|วันที่|Invalid/,"set_save_bill",{...A,billId:"KFC-09",bill:{expenseDate:"2026-02-31"}});
  await f.refused(/./,"set_save_bill",{...A,billId:"KFC-09",bill:{paidAmount:"-1"}});
  assert.equal((await f.ok("set_status",A)).netPayment,"321.00");

  const draft=await f.ok("set_create_draft",{...A,revision:s.revision,confirmManual:true});
  assert.match(draft.transactionNo,/^TXN-/);
  const no=draft.steps[0].documentNo;
  assert.equal(draft.steps[0].status,"draft");
  await f.refused(/ใบเบิกต้องผูกกับบิล/,"add_evidence",{...A,paths:[files[5]],evidenceTypes:["reimbursementSlip"],evidenceSteps:[[1]]});
  await f.ok("add_evidence",{...A,paths:[files[5]],evidenceTypes:["reimbursementSlip"],evidenceSteps:[[3]]});
  let doc=await f.request(no);
  assert.deepEqual(doc.expenseLines.map(l=>[l.billId,l.date,l.paidAmount]),[["KFC-05","2026-09-05","107.00"],["KFC-06","2026-09-06","107.00"],["KFC-09","2026-09-09","107.00"]]);
  assert.equal(doc.paymentTargetName,"KFC");
  assert.deepEqual(Object.keys(await f.rawOf(no)),["A1_receipt_001.png","A1_receipt_002.png","A1_receipt_003.png","A3_vendor-payment-slip_001.png"].sort());

  // Draft: move a bill out. Both totals follow, and the request and its files too.
  const moved=await f.ok("set_move",{...A,billIds:["KFC-06"],toBatchId:other.batchId});
  assert.deepEqual([moved.from.netPayment,moved.from.billCount,moved.to.netPayment,moved.to.billCount],["214.00",2,"107.00",1]);
  assert.deepEqual(moved.to.bills[0].files.map(x=>x.name),["kfc6.png"]);
  doc=await f.request(no);
  assert.deepEqual(doc.expenseLines.map(l=>[l.billId,l.attachmentNos.join()]),[["KFC-05","A1-001"],["KFC-09","A1-002,A3-001"]]);
  assert.equal(Number(doc.totals.netPayment),214);
  const raw=await f.rawOf(no);
  assert.equal(raw["A1_receipt_002.png"],sha(await readFile(files[2])));
  assert.equal(Object.keys(raw).length,3);
  await f.refused(/ไม่พบบิล/,"set_move",{...A,billIds:["KFC-06"],toBatchId:other.batchId});

  // A second seller's bill added later must change who the request names.
  s=await f.ok("set_save_bill",{...A,billId:"PACK",bill:bill("pack",{vendorName:"ร้านกล่อง",expenseDate:"2026-08-31",category:""}),paths:[files[4]],evidenceTypes:["receipt"]});
  assert.match((await f.request(no)).paymentTargetName,/2 ราย/);
  assert.doesNotMatch(JSON.stringify((await f.request(no)).vendorSnapshot||{}),/KFC/);
  assert.match(s.warnings.join(),/PACK.*ไม่อยู่ในเดือนบัญชี 2026-09/);
  await f.refused(/PACK.*ระบุหมวด/,"prepare_step",A);
  await f.ok("set_save_bill",{...A,billId:"PACK",bill:{category:"วัสดุแพ็คสินค้า",paidAmount:"100.00"}});
  await f.refused(/107\.00 กับยอดจ่าย 100\.00 ต่างกัน/,"prepare_step",A);
  await f.ok("set_save_bill",{...A,billId:"PACK",bill:{note:"ส่วนลดหน้าร้าน 7 บาท"}});
  // Removing and putting back one file.
  s=await f.ok("set_status",A);
  const late=s.bills.at(-1).files[0].fileId;
  assert.equal((await f.ok("set_remove",{...A,billId:"PACK",fileIds:[late]})).fileCount,4);
  await f.refused(/ไม่พบไฟล์/,"set_remove",{...A,billId:"PACK",fileIds:[late]});
  await f.ok("set_save_bill",{...A,billId:"PACK",paths:[files[4]],evidenceTypes:["receipt"]});

  let step=await f.ok("prepare_step",A);
  assert.deepEqual(step.documents.map(d=>[d.documentKind,d.status,d.netPayment]),[["expense_request","pending_approval","314.00"],["substitute_receipt","pending_approval","314.00"]]);
  assert.equal(step.documents[0].billCount,3);
  const pdf=pdfText(step.documents[0].pdfFiles[0].path);
  for(const x of ["2026-09-05","2026-09-09","2026-08-31","314.00"]) assert.ok(pdf.includes(x),x);
  assert.ok(!pdf.includes("A1-003"),"the file is attached to the substitute receipt, so the request does not name it");
  // Submitted: every change is refused, in both directions of a move, and on the web.
  const before=await f.request(no);
  for(const [name,args] of [["set_save_bill",{...A,billId:"PACK",bill:{note:"x"}}],["set_remove",{...A,billId:"PACK"}],["set_update",{...A,info:{title:"ใหม่"}}],
    ["set_move",{...A,billIds:["PACK"],toBatchId:other.batchId}],["set_move",{batchId:other.batchId,billIds:["KFC-06"],toBatchId:a.batchId}]])
    await f.refused(/ดึงกลับเป็นร่างก่อน/,name,args);
  assert.deepEqual(await f.request(no),before);
  assert.equal((await f.ok("set_status",A)).billsLocked,true);
  assert.notEqual((await f.web("/api/expense-drafts",{...before,requestTitle:"แก้บนเว็บ"})).status,200);
  assert.deepEqual(await f.request(no),before);

  // Turned down: heading may change, bills only through a pull-back to draft.
  const shown=step;
  step=await f.ok("revise_step",{...A,documentNo:no,reviewToken:step.documents[0].reviewToken,reason:"ชื่อผิด",changes:{title:"งวดกันยายน"}});
  assert.deepEqual(step.documents.map(d=>[d.status,d.netPayment]),[["pending_approval","314.00"],["pending_approval","314.00"]]);
  await f.refused(/มาจากบิล/,"revise_step",{...A,documentNo:no,reviewToken:step.documents[0].reviewToken,reason:"ยอด",changes:{lines:[{description:"x",quantity:"1",unitCost:"1"}]}});
  // The earlier approval request is void, and no document of a set is approved by itself.
  await f.refused(/เปลี่ยน/,"set_approve",approvalOfSet(a.batchId,shown));
  await f.refused(/ทั้งชุด/,"approve_step",approval(a.batchId,step.documents[0]));
  const next=await f.ok("set_approve",approvalOfSet(a.batchId,step));
  assert.deepEqual([next.steps.map(x=>x.status),next.nextAction],[["completed","completed","draft"],"close_set"]);
  await f.refused(/ดึงกลับเป็นร่างก่อน/,"set_save_bill",{...A,billId:"PACK",bill:{note:"x"}});
  await f.refused(/ดึงกลับเป็นร่างก่อน/,"set_move",{...A,billIds:["PACK"],toBatchId:other.batchId});
});

test("an emptied draft stays usable and a set with no bill cannot start or submit",{timeout:120000},async t=>{
  const f=await fixture(t);
  const [file]=f.pictures(["one"]);
  const a=await f.create("ว่าง"),b=await f.create("ปลายทาง");
  const A={batchId:a.batchId};
  await f.refused(/ยังไม่มีบิล/,"set_create_draft",{...A,revision:a.revision,confirmManual:true});
  const s=await f.ok("set_save_bill",{...A,billId:"1",bill:bill("1"),paths:[file],evidenceTypes:["receipt"]});
  await f.refused(/ชุดเปลี่ยนแล้ว/,"set_create_draft",{...A,revision:s.revision-1,confirmManual:true});
  const d=await f.ok("set_create_draft",{...A,revision:s.revision,confirmManual:true});
  assert.equal((await f.ok("set_create_draft",{...A,revision:s.revision,confirmManual:true})).transactionNo,d.transactionNo);
  const moved=await f.ok("set_move",{...A,billIds:["1"],toBatchId:b.batchId});
  assert.deepEqual([moved.from.netPayment,moved.from.fileCount,moved.to.netPayment],["0.00",0,"107.00"]);
  await f.refused(/ยังไม่มีบิล/,"prepare_step",A);
  await f.ok("set_move",{batchId:b.batchId,billIds:["1"],toBatchId:a.batchId});
  assert.equal((await f.ok("prepare_step",A)).approval.netPayment,"107.00");
});

test("complete documents: a request and voucher without a substitute receipt, only with real receipts",{timeout:180000},async t=>{
  const f=await fixture(t);
  const [receipt,slip,tax]=f.pictures(["receipt","slip","tax"]);
  assert.ok((await f.ok("templates",{})).templates.some(x=>x.templateId==="complete_docs"&&x.stepCount===2));
  const a=await f.create("เครื่องใช้สำนักงาน",{templateId:"complete_docs"});
  const A={batchId:a.batchId};
  const office=bill("OF",{amountBeforeVat:"3960.75",vatAmount:"277.25",paidAmount:"4238.00"});
  let s=await f.ok("set_save_bill",{...A,billId:"1",bill:office,paths:[slip],evidenceTypes:["vendorPaymentSlip"]});
  assert.match(s.submitErrors.join(),/ไม่มีทั้งใบกำกับภาษีและใบเสร็จ/);
  s=await f.ok("set_create_draft",{...A,revision:s.revision,confirmManual:true});
  await f.refused(/ไม่มีทั้งใบกำกับภาษีและใบเสร็จ/,"prepare_step",A);
  // A receipt without a number is not complete. A full tax invoice is enough by itself.
  s=await f.ok("set_save_bill",{...A,billId:"1",bill:{documentNo:""},paths:[receipt],evidenceTypes:["receipt"]});
  assert.match(s.submitErrors.join(),/ใบเสร็จข้อมูลไม่ครบ \(เลขบิล\)/);
  assert.deepEqual((await f.ok("set_save_bill",{...A,billId:"1",paths:[tax],evidenceTypes:["fullTaxInvoice"]})).submitErrors,[]);
  await f.ok("set_save_bill",{...A,billId:"1",bill:{documentNo:"OF-1"}});
  let step=await f.ok("prepare_step",A);
  assert.deepEqual([step.documents.length,step.approval.netPayment,step.voucherDraft.documentKind,step.voucherDraft.netPayment],[1,"4238.00","payment_voucher","4238.00"]);
  step=await f.ok("set_approve",approvalOfSet(a.batchId,step));
  const done=await f.ok("set_close",transfer(f.pictures(["paid"])[0],{refId:a.refId,netPayment:"4238.00"}));
  assert.equal(done.workflowStatus,"completed",JSON.stringify(done));
  const kinds=(await logic.getWorkflowTransactionDetail(f.root,done.transactionNo||s.transactionNo)).childDocuments.map(x=>x.documentKind);
  assert.deepEqual(kinds.sort(),["expense_request","payment_voucher"]);

  // The same rule for one bill sent with expense_import.
  const single=(documentNo,type)=>f.ok("import",{templateId:"complete_docs",paths:[slip],evidenceTypes:[type],evidenceSteps:[[1]],extraction:{fields:{
    accountingMonth:"2026-09",expenseDate:"2026-09-01",documentNo,vendorName:"ร้านเดี่ยว",description:"ของ",requesterName:"Owner",businessPurpose:"สำนักงาน"},
    lines:[{description:"ของ",quantity:"1",unitCost:"50",amountBeforeVat:"50",vatAmount:"0"}]}});
  for(const [no,type,good] of [["S-1","vendorPaymentSlip",false],["S-2","receipt",true]]) {
    const i=await single(no,type);
    await f.ok("create_draft",{batchId:i.batchId,revision:i.revision,documentNo:no,confirmManual:true});
    if(good) await f.ok("prepare_step",{batchId:i.batchId});
    else await f.refused(/ไม่มีทั้งใบกำกับภาษีและใบเสร็จ/,"prepare_step",{batchId:i.batchId});
  }
});

test("a monthly cash set prints who signs, the bank account and the Ref ID on every document",{timeout:240000},async t=>{
  const f=await fixture(t,{signing:false});
  const thai=value=>new Date(Date.parse(value)+7*3600e3).toISOString().slice(0,10);
  const files=f.pictures(["trip1","trip2","trip3"]);
  const create=(title,more)=>f.create(title,{templateId:"director_expense_cash",requesterRole:"กรรมการ",...more});
  const a=await create("งวดเงินสด");
  const A={batchId:a.batchId};
  assert.equal(a.refId,"EXP20260901");
  const cashTemplate=(await f.ok("templates",{})).templates.find(x=>x.templateId==="director_expense_cash");
  const kinds=steps=>steps.map(x=>x.documentKind);
  assert.deepEqual(kinds(cashTemplate.documentSteps),["expense_request","cash_spend_declaration","substitute_receipt","payment_voucher"],"a single bill keeps its steps");
  assert.deepEqual(kinds(cashTemplate.setDocumentSteps),["expense_request","substitute_receipt","payment_voucher"]);
  let s;
  for(const [i,file] of files.entries()) s=await f.ok("set_save_bill",{...A,billId:String(i+1),paths:[file],evidenceTypes:["vendorPaymentSlip"],
    bill:bill(i+1,{documentNo:`TRIP-${i+1}`,vendorName:`คนขับ ${i+1}`,category:"ค่าส่ง/ขนส่ง",expenseDate:`2026-09-${String(3+i*9).padStart(2,"0")}`,note:`เที่ยว ${i+1}`})});
  // Everything that is not set up is named at once, before and at submission.
  const unset=[/ผู้ตรวจเอกสารบัญชี/,/ผู้จ่ายเงิน/,/Owner ยังไม่ได้กรอกบัญชีรับเงิน/];
  for(const pattern of unset) assert.match(s.submitErrors.join("\n"),pattern);
  s=await f.ok("set_create_draft",{...A,revision:s.revision,confirmManual:true});
  for(const pattern of unset) await f.refused(pattern,"prepare_step",A);
  const requestNo=s.steps[0].documentNo;
  assert.equal((await f.request(requestNo)).status,"draft");

  const {call}=await saveSigningSettings({base:f.base});
  assert.deepEqual((await f.ok("set_status",A)).submitErrors,[]);
  let step=await f.ok("prepare_step",A);
  let doc=step.documents[0];
  assert.deepEqual([doc.documentNo,doc.refId,doc.signers.reviewer.name],[requestNo,"EXP20260901",REVIEWER.name]);
  // The owner needs the whole number to pay. The paper shows its last four digits.
  assert.equal(doc.requesterAccount.accountNo,"0000001234");
  const file=()=>pdfText(doc.pdfFiles.find(x=>x.sendToOwner).path);
  let text=file();
  for(const value of ["EXP20260901",ACCOUNT.bankName,"ลงท้าย 1234",REVIEWER.name,REVIEWER.position]) assert.ok(text.includes(value),value);
  assert.ok(!/0000001234|000-0-00123-4|ลงชื่อผู้จ่ายเงิน/.test(text));

  // "ตรวจแล้ว" is pressed on the web, once. It never approves and does not stop an approval that was already shown.
  const reviewed=await call(`/api/expense-requests/${requestNo}/review`,{});
  const {reviewedAt}=reviewed.signers.reviewer;
  assert.deepEqual([reviewed.status,(await call(`/api/expense-requests/${requestNo}/review`,{})).signers.reviewer.reviewedAt],["pending_approval",reviewedAt]);
  // The settings change afterwards. This document keeps the names it was sent with.
  const settings=await call("/api/document-approvers");
  const reviewer=settings.signers.find(x=>x.role==="reviewer");
  await call("/api/document-approvers",{revision:settings.revision,id:reviewer.id,role:"reviewer",signer:{userId:"fixture",name:"คนใหม่",position:"ใหม่",documentKinds:["expense_request"],startDate:"2026-01-01"}});
  const prepared=step;
  step=await f.ok("set_approve",approvalOfSet(a.batchId,prepared));
  const request=await f.request(requestNo);
  assert.deepEqual([request.status,request.signers.reviewer.name,request.signers.reviewer.reviewedAt],["completed",REVIEWER.name,reviewedAt]);
  const approved=(await logic.getSubmittedExpenseRequest(f.root,requestNo)).pdfFiles.find(x=>/ใบเบิกจ่าย/.test(x.name));
  assert.ok(approved,"the approved request has a PDF");
  text=pdfText(join(f.root,request.folderPath,"pdf",approved.name));
  for(const value of [thai(request.submittedAt),thai(reviewedAt),thai(request.approvedAt)]) assert.ok(text.includes(`วันที่ ${value}`),value);
  assert.ok(!text.includes("วันที่ ...."));
  await assert.rejects(call(`/api/expense-requests/${requestNo}/review`,{}),/รอตรวจอนุมัติ/);

  // A cash set has no cash declaration. Its certificate says that the bills were paid in cash.
  assert.deepEqual(prepared.documents.map(d=>d.documentKind),["expense_request","substitute_receipt"]);
  assert.deepEqual(s.steps.map(x=>x.documentKind),kinds(cashTemplate.setDocumentSteps));
  // The certificate repeats the request and lists every bill with its own payee, date and evidence.
  for(const kind of ["substitute_receipt"]) {
    doc=prepared.documents.find(d=>d.documentKind===kind);
    assert.deepEqual([doc.documentKind,doc.netPayment,doc.refId],[kind,"321.00","EXP20260901"]);
    text=file();
    for(const value of [requestNo,"EXP20260901","ค่าใช้จ่ายประจำเดือน","2026-09-03 ถึง","2026-09-21","คนขับ 1","คนขับ 2","คนขับ 3","2026-09-12","เที่ยว 2","TRIP-3","321.00","เงินสด","ตำแหน่ง: กรรมการ"])
      assert.ok(text.replace(/ถึงวันที่/g,"ถึง").includes(value),`${kind} ${value}`);
  }
  doc=prepared.voucherDraft;
  assert.deepEqual([doc.documentKind,doc.status,doc.netPayment,doc.payeeName],["payment_voucher","draft","321.00","Owner"]);
  // The payee of a set is who claimed the money, also when the shops were paid in cash. A voucher
  // draft that says otherwise cannot be closed; preparing again writes it from the bills.
  const draftVoucher=async()=>(await logic.getWorkflowDocument(f.root,"payment_voucher",doc.documentNo)).payload;
  const slip=transfer(f.pictures(["cash-slip"])[0],{refId:a.refId,netPayment:"321.00"});
  await logic.saveWorkflowDocument({rootDir:f.root,payload:{...(await draftVoucher()),payeeName:"คนขับ 1"}});
  await f.refused(/ต้องเป็นผู้ขอเบิก Owner/,"set_close",slip);
  assert.deepEqual([(await draftVoucher()).status,(await draftVoucher()).transferProof],["draft",undefined]);
  assert.equal((await f.ok("prepare_step",A)).voucherDraft.payeeName,"Owner");
  const closed=await f.ok("set_close",slip);
  assert.deepEqual([closed.closed,closed.workflowStatus],[true,"completed"]);
  doc=(await f.ok("review_document",{...A,documentNo:doc.documentNo})).document;
  assert.deepEqual([doc.status,doc.signers.payer.name,doc.payeeAccount.last4],["completed",PAYER.name,"1234"]);
  assert.equal(JSON.stringify(doc.payeeAccount).includes("0000001234"),false);
  text=file();
  for(const value of [requestNo,"EXP20260901","ลงท้าย 1234",PAYER.name,"ลงชื่อผู้จ่ายเงิน",`วันที่ ${today()}`]) assert.ok(text.includes(value),value);
  assert.ok(!text.includes("0000001234"));

  // The set is found by its Ref ID. The next one has its own, and warns of a changed account.
  assert.equal((await f.ok("set_status",{batchId:"EXP20260901"})).batchId,a.batchId);
  await f.refused(/ไม่พบชุด EXP20260909/,"set_status",{batchId:"EXP20260909"});
  const {revision}=await call("/api/auth/payment-account");
  await call("/api/auth/payment-account",{revision,account:{...ACCOUNT,accountNo:"0000005678"}});
  const b=await create("งวดเงินสด 2");
  assert.deepEqual([b.refId,(await create("งวดเงินสด 2")).refId],["EXP20260902","EXP20260902"]);
  assert.match(b.warnings.join("\n"),/บัญชีรับเงินเปลี่ยนจากรอบก่อน.*ลงท้าย 1234.*ลงท้าย 5678/);
  assert.equal((await create("งวด ต.ค.",{accountingMonth:"2026-10"})).refId,"EXP20261001");
  // The request that was already paid keeps the account it was sent with.
  assert.equal((await f.request(requestNo)).requesterAccount.accountNo,"0000001234");
});

test("30 bills with 90 files all arrive, a lost file is named, and the combined PDF downloads whole",{timeout:600000},async t=>{
  const f=await fixture(t);
  const names=Array.from({length:30},(_,i)=>["bill","pay","photo"].map(k=>`${k}-${String(i+1).padStart(2,"0")}`)).flat();
  const files=f.pictures(names,400);
  const a=await f.create("30 บิล",{templateId:"complete_docs"});
  const A={batchId:a.batchId};
  const types=["receipt","vendorPaymentSlip","businessEvidence"];
  let s;
  for(let i=0;i<30;i++) {
    const paths=files.slice(i*3,i*3+3);
    // The last bill arrives with one file that cannot be read.
    if(i===29) paths[2]=join(f.folder,"gone.png");
    s=await f.ok("set_save_bill",{...A,billId:String(i+1),bill:bill(i+1,{vendorName:`ร้าน ${i%7}`,expenseDate:`2026-09-${String(i%28+1).padStart(2,"0")}`,category:["วัสดุแพ็คสินค้า","ค่าส่ง/ขนส่ง","อื่น ๆ"][i%3],fileCount:3}),paths,evidenceTypes:types});
  }
  assert.deepEqual([s.filesSent,s.filesSaved,s.missingFiles.map(x=>x.name)],[3,2,["gone.png"]]);
  assert.match(s.missingFiles[0].reason,/ไม่พบไฟล์/);
  assert.equal(s.fileCount,89);
  s=await f.ok("set_status",{...A,paths:files});
  assert.deepEqual([s.filesChecked,s.filesSaved,s.missingFiles],[90,89,["photo-30.png"]]);
  assert.match(s.submitErrors.join(),/บิล 30.*แจ้งไว้ 3 ไฟล์ แต่บันทึกแล้ว 2/);
  assert.match(s.submitErrors.join(),/gone\.png/);
  s=await f.ok("set_create_draft",{...A,revision:s.revision,confirmManual:true});
  const no=s.steps[0].documentNo;
  await f.refused(/gone\.png/,"prepare_step",A);
  s=await f.ok("set_save_bill",{...A,billId:"30",bill:{fileCount:3},paths:[files[89]],evidenceTypes:["businessEvidence"]});
  assert.deepEqual([s.submitErrors,s.fileCount,s.billCount,s.netPayment],[[],90,30,"3210.00"]);
  assert.deepEqual(s.categoryTotals.map(x=>[x.billCount,x.amount]),[[10,"1070.00"],[10,"1070.00"],[10,"1070.00"]]);
  const sent=(await Promise.all(files.map(async x=>sha(await readFile(x))))).sort();
  assert.deepEqual(Object.values(await f.rawOf(no)).sort(),sent);
  let step=await f.ok("prepare_step",A);
  if(process.env.KEEP_SET_PDF) for(const p of step.documents.flatMap(d=>d.pdfFiles)) await writeFile(join(process.env.KEEP_SET_PDF,p.fileName),await readFile(p.path));
  await f.ok("set_approve",approvalOfSet(a.batchId,step));
  await f.ok("set_close",transfer(f.pictures(["paid30"])[0],{refId:a.refId,netPayment:"3210.00"}));
  const packet=await f.ok("download_packet",A);
  const bytes=await readFile(packet.path);
  assert.deepEqual([bytes.length,sha(bytes)],[packet.size,packet.sha256]);
  const pages=Number(pdfText(packet.path).split("\n")[0]);
  assert.ok(pages>=90,`pages ${pages}`);
});

test("a bill claimed before is reported across the web and MCP and waits for the owner",{timeout:180000},async t=>{
  const f=await fixture(t);
  const files=f.pictures(["d1","d2","d3","d4"]);
  const webForm=(documentNo,vendor,more={})=>({requestTitle:`ซื้อของ ${documentNo}`,requesterName:"Owner",businessPurpose:"สำนักงาน",expenseDate:"2026-09-03",documentDate:"2026-09-03",accountingMonth:"2026-09",
    expenseVendorName:vendor,paymentTargetName:vendor,expenseLines:[{date:"2026-09-03",description:`บิล ${documentNo}`,amountBeforeVat:"100",vatAmount:"7",withholdingTax:"0"}],...more});
  const first=await f.web("/api/expense-drafts",webForm("INV-9001","บริษัท กระดาษดี จำกัด"));
  assert.equal(first.status,200,JSON.stringify(first.body).slice(0,600));
  const webNo=first.body.submission?.payload?.requestNo||first.body.requestNo||first.body.submission?.requestNo;
  assert.match(webNo,/^REQ-/);

  const a=await f.create("มีบิลซ้ำ");
  const A={batchId:a.batchId};
  let s=await f.ok("set_save_bill",{...A,billId:"1",bill:bill("1",{documentNo:"INV-9001",vendorName:"กระดาษดี"}),paths:[files[0]],evidenceTypes:["receipt"]});
  assert.equal(s.bills[0].duplicates[0].id,webNo);
  assert.equal(s.bills[0].duplicatesWaiting,1);
  // Another seller may use the same number.
  s=await f.ok("set_save_bill",{...A,billId:"2",bill:bill("2",{documentNo:"INV-9001",vendorName:"ร้านอื่น"}),paths:[files[1]],evidenceTypes:["receipt"]});
  assert.equal(s.bills[1].duplicates,undefined);
  s=await f.ok("set_create_draft",{...A,revision:s.revision,confirmManual:true});
  await f.refused(new RegExp(`อาจเคยเบิกแล้ว.*${webNo}.*รอเจ้าของตัดสิน`),"prepare_step",A);
  await f.refused(/เปลี่ยนไป/,"set_duplicate",{...A,billId:"1",matchIds:["REQ-none"],reason:"ไม่ซ้ำ",confirmOwnerDecision:true});
  await f.refused(/./,"set_duplicate",{...A,billId:"1",matchIds:[webNo],reason:"ไม่ซ้ำ"});
  s=await f.ok("set_duplicate",{...A,billId:"1",matchIds:[webNo],reason:"คนละงวด",confirmOwnerDecision:true});
  assert.deepEqual([s.submitErrors,s.bills[0].duplicateDecision.reason],[[],"คนละงวด"]);
  await f.ok("prepare_step",A);

  // A single import meets the set's bill. Nothing is stored until the owner decides.
  const single={templateId:"director_expense_transfer",paths:[files[2]],evidenceTypes:["receipt"],evidenceSteps:[[1]],extraction:{fields:{accountingMonth:"2026-09",expenseDate:"2026-09-05",documentNo:"inv-9001",
    vendorName:"ร้านอื่น",description:"ของ",requesterName:"Owner",businessPurpose:"สำนักงาน"},lines:[{description:"ของ",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]}};
  const hit=await f.ok("import",single);
  assert.deepEqual([hit.existing,hit.duplicates.length,hit.duplicates[0].batchId],[true,1,a.batchId]);
  const allowed={...single,duplicateDecision:{matchIds:[hit.duplicates[0].id],reason:"ซื้อซ้ำจริง",confirmOwnerDecision:true}};
  const made=await f.ok("import",allowed);
  assert.equal(made.existing,undefined);
  assert.equal((await f.ok("import",allowed)).batchId,made.batchId);

  // The web asks too: it is refused with the earlier items until the person confirms them.
  const again=webForm("INV-9001","ร้านอื่น");
  const saved=await f.web("/api/expense-drafts",again);
  assert.equal(saved.status,200);
  const no=saved.body.submission?.payload?.requestNo||saved.body.requestNo||saved.body.submission?.requestNo;
  const payload=await f.request(no);
  const blocked=await f.web("/api/expense-requests",payload);
  assert.deepEqual([blocked.status,blocked.body.code],[409,"EXPENSE_DUPLICATE"],JSON.stringify(blocked.body).slice(0,500));
  assert.notEqual((await f.request(no)).status,"pending_approval");
  const sure=await f.web("/api/expense-requests",{...payload,confirmedDuplicateIds:blocked.body.duplicates.map(d=>d.id)});
  assert.equal(sure.status,200,JSON.stringify(sure.body).slice(0,500));
  assert.equal((await f.request(no)).duplicateCheck.matches.length,blocked.body.duplicates.length);
});
