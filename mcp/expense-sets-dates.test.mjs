// The date at the top of the documents of a monthly set: a certificate has the day it was sent
// last and the voucher the day of the transfer. The accounting month, the numbers, the folders,
// the Sheet and Drive stay with the month of the bills. Google is in memory here.
import test from "node:test";
import assert from "node:assert/strict";
import {readFile,readdir} from "node:fs/promises";
import {join} from "node:path";
import {approvalOfSet,draftSet,fixture,logic,pdfText,transfer} from "./expense-sets.fixture.mjs";
import {fakeGoogle} from "./google.fixture.mjs";

const MONTH="2027-01";
const BILLS=["2027-01-05","2027-01-30"];
const at=day=>`2027-02-0${day}T03:00:00Z`;
const shop=i=>({expenseDate:BILLS[i],vatAmount:"0.00",amountBeforeVat:"107.00"});
const stored=async(f,{documentKind,documentNo})=>({documentKind,documentNo,...(documentKind==="expense_request"?await logic.getSubmittedExpenseRequest(f.root,documentNo)
  :documentKind==="substitute_receipt"?await logic.getSubmittedSubstituteReceipt(f.root,documentNo):await logic.getWorkflowDocument(f.root,documentKind,documentNo)).payload});
const all=async(f,set)=>Object.fromEntries(await Promise.all((await f.ok("set_status",{batchId:set.batchId})).steps.filter(s=>s.documentNo)
  .map(async s=>[s.documentKind,await stored(f,s)])));
const dated=p=>p.receiptDate??p.documentDate??p.expenseDate;
// The date printed beside "วันที่" under the number at the top. The ones by the signatures come later.
const textOf=async(f,p)=>{
  const dir=join(f.root,p.folderPath,"pdf");
  return pdfText(join(dir,(await readdir(dir)).find(n=>n.endsWith(".pdf")&&!/audit|packet/i.test(n))));
};
const printed=async(f,p)=>{
  const text=await textOf(f,p);
  const top=text.slice(0,text.indexOf("วัตถุประสงค์")+1||600);
  return [...top.matchAll(/^วันที่ {1,2}(\d{4}-\d\d-\d\d)\s*$/gm)].map(m=>m[1]);
};
const inMonth=p=>assert.deepEqual([p.accountingMonth,p.documentNo.slice(-12,-5),p.folderPath.includes("2027/01"),p.folderPath.includes("2027/02")],[MONTH,MONTH,true,false],JSON.stringify([p.documentNo,p.folderPath]));

