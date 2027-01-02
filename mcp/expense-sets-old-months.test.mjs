// Sets of bills from before January 2027, many of them repaid long before the papers.
// Google is in memory here.
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {approvedSet,fixture,logic,transfer} from "./expense-sets.fixture.mjs";
import {fakeGoogle} from "./google.fixture.mjs";

const sheets=createRequire(import.meta.url)("../forms/google-sheets.logic.js");
const MONTH="2026-11",BILLS="2026-11 รายบิล",PAID="2026-12-05";

test("a repaid set of an old month closes with its old slip once the owner accepts it, and is recorded per bill",{timeout:240000},async t=>{
  const google=await fakeGoogle(t);
  const f=await fixture(t,{google});
  const set=(title,n)=>approvedSet(f,title,n,{accountingMonth:MONTH},i=>({expenseDate:`2026-11-0${i+3}`}));
  const a=await set("PAID",2),b=await set("UNPAID",1);
  // Whoever reads the answer to the approval is told not to pay twice.
  assert.equal(a.approved.nextAction,"close_set");
  assert.match(a.approved.nextStep,/ถ้าชุดนี้โอนคืนไปแล้ว ห้ามโอนอีก/);
  const [old,wrong,now]=f.pictures(["old-slip","wrong-slip","new-slip"]);

  // Another amount is refused even when the owner would accept it.
  const decision={ownerDecision:{reason:"โอนคืนแล้วก่อนทำเอกสาร",confirmOwnerDecision:true}};
  const early={refId:"",transferDate:PAID};
  const less=await f.run("set_close",{...transfer(wrong,a,{...early,amount:"1.00",bankReference:"BANK-WRONG"}),batchId:a.batchId,...decision});
  assert.deepEqual([less.bad,less.closed,less.mismatches?.find(m=>m.field==="amount")?.ownerMayAccept],[false,false,false]);
  await f.ok("set_discard_slip",{batchId:a.batchId,reason:"แนบผิด",confirmOwnerDecision:true});

  const slip={...transfer(old,a,early),batchId:a.batchId};
  const waiting=await f.ok("set_close",slip);
  assert.deepEqual([waiting.closed,waiting.nextAction,waiting.mismatches.map(m=>[m.field,m.ownerMayAccept])],[false,"ask_owner_decision",[["refId",true],["date",true]]]);
  const closed=await f.ok("set_close",{...slip,...decision});
  assert.deepEqual([closed.closed,closed.record],[true,{recorded:true,problems:[]}]);
  const voucher=(await logic.getWorkflowDocument(f.root,"payment_voucher",closed.voucherNo)).payload;
  assert.deepEqual([voucher.paymentDate,voucher.transferProof.acceptedByOwner?.reason],[PAID,decision.ownerDecision.reason]);
  // A set that was not repaid closes as any other.
  const paid=await f.ok("set_close",transfer(now,b));
  assert.deepEqual([paid.closed,paid.record.recorded],[true,true]);

  // Every bill has its own folder in the accounting month of the bills.
  const folders=google.folders().filter(p=>p.includes("/raw/"));
  assert.ok(folders.every(p=>p.includes("/11/")),folders.join("\n"));
  assert.equal(folders.filter(p=>/\/raw\/บิล \d\d - 2026-11-0\d - [^/]+ - 107\.00$/.test(p)).length,3,folders.join("\n"));
  for(const p of google.files().map(x=>x.path).filter(p=>p.includes("/raw/"))) assert.match(p,/\/raw\/[^/]+\/[^/]+$/);

  const summary=()=>google.sheets()[MONTH].slice(1).map(r=>[r[4],r[12]]);
  const bills=()=>google.sheets()[BILLS].slice(1).map(r=>[r[4],r[15]]);
  assert.deepEqual(summary(),[[a.transactionNo,214],[b.transactionNo,107]]);
  assert.deepEqual(bills(),[[a.transactionNo,107],[a.transactionNo,107],[b.transactionNo,107]]);
  assert.match(google.sheets()[BILLS][0].at(-1),/^=SUM\('2026-11'!M2:M\)$/);

  // Cancelling takes the row and the bills of that set only.
  const saved=Object.fromEntries(Object.keys(google.env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,google.env);
  t.after(()=>{for(const [k,v] of Object.entries(saved)) v===undefined?delete process.env[k]:process.env[k]=v;});
  await sheets.deleteMonthlyExpenseRowsBySourceKey({rootDir:f.root,accountingMonth:MONTH,sourceKey:`workflow_transaction:${a.transactionNo}`,knownLocations:[]});
  assert.deepEqual([summary(),bills()],[[[b.transactionNo,107]],[[b.transactionNo,107]]]);
});
