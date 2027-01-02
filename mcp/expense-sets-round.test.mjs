// A whole monthly round read in one call, and what was unpaid at the end of the month.
import test from "node:test";
import assert from "node:assert/strict";
import {rename} from "node:fs/promises";
import {dirname,join} from "node:path";
import {createRequire} from "node:module";
import {approvedSet,bill,draftSet,fixture,logic,transfer} from "./expense-sets.fixture.mjs";

const require=createRequire(import.meta.url);
const {transition}=require("../forms/line-workflow-state.logic.js");
const {expenseRound}=require("../forms/expense-round.logic.js");
const ACCOUNT="1234567890";
const january={accountingMonth:"2027-01"};
const inJanuary=()=>({expenseDate:"2027-01-05"});

test("a round shows all its sets with a matching total, and a January set paid on 4 February stays unpaid at 31 January",{timeout:240000},async t=>{
  const f=await fixture(t,{clock:"2027-02-04T03:00:00Z"});
  const round=(month="2027-01")=>f.ok("set_round",{accountingMonth:month});
  const empty=await round();
  assert.deepEqual([empty.complete,empty.total,empty.sets,empty.unpaidAtMonthEnd.total],[true,"0.00",[],"0.00"]);

  // One of each kind: complete documents, cash and transfer.
  const a=await approvedSet(f,"complete",2,{...january,templateId:"complete_docs"},inJanuary);
  const b=await draftSet(f,"cash",1,{...january,templateId:"director_expense_cash"},inJanuary);
  const c=await f.create("transfer",january);
  await f.ok("set_save_bill",{batchId:c.batchId,billId:"INK",bill:bill("ink",{expenseDate:"2027-01-09",category:""}),paths:f.pictures(["ink"]),evidenceTypes:["receipt"]});
  const before=await round();
  assert.deepEqual(before.sets.map(s=>[s.refId,s.status,s.netPayment]),[["EXP20270101","waiting_transfer","214.00"],["EXP20270102","draft","107.00"],["EXP20270103","draft","107.00"]]);
  assert.deepEqual([before.complete,before.total,before.setCount],[true,"428.00",3]);
  // What may be transferred now stands apart from the drafts that the round total includes.
  const byStatus=part=>part.totalsByStatus.map(s=>[s.status,s.setCount,s.total]);
  assert.deepEqual(byStatus(before),[["draft",2,"214.00"],["waiting_approval",0,"0.00"],["waiting_transfer",1,"214.00"],["paid",0,"0.00"]]);
  assert.deepEqual(byStatus(before.unpaidAtMonthEnd),byStatus(before));
  for(const s of before.sets) {
    assert.match(s.account.accountNo,/^\d{10}$/);
    assert.equal(s.account.accountNo.slice(-4),s.account.last4);
  }
  assert.deepEqual(before.sets[0].problemBills,[]);
  assert.deepEqual(before.sets[2].problemBills.map(b=>[b.billId,/หมวด/.test(b.problems.join())]),[["INK",true]]);
  assert.equal(before.sets[0].transactionNo,a.transactionNo);

  const [slip]=f.pictures(["round-slip"]);
  assert.equal((await f.ok("set_close",transfer(slip,a,{transferDate:"2027-02-04"}))).closed,true);
  const after=await round();
  assert.deepEqual([after.total,after.sets[0].status,after.sets[0].transferDate],["428.00","paid","2027-02-04"]);
  assert.deepEqual(byStatus(after),[["draft",2,"214.00"],["waiting_approval",0,"0.00"],["waiting_transfer",0,"0.00"],["paid",1,"214.00"]]);
  assert.equal(after.unpaidAtMonthEnd.asOf,"2027-01-31");
  assert.deepEqual(after.unpaidAtMonthEnd.sets.map(s=>s.refId),["EXP20270101","EXP20270102","EXP20270103"]);
  assert.equal(after.unpaidAtMonthEnd.total,"428.00");
  // At the end of February it was paid. The others still are not, and are no February sets.
  const february=await round("2027-02");
  assert.deepEqual([february.setCount,february.total],[0,"0.00"]);
  assert.deepEqual([february.unpaidAtMonthEnd.sets.map(s=>s.refId),february.unpaidAtMonthEnd.total],[["EXP20270102","EXP20270103"],"214.00"]);

  // A document that cannot be read: named, and nothing looks like the total of the round.
  const {folderPath}=await f.request(b.steps?.[0]?.documentNo||before.sets[1].requestNo);
  const [from,away]=[join(f.root,folderPath),join(dirname(join(f.root,folderPath)),"..","away")];
  await rename(from,away);
  const partly=await round();
  assert.deepEqual([partly.complete,partly.total,partly.missing.map(m=>m.refId),partly.incompleteTotal],[false,null,["EXP20270102"],"321.00"]);
  assert.deepEqual(partly.totalsByStatus.map(s=>[s.status,s.total,s.incompleteTotal]),[["draft",null,"107.00"],["waiting_approval",null,"0.00"],["waiting_transfer",null,"0.00"],["paid",null,"214.00"]]);
  assert.match(partly.message,/ไม่ครบ.*EXP20270102/);
  assert.deepEqual([partly.unpaidAtMonthEnd.complete,partly.unpaidAtMonthEnd.total],[false,null]);
  await rename(away,from);
  assert.equal((await round()).complete,true);

  await f.refused(/accountingMonth|YYYY-MM/,"set_round",{accountingMonth:"2027-13"});
  assert.equal((await f.post({action:"set_round",accountingMonth:"2027-01"},"wrong")).status,401);
  const {accountNo}=before.sets[0].account;
  assert.equal(f.log().includes(accountNo),false,"the full number is in the server log");
});

