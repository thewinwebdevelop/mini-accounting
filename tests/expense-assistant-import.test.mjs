import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
const require = createRequire(import.meta.url);
const {expenseAssistant} = require("../forms/expense-assistant.logic.js");
const {expenseRecords} = require("../forms/expense-duplicates.logic.js");
const {transition,bindStore} = require("../forms/line-workflow-state.logic.js");

const template = {templateId:"director_expense_transfer",name:"T",documentSteps:[{stepId:"s1",documentKind:"expense_request"}]};
const actor = {userId:"owner-1"};
function setup() {
  const state = {};
  const store = bindStore(async (method,args) => structuredClone(transition(state,method,args)));
  const transactions = {};
  const workflow = {store,
    duplicateRecords:async () => expenseRecords({batches:await store.listExpenseBatches({})}),
    native:() => ({workflowStatus:async ({batch}) => {
      if (!batch.transactionNo) return null;
      if (!transactions[batch.transactionNo]) throw Object.assign(new Error("read failed"),{statusCode:503});
      return {workflowStatus:transactions[batch.transactionNo]};
    }}),
    importAssistant:async ({body}) => {
      const batch = await store.beginAssistantImport({actor,requestId:body.requestId,digest:JSON.stringify(body.files),template});
      const b = state.batches[batch.id];
      if (b.state === "collecting") Object.assign(b,{state:"needs_review",extractedContext:body.extraction});
      return {batch:structuredClone(b),edits:{...body.extraction.fields,lines:body.extraction.lines},files:[],workflowUrl:""};
    }};
  const run = (files = "v1",fields = {}) => expenseAssistant({actor,workflow,templates:async () => [template],
    body:{action:"import",templateId:template.templateId,files,extraction:{fields:{documentNo:"INV-1",vendorName:"Shop",...fields},
      lines:[{description:"x",quantity:"1",unitCost:"1",amountBeforeVat:"1",vatAmount:"0"}]}}});
  // As after a first draft: the batch stays "manual" whatever happens to its transaction.
  const start = (id,no,status = "in_progress") => {
    Object.assign(state.batches[id],{state:"manual",transactionNo:no});
    transactions[no] = status;
  };
  return {state,transactions,run,start,count:() => Object.keys(state.batches).length};
}

for (const status of ["in_progress","completed","cancellation_pending"])
  test(`a bill whose workflow is ${status} cannot be imported as a new one`,async () => {
    const t = setup();
    const first = await t.run();
    t.start(first.batchId,"TXN-1",status);
    await assert.rejects(t.run("v2"),{statusCode:409});
    // The same number under another vendor identity points at the existing one.
    assert.deepEqual(await t.run("v2",{taxId:"123"}).then(r => [r.existing,r.batchId]),[true,first.batchId]);
    assert.equal(t.count(),1);
  });

test("a cancelled bill starts over once, repeatedly if cancelled again",async () => {
  const t = setup();
  const ids = [(await t.run()).batchId];
  for (const n of [1,2]) {
    t.start(ids.at(-1),`TXN-${n}`,"cancelled");
    const [a,b] = await Promise.all([t.run(),t.run()]);
    assert.equal(a.batchId,b.batchId);
    assert.ok(!ids.includes(a.batchId));
    assert.deepEqual(a.restartedFrom,{batchId:ids.at(-1),transactionNo:`TXN-${n}`});
    ids.push(a.batchId);
    assert.equal((await t.run()).batchId,a.batchId);
    await assert.rejects(t.run("other"),{statusCode:409});
    assert.equal(t.count(),n + 1);
  }
  t.start(ids.at(-1),"TXN-3","completed");
  assert.equal((await t.run()).batchId,ids.at(-1));
  assert.equal(t.count(),3);
});

test("a replacement started elsewhere still blocks a second one",async () => {
  const t = setup();
  const first = await t.run();
  t.start(first.batchId,"TXN-1","cancelled");
  t.state.batches.web = {...structuredClone(t.state.batches[first.batchId]),id:"web",importRequestId:"web",transactionNo:"TXN-2"};
  t.transactions["TXN-2"] = "in_progress";
  assert.deepEqual(await t.run().then(r => [r.existing,r.batchId]),[true,"web"]);
  t.transactions["TXN-2"] = "cancelled";
  assert.equal((await t.run()).state,"needs_review");
  assert.equal(t.count(),3);
});

test("an unreadable transaction never counts as cancelled",async () => {
  const t = setup();
  const first = await t.run();
  t.start(first.batchId,"TXN-1");
  delete t.transactions["TXN-1"];
  await assert.rejects(t.run("v2"),{statusCode:503});
  assert.equal(t.count(),1);
});
