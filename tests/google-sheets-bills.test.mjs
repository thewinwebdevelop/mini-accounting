import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeGoogle } from "../mcp/google.fixture.mjs";

const require = createRequire(import.meta.url);
const sheets = require("../forms/google-sheets.logic.js");
const { buildWorkflowTransactionSheetEntry } = require("../forms/local-server.logic.js");

const TAB = "2027-01 รายบิล";
const TX = "TXN-2027-01-0001";
const request = (bills, more = {}) => {
  const sum = key => (bills.reduce((n, b) => n + Math.round(Number(b[key] || 0) * 100), 0) / 100).toFixed(2);
  const net = (Number(sum("amountBeforeVat")) + Number(sum("vatAmount")) - Number(sum("withholdingTax"))).toFixed(2);
  return { documentKind: "expense_request", requestNo: "REQ-2027-01-0001", transactionNo: TX, accountingMonth: "2027-01", requestTitle: "ชุดเอกสารครบ", requesterName: "Owner",
    expenseLines: bills, expenseSet: { refId: "EXP20270101" }, requesterAccount: { bankName: "ธนาคารทดสอบ", accountNo: "1112223334", accountName: "Owner" },
    totals: { amountBeforeVat: sum("amountBeforeVat"), vatAmount: sum("vatAmount"), grossAmount: (Number(sum("amountBeforeVat")) + Number(sum("vatAmount"))).toFixed(2), withholdingTax: sum("withholdingTax"), netPayment: net }, ...more };
};
const BOXES = { billId: "A1", date: "2027-01-05", category: "วัสดุแพ็คสินค้า", description: "กล่อง", purpose: "แพ็คสินค้า", vendor: "ร้านกล่อง", billNo: "00123", amountBeforeVat: "1000.00", vatAmount: "70.00", withholdingTax: "0.00", attachmentNos: ["A1-001"] };
const INK = { billId: "A2", date: "2027-01-09", category: "อุปกรณ์สำนักงาน", description: "=1+1", purpose: "พิมพ์ใบปะหน้า", vendor: "ร้านหมึก", billNo: "B-2", amountBeforeVat: "500.10", vatAmount: "35.01", withholdingTax: "0.00", attachmentNos: ["A1-002", "A1-003"] };
const entryOf = (source, transactionNo = TX) => buildWorkflowTransactionSheetEntry({ transactionNo, accountingMonth: source.accountingMonth }, { ...source, transactionNo });

async function setup(t) {
  const google = await fakeGoogle(t);
  const saved = Object.fromEntries(Object.keys(google.env).map(k => [k, process.env[k]]));
  Object.assign(process.env, google.env);
  const rootDir = await mkdtemp(join(tmpdir(), "bill-rows-"));
  await google.connect(rootDir);
  t.after(async () => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v;
    await rm(rootDir, { recursive: true, force: true });
  });
  return { google, rootDir, record: entry => sheets.recordMonthlyExpense({ rootDir, entry }), tab: (name = TAB) => google.sheets()[name]?.slice(1) };
}

test("each bill gets its own row with category, VAT, transaction and Ref ID, beside the unchanged summary row", async t => {
  const { google, record, tab } = await setup(t);
  const result = await record(entryOf(request([BOXES, INK])));
  assert.deepEqual([result.syncStatus, result.sheetName, result.billSheetName, result.billRowCount], ["synced", "2027-01", TAB, 2]);
  const [head] = google.sheets()[TAB];
  const rows = tab().map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
  assert.deepEqual(rows.map(r => [r["รหัสบิล"], r["หมวด"], r["เดือนบัญชี"], r["Ref ID"], r["Transaction ID"], r["เลขเอกสาร"], r["วันที่บิล"], r["เลขบิล"], r["VAT"], r["ยอดจ่าย"], r["เลขไฟล์แนบ"]]), [
    ["A1", "วัสดุแพ็คสินค้า", "2027-01", "EXP20270101", TX, "REQ-2027-01-0001", "2027-01-05", "00123", 70, 1070, "A1-001"],
    ["A2", "อุปกรณ์สำนักงาน", "2027-01", "EXP20270101", TX, "REQ-2027-01-0001", "2027-01-09", "B-2", 35.01, 535.11, "A1-002, A1-003"]]);
  // A value that looks like a formula is stored as text, in a write that does not parse it.
  assert.equal(rows[1]["รายการ"], "=1+1");
  assert.match(head.at(-1), /^=SUM\(P2:P\)$/);
  // The summary keeps its 14 columns and one row. Its total is not part of the month's total.
  const summary = google.sheets()["2027-01"];
  assert.deepEqual([summary.length, summary[0].length, summary[1][12]], [2, 14, 1605.11]);
  assert.equal(rows.reduce((n, r) => n + r["ยอดจ่าย"] * 100, 0), 160511);
  assert.doesNotMatch(JSON.stringify(google.sheets()), /1112223334/);
});

