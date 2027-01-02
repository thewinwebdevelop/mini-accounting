import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import workflowState from "../forms/line-workflow-state.logic.js";
import sets from "../forms/expense-set.logic.js";
import duplicates from "../forms/expense-duplicates.logic.js";

const { transition } = workflowState;
const template = { templateId: "t", name: "ชุด", documentSteps: [{ stepId: "s1", documentKind: "expense_request" }, { stepId: "s2", documentKind: "payment_voucher" }] };
const empty = (id) => ({ id, state: "ready", revision: 1, templateSnapshot: template, set: { title: id, businessPurpose: "งวด", requesterName: "Owner", accountingMonth: "2026-09" }, bills: [], evidenceIds: [], evidenceHashes: [], evidenceTypes: {}, evidenceSteps: {}, evidenceNames: {} });
const file = (n) => ({ evidenceId: `e${n}`, hash: String(n).repeat(64).slice(0, 64), name: `${n}.png`, evidenceType: "receipt" });
const bill = (n, more = {}) => ({ documentNo: `B-${n}`, vendorName: `ร้าน ${n}`, expenseDate: `2026-09-0${n}`, category: "อื่น ๆ", purpose: "ใช้งาน", amountBeforeVat: "100", vatAmount: "7", paidAmount: "107", ...more });
const add = (batch, n, more) => ({ ...batch, ...sets.changeSet(batch, { type: "bill", billId: String(n), bill: bill(n, more), files: [file(n)] }) });

test("bills 5, 6 and 9 keep their own dates and move with their files and totals", () => {
  const a = [5, 6, 9].reduce((batch, n) => add(batch, n), empty("a"));
  assert.deepEqual(sets.expenseLines(a).map((line) => line.date), ["2026-09-05", "2026-09-06", "2026-09-09"]);
  assert.deepEqual(sets.checkSet(a), { errors: [], warnings: [] });
  const moved = sets.moveBills(a, empty("b"), ["9"]);
  const [from, to] = [{ ...a, ...moved.from }, { ...empty("b"), ...moved.to }];
  assert.deepEqual([sets.setSummary(from).netPayment, sets.setSummary(to).netPayment], ["214.00", "107.00"]);
  assert.deepEqual([from.evidenceIds, to.evidenceIds], [["e5", "e6"], ["e9"]]);
  assert.throws(() => sets.moveBills(from, to, ["9"]), /ไม่พบบิล 9/);
});

test("a bill without date, category or purpose, or with an unexplained difference, blocks the request", () => {
  for (const [more, message] of [[{ expenseDate: "" }, /วันที่/], [{ category: "" }, /หมวด/], [{ purpose: "" }, /จุดประสงค์/], [{ paidAmount: "100" }, /ระบุหมายเหตุ/]]) {
    assert.match(sets.checkSet(add(empty("a"), 5, more)).errors.join(), message);
  }
  assert.deepEqual(sets.checkSet(add(empty("a"), 5, { paidAmount: "100", note: "ส่วนลดหน้าร้าน" })).errors, []);
  const other = sets.checkSet(add(empty("a"), 5, { expenseDate: "2026-08-31" }));
  assert.deepEqual(other.errors, []);
  assert.match(other.warnings.join(), /ไม่อยู่ในเดือนบัญชี/);
});

test("a bill without a file is kept as a draft, but the request names it and is not sent", () => {
  const noFile = (batch, n, billId = String(n)) => ({ ...batch, ...sets.changeSet(batch, { type: "bill", billId, bill: bill(n), files: [] }) });
  const batch = noFile(add(empty("a"), 5), 6);
  assert.equal(sets.setSummary(batch).billCount, 2);
  const { errors, warnings } = sets.checkSet(batch);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /6.*ยังไม่มีไฟล์แนบ/);
  assert.deepEqual(warnings, []);
  assert.deepEqual(sets.checkSet({ ...batch, ...sets.changeSet(batch, { type: "bill", billId: "6", bill: {}, files: [file(6)] }) }).errors, []);
});

test("a repeat needs the same seller; numbers and company words are compared in one form", () => {
  const batch = (id, n, more) => add(empty(id), n, more);
  const records = duplicates.expenseRecords({ batches: [batch("a", 1, { vendorName: "บริษัท กระดาษดี จำกัด", documentNo: "INV-1" })] });
  const find = (more, n = 2) => duplicates.findDuplicates(duplicates.expenseRecords({ batches: [batch("b", n, more)] })[0], records).length;
  assert.equal(find({ vendorName: "กระดาษดี", documentNo: "inv-1" }), 1);
  assert.equal(find({ vendorName: "ร้านอื่น", documentNo: "INV-1" }), 0);
  assert.equal(find({ vendorName: "กระดาษดี", documentNo: "INV-2" }, 1), 0);
  // Without a number the date, amount and seller decide.
  assert.equal(find({ vendorName: "กระดาษดี", documentNo: "" }, 1), 1);
  assert.equal(find({ vendorName: "กระดาษดี", documentNo: "" }, 2), 0);
});