for(const [templateId,certificates] of [["director_expense_transfer",["substitute_receipt"]],["director_expense_cash",["cash_spend_declaration","substitute_receipt"]],["complete_docs",[]]])
  test(`${templateId}: certificates have the day they were sent last, the voucher the day of the slip`,{timeout:300000},async t=>{
    const google=await fakeGoogle(t);
    let f=await fixture(t,{clock:at(1),google});
    const later=async day=>{f=await fixture(t,{clock:at(day),google,root:f.root,template:false,signing:false})};
    const set=await draftSet(f,"dates",2,{accountingMonth:MONTH,templateId},shop);
    let sent=await f.ok("prepare_step",{batchId:set.batchId});
    let docs=await all(f,set);
    for(const kind of certificates) {
      assert.equal(dated(docs[kind]),"2027-02-01",kind);
      assert.deepEqual(await printed(f,docs[kind]),["2027-02-01"],kind);
    }
    assert.equal(docs.payment_voucher.documentDate,"","an unpaid voucher has no date yet");
    assert.deepEqual(await printed(f,docs.payment_voucher),[]);
    assert.equal(docs.expense_request.expenseDate,BILLS[1],"the request is as before");

    // Saving on the web with an old date in the form is not an edit and changes no date.
    if(certificates.length) {
      const sr=docs.substitute_receipt;
      const saved=await f.web(`/api/substitute-receipts/${sr.receiptNo}`);
      assert.equal(saved.body.payload.receiptDate,"2027-02-01");
      const r=await f.web("/api/substitute-receipts",{...saved.body.payload,receiptDate:"2027-01-05"});
      assert.equal(r.status,200,JSON.stringify(r.body));
      const same=await stored(f,{documentKind:"substitute_receipt",documentNo:sr.receiptNo});
      assert.deepEqual([same.receiptDate,same.submittedAt],["2027-02-01",sr.submittedAt]);
      sent=await f.ok("prepare_step",{batchId:set.batchId});
      // Nor can the assistant choose one.
      const doc=sent.documents.find(d=>d.documentNo===sr.receiptNo);
      await f.refused(/ระบบลงให้เอง/,"revise_step",{batchId:set.batchId,documentNo:sr.receiptNo,reviewToken:doc.reviewToken,reason:"แก้วันที่",changes:{documentDate:"2027-01-05"}});
    }

    // Taken back, corrected and sent again two days later.
    await later(3);
    await f.ok("set_pull_back",{batchId:set.batchId,reason:"แก้จุดประสงค์",confirmNotTransferred:true});
    await f.ok("set_save_bill",{batchId:set.batchId,billId:"1",bill:{purpose:"ส่งของให้ลูกค้า"}});
    sent=await f.ok("prepare_step",{batchId:set.batchId});
    docs=await all(f,set);
    for(const kind of certificates) {
      assert.equal(dated(docs[kind]),"2027-02-03",kind);
      assert.deepEqual(await printed(f,docs[kind]),["2027-02-03"],kind);
      const before=JSON.parse(await readFile(join(f.root,docs[kind].folderPath,"versions/001/document.json"),"utf8"));
      assert.equal(dated(before),"2027-02-01","the earlier version keeps its date");
      // The bills keep their own days, one by one and as a period.
      assert.deepEqual(docs[kind].setRef.bills.map(b=>b.date),BILLS);
      const text=await textOf(f,docs[kind]);
      for(const day of BILLS) assert.ok(text.includes(day),`${kind} ${day}`);
    }
    if(certificates.length) assert.deepEqual([docs.substitute_receipt.certificationStartDate,docs.substitute_receipt.certificationEndDate],BILLS);

    await f.ok("set_approve",approvalOfSet(set.batchId,sent));
    // Closed on 5 February with the slip of 4 February.
    await later(5);
    const closed=await f.ok("set_close",transfer(f.pictures(["dates-slip"])[0],set,{transferDate:"2027-02-04"}));
    assert.deepEqual([closed.closed,closed.record],[true,{recorded:true,problems:[]}]);
    docs=await all(f,set);
    const voucher=docs.payment_voucher;
    assert.deepEqual([voucher.documentDate,voucher.paymentDate,voucher.transferProof.date],["2027-02-04","2027-02-04","2027-02-04"]);
    assert.deepEqual(await printed(f,voucher),["2027-02-04"]);
    // Whoever prepared it signs with the day it was closed.
    assert.match(voucher.submittedAt,/^2027-02-05/);
    for(const kind of certificates) assert.equal(dated(docs[kind]),"2027-02-03","approving and closing change no certificate");

    // Everything stays in January although those dates are in February.
    for(const p of Object.values(docs)) inMonth(p);
    assert.deepEqual(Object.keys(google.sheets()).sort(),[MONTH,`${MONTH} รายบิล`]);
    const paths=google.files().map(x=>x.path);
    assert.ok(paths.length&&paths.every(p=>p.includes(MONTH)&&!p.includes("2027-02")),paths.join("\n"));
    const list=(await f.web(`/api/workflow-documents?documentKind=payment_voucher&accountingMonth=${MONTH}`)).body;
    assert.ok(JSON.stringify(list).includes(voucher.documentNo));
    const february=(await f.web("/api/workflow-documents?documentKind=payment_voucher&accountingMonth=2027-02")).body;
    assert.equal(JSON.stringify(february).includes(voucher.documentNo),false);
  });