test("a set that is lost or belongs to somebody else is named, never left out of the total in silence",async()=>{
  const state={batches:{},slips:{},jobs:{}};
  const actor={userId:"me",role:"employee"};
  const template={templateId:"x",name:"X",documentSteps:[{stepId:"s1",documentKind:"expense_request"},{stepId:"s2",documentKind:"payment_voucher"}]};
  const add=(requestId,userId,accountingMonth)=>transition(state,"beginSet",{actor:{userId,role:"employee"},requestId,template,set:{accountingMonth,title:requestId,businessPurpose:"x",requesterName:"x"}});
  const [one,lost]=[add("1","me","2027-01"),add("2","me","2027-01")];
  add("3","other","2027-01");
  add("4","me","2027-02");
  const listSetsThrough=args=>transition(state,"listSetsThrough",args);
  const native=()=>({readSet:async()=>({view:null,request:null,paidOn:""})});
  const read=accountingMonth=>expenseRound({actor,accountingMonth,workflow:{store:{listSetsThrough},native}});
  delete state.batches[lost.id];
  const january=await read("2027-01");
  assert.deepEqual([january.sets.map(s=>s.refId),january.complete,january.total],[[one.refId],false,null]);
  assert.deepEqual(january.missing.map(m=>[m.refId,/ผู้ใช้อื่น/.test(m.reason)]),[["EXP20270102",false],["EXP20270103",true]]);
  // February itself is whole. What was unpaid by its end also depends on January.
  const february=await read("2027-02");
  assert.deepEqual([february.complete,february.setCount,february.unpaidAtMonthEnd.complete],[true,1,false]);
});

test("a round gives every status its own total, so a set sent for approval or returned is never money to transfer",async()=>{
  const sets=[["EXP1","draft",false],["EXP2","waiting_approval",false],["EXP3","approved",true],["EXP4","draft",false,true],["EXP5","approved",true,false,"2027-01-20"],["EXP6","approved",true,false,"","waiting"]].map(([refId,status,completed,rejected=false,paidOn="",slip=""],i)=>({
    id:refId,refId,ownerUserId:"me",source:"assistant",set:{accountingMonth:"2027-01",title:refId,requesterName:"ผู้ขอเบิก"},evidenceIds:[],evidenceHashes:[],evidenceTypes:{},evidenceSteps:{},evidenceBills:{},...(slip&&{slip:{status:slip,date:"2027-01-21"}}),
    templateSnapshot:{name:"X",documentSteps:[{stepId:"s1",documentKind:"expense_request"},{stepId:"s2",documentKind:"payment_voucher"}]},
    bills:[bill(refId,{billId:refId,amountBeforeVat:String(100*(i+1)),vatAmount:"0",paidAmount:String(100*(i+1)),expenseDate:"2027-01-05",evidenceIds:[]})],paidOn,
    view:{steps:[{documentKind:"expense_request",status,completed,rejected,documentNo:"R"},{documentKind:"payment_voucher",status:"draft",documentNo:"V"}]}}));
  const read=await expenseRound({actor:{userId:"me"},accountingMonth:"2027-01",workflow:{store:{listSetsThrough:async()=>({sets,missing:[]})},native:()=>({readSet:async({batch})=>({view:batch.view,paidOn:batch.paidOn})})}});
  assert.equal(read.total,"2100.00");
  assert.deepEqual(read.totalsByStatus.map(s=>[s.status,s.total]),[["draft","100.00"],["waiting_approval","200.00"],["rejected","400.00"],["waiting_transfer","300.00"],["waiting_decision","600.00"],["paid","500.00"]]);
  assert.deepEqual(read.unpaidAtMonthEnd.totalsByStatus.find(s=>s.status==="paid"),{status:"paid",statusLabel:"โอนแล้ว",setCount:0,total:"0.00"});
});

test("the full account number of a round is shown only to who may see it on the request",async()=>{
  const {hideAccountNo}=require("../forms/payment-account.logic.js");
  const stored={ownerUserId:"me",requesterAccount:{userId:"me",bankName:"ธนาคาร ตัวอย่าง",accountNo:ACCOUNT,last4:"7890",accountName:"ผู้ขอเบิก"}};
  const batch={id:"b1",refId:"EXP20270101",ownerUserId:"me",source:"assistant",set:{accountingMonth:"2027-01",title:"x",requesterName:"ผู้ขอเบิก"},evidenceIds:[],evidenceHashes:[],evidenceTypes:{},evidenceSteps:{},evidenceNames:{},
    templateSnapshot:{name:"X",documentSteps:[{stepId:"s1",documentKind:"expense_request"},{stepId:"s2",documentKind:"payment_voucher"}]},bills:[]};
  const view={steps:[{documentKind:"expense_request",status:"approved",completed:true,documentNo:"REQ-1"},{documentKind:"payment_voucher",status:"draft",documentNo:"PV-1"}]};
  const read=actor=>expenseRound({actor,accountingMonth:"2027-01",workflow:{store:{listSetsThrough:async()=>({sets:[batch],missing:[]})},
    native:who=>({readSet:async()=>({view,paidOn:"",request:{amount:"0.00",requesterAccount:hideAccountNo(stored,who).requesterAccount}})})}});
  assert.equal((await read({userId:"me",role:"employee"})).sets[0].account.accountNo,ACCOUNT);
  const other=await read({userId:"somebody",role:"employee"});
  assert.equal(JSON.stringify(other).includes(ACCOUNT),false);
  assert.equal(other.sets[0].account.last4,"7890");
});