test("a receipt being submitted is compared by quantity and unit cost before it has totals", () => {
  const receipt = (receiptNo, more) => duplicates.documentRecord({ documentKind: "substitute_receipt", receiptNo, receiptDate: "2026-10-09", payeeName: "คนขับ ก", lines: [{ description: "ส่งของ", quantity: "2", unitCost: "150" }], ...more });
  const saved = receipt("SR-2026-10-0001", { totals: { totalAmount: "300.00" } });
  assert.equal(duplicates.findDuplicates(receipt("SR-2026-10-0002"), [saved]).length, 1);
  assert.equal(duplicates.findDuplicates(receipt("SR-2026-10-0002", { lines: [{ quantity: "1", unitCost: "150" }] }), [saved]).length, 0);
});

test("the file picker adds to the chosen files and leaves out empty and repeated ones", async () => {
  const context = vm.createContext({ window: {} });
  vm.runInContext(await readFile(new URL("../forms/file-picker.browser.js", import.meta.url), "utf8"), context);
  const picked = (name, size = 1) => ({ name, size, lastModified: 1 });
  const merged = context.window.FilePicker.mergeFiles([picked("a"), picked("b"), picked("c")], [picked("c"), picked("d"), picked("e"), picked("empty", 0)]);
  assert.equal(merged.map((one) => one.name).join(), "a,b,c,d,e");
});

test("buying the same stock item again is not a repeat, but the same bill number is", () => {
  const receipt = (receiptNo, unitCost, line = {}, rest = {}) => ({ documentKind: "substitute_receipt", receiptNo, status: "pending_approval", payeeName: "ร้านสินค้า", receiptDate: "2026-10-09",
    lines: [{ stockSkuId: "7", sku: "SKU-12345-A", description: "SKU-12345-A - เสื้อ", quantity: "2", unitCost, ...line }], ...rest });
  const find = (target, original) => duplicates.findDuplicates(duplicates.documentRecord(target), duplicates.expenseRecords({ documents: [original] })).map((r) => r.id);
  assert.deepEqual(find(receipt("SR-2", "170"), receipt("SR-1", "125")), []);
  assert.deepEqual(find(receipt("SR-2", "125"), receipt("SR-1", "125")), ["SR-1"]);
  assert.deepEqual(find(receipt("SR-2", "170", { note: "บิล INV-20931" }), receipt("SR-1", "125", {}, { receiptTitle: "ค่าสินค้า INV-20931" })), ["SR-1"]);
});

test("a slip is matched by its Ref ID, payee, amount and date, and only some differences may be accepted", () => {
  const batch = { ...add(empty("slip"), 1), refId: "EXP20260901", set: { ...empty("x").set, requesterName: "นาย สมมติ ตัวอย่าง" } };
  const slip = { refId: "EXP20260901", payeeName: "MR. x", amount: "107.00", date: "2026-10-02" };
  const compare = (more) => sets.compareSlip(batch, { ...slip, payeeName: "สมมติ  ตัวอย่าง", ...more }, { approvedDate: "2026-10-01" }).map((m) => [m.field, m.ownerMayAccept]);
  assert.deepEqual(compare(), []);
  assert.deepEqual(compare({ amount: "107" }), []);
  assert.deepEqual(compare({ amount: "107.01" }), [["amount", false]]);
  assert.deepEqual(compare({ payeeName: "คนอื่น" }), [["payeeName", true]]);
  assert.deepEqual(compare({ payeeName: "ร้าน 1" }), [["payeeName", false]]);
  assert.deepEqual(compare({ refId: "" }), [["refId", true]]);
  assert.deepEqual(compare({ date: "2026-09-30" }), [["date", true]]);
  assert.deepEqual(["ค่าของ exp20260901 ก.ย.", "EXP2026090112", "XEXP20260901", "", null].map(sets.slipRef), ["EXP20260901", "", "", "", ""]);
  // The same transfer, photographed again, still has the bank's reference.
  const keys = (sha256, reference) => sets.slipKeys({ sha256, reference });
  assert.equal(keys("a", "ab-12 34")[1], keys("b", "AB1234")[1]);
  assert.deepEqual(keys("a", " - "), ["file:a"]);
});

test("one slip belongs to one set until it is settled or the owner discards it", () => {
  const actor = { userId: "u", role: "owner" };
  const state = { batches: Object.fromEntries(["a", "b"].map((id) => [id, { id, refId: id.toUpperCase(), transactionNo: `TXN-${id}`, ownerUserId: "u", source: "assistant", revision: 1 }])), jobs: {}, events: {}, checkpoints: {} };
  const run = (method, args) => transition(state, method, { actor, ...args });
  const record = (id, keys, status = "waiting") => run("recordSlip", { id, slip: { keys, status, date: "2026-10-01" } });
  record("a", ["file:1", "ref:X"]);
  assert.throws(() => record("b", ["file:2", "ref:X"]), /ใช้กับชุด A \(TXN-a\)/);
  assert.equal(state.batches.b.slip, undefined);
  record("a", ["file:1", "ref:Y"]);
  run("settleSlip", { id: "a", keys: ["file:1", "ref:Y"] });
  assert.equal(state.batches.a.slip.status, "closed");
  assert.deepEqual(Object.keys(state.slips), ["file:1", "ref:Y"]);
  assert.throws(() => run("discardSlip", { id: "a", reason: "r" }), /ไม่มีสลิป/);
  record("b", ["file:2", "ref:Z"]);
  run("discardSlip", { id: "b", reason: "ผิดชุด", at: "t", by: "Owner" });
  assert.equal(state.batches.b.slip, null);
  assert.deepEqual([state.batches.b.slipHistory[0].status, run("findSlip", { keys: ["ref:Z"] })], ["discarded", null]);
});