test("recording again corrects the rows, and never adds to them", async t => {
  const { record, tab, google } = await setup(t);
  await record(entryOf(request([BOXES, INK])));
  const other = entryOf(request([{ ...BOXES, billId: "A1" }], { requestNo: "REQ-2027-01-0002" }), "TXN-2027-01-0002");
  await Promise.all([record(entryOf(request([BOXES, INK]))), record(other), record(entryOf(request([BOXES, INK])))]);
  assert.deepEqual(tab().map(r => r[0] + r[1]).sort(), [`workflow_transaction:${TX}A1`, `workflow_transaction:${TX}A2`, "workflow_transaction:TXN-2027-01-0002A1"]);
  await record(entryOf(request([{ ...INK, category: "หมึก" }])));
  assert.deepEqual(tab().map(r => [r[4], r[1], r[7]]), [[TX, "A2", "หมึก"], ["TXN-2027-01-0002", "A1", "วัสดุแพ็คสินค้า"]]);
  assert.equal(google.sheets()["2027-01"].length, 3);
});

test("an interrupted write is never reported as recorded, and a retry completes it without extra rows", async t => {
  const { record, tab, google } = await setup(t);
  const entry = entryOf(request([BOXES, INK]));
  // The bills cannot be added after the summary row was.
  google.state.fail = (method, path) => path.includes("รายบิล") && path.endsWith(":append");
  await assert.rejects(record(entry), /fake outage/);
  assert.deepEqual([google.sheets()["2027-01"].length, tab().length], [2, 0]);
  // Added, but reading them back fails.
  let appended = false;
  google.state.fail = (method, path) => {
    if (path.includes("รายบิล") && path.endsWith(":append")) appended = true;
    return appended && method === "GET";
  };
  await assert.rejects(record(entry), /fake outage/);
  assert.equal(tab().length, 2);
  google.state.fail = null;
  await record(entry);
  assert.deepEqual([google.sheets()["2027-01"].length, tab().length], [2, 2]);
});

test("bills that do not add up to the request write nothing", async t => {
  const { record, google } = await setup(t);
  const source = request([BOXES, INK]);
  source.totals.netPayment = "1605.12";
  await assert.rejects(record(entryOf(source)), { code: "BILL_ROWS_MISMATCH", message: /1605\.11 บาท ไม่ตรงกับเอกสาร 1605\.12/ });
  assert.deepEqual(google.sheets(), {});
});

test("bills that cannot all be read back are an error, even when writing seemed to work", async t => {
  const { rootDir, google } = await setup(t);
  const entry = entryOf(request([BOXES, INK]));
  // The sheet says it stored both bills but shows one.
  const fetchImpl = async (url, options) => {
    const response = await fetch(url, options);
    if (!String(url).includes("UNFORMATTED_VALUE")) return response;
    const body = await response.json();
    return new Response(JSON.stringify({ values: body.values.slice(0, 2) }), { status: 200 });
  };
  await assert.rejects(sheets.recordMonthlyExpense({ rootDir, entry, fetchImpl }), { code: "BILL_ROWS_MISMATCH", message: /แท็บรายบิลมี 1 แถว/ });
  assert.equal(google.sheets()[TAB].length, 3);
});

test("other documents get one row, or one per line with amounts; months before the start get none", async t => {
  const { record, tab, google } = await setup(t);
  const single = request([BOXES], { expenseSet: undefined, requestNo: "REQ-2027-01-0003" });
  await record(entryOf({ ...single, expenseLines: [{ category: "ค่าขนส่ง", description: "ไม่มียอดรายบรรทัด" }], totals: single.totals }, "TXN-2027-01-0003"));
  assert.deepEqual(tab().map(r => [r[1], r[3], r[7], r[15]]), [["1", "", "ค่าขนส่ง", 1070]]);
  const receipt = { documentKind: "substitute_receipt", receiptNo: "SR-2027-01-0001", accountingMonth: "2027-01", payeeName: "ผู้ขับ", receiptTitle: "ค่าส่ง", receiptDate: "2027-01-07", totals: { totalAmount: "88.00" } };
  await record(entryOf(receipt, "TXN-2027-01-0004"));
  assert.deepEqual(tab()[1].slice(4, 7).concat(tab()[1][15]), ["TXN-2027-01-0004", "SR-2027-01-0001", "2027-01-07", 88]);
  await record(entryOf(request([BOXES], { expenseSet: undefined, accountingMonth: "2026-12", requestNo: "REQ-2026-12-0001" }), "TXN-2026-12-0001"));
  assert.deepEqual(Object.keys(google.sheets()).sort(), ["2026-12", "2027-01", TAB]);
});

test("a set of a month before the start shows its bills, and that month still counts from the summary rows", async t => {
  const { record, tab, google, rootDir } = await setup(t);
  const OLD = "2026-11", BILLS = "2026-11 รายบิล", SET = "TXN-2026-11-0002";
  await record(entryOf(request([INK], { expenseSet: undefined, accountingMonth: OLD, requestNo: "REQ-2026-11-0001" }), "TXN-2026-11-0001"));
  assert.equal(google.sheets()[BILLS], undefined);
  const before = structuredClone(google.sheets()[OLD]);
  const set = entryOf(request([BOXES, INK], { accountingMonth: OLD, requestNo: "REQ-2026-11-0002", expenseSet: { refId: "EXP20261101" } }), SET);
  const recorded = await record(set);
  await record(set);
  assert.deepEqual([recorded.billSheetName, recorded.billRowCount], [BILLS, 2]);
  // The earlier job keeps its row as it was and gets no bill row.
  assert.deepEqual(google.sheets()[OLD].slice(0, 2), before);
  assert.deepEqual(tab(BILLS).map(r => [r[1], r[3], r[4], r[15]]), [["A1", "EXP20261101", SET, 1070], ["A2", "EXP20261101", SET, 535.11]]);
  // The total beside the bills reads the summary tab, where the set is one row.
  const [label, formula] = google.sheets()[BILLS][0].slice(-2);
  assert.deepEqual([label, formula], ["ยอดค่าใช้จ่ายของเดือน (นับจากแท็บ 2026-11 เท่านั้น)", "=SUM('2026-11'!M2:M)"]);
  assert.deepEqual(google.sheets()[OLD].slice(1).map(r => r[12]), [535.11, 1605.11]);
  const result = await sheets.deleteMonthlyExpenseRowsBySourceKey({ rootDir, accountingMonth: OLD, sourceKey: `workflow_transaction:${SET}`, knownLocations: [{ spreadsheetId: recorded.spreadsheetId, sheetName: OLD }] });
  assert.equal(result.status, "deleted");
  assert.deepEqual([tab(BILLS), google.sheets()[OLD]], [[], before]);
});

test("cancelling removes the bills together with the summary row", async t => {
  const { record, tab, google, rootDir } = await setup(t);
  const recorded = await record(entryOf(request([BOXES, INK])));
  await record(entryOf(request([BOXES], { requestNo: "REQ-2027-01-0002" }), "TXN-2027-01-0002"));
  const remove = knownLocations => sheets.deleteMonthlyExpenseRowsBySourceKey({ rootDir, accountingMonth: "2027-01", sourceKey: `workflow_transaction:${TX}`, knownLocations });
  google.state.fail = (method, path, body) => path.endsWith(":batchUpdate") && body.requests.length === 2;
  await assert.rejects(remove([]), { code: "MONTHLY_EXPENSE_BATCH_DELETE_FAILED" });
  google.state.fail = null;
  const result = await remove([{ spreadsheetId: recorded.spreadsheetId, sheetName: "2027-01" }]);
  assert.equal(result.status, "deleted");
  assert.deepEqual([tab().map(r => r[4]), google.sheets()["2027-01"].slice(1).map(r => r[4])], [["TXN-2027-01-0002"], ["TXN-2027-01-0002"]]);
  assert.equal((await remove([])).status, "not_found");
});
