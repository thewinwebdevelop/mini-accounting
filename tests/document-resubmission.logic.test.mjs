import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pdfText } from "../e2e/fixtures/pdf-text.mjs";

const require = createRequire(import.meta.url);
const logic = require("../forms/local-server.logic.js");
const { buildWorkflowDocumentPayload } = require("../forms/workflow-document.logic.js");
const { createDocumentSigning } = require("../forms/document-signing.logic.js");

const FEB2 = "2027-02-02T03:00:00.000Z";
// 3 February in Thailand, still 2 February in UTC.
const FEB3 = "2027-02-02T18:00:00.000Z";
const people = { reviewer: { userId: "a1", name: "ผู้ตรวจ ตั้งค่า", position: "นักบัญชี" }, payer: { userId: "a2", name: "ผู้จ่าย ตั้งค่า", position: "การเงิน" } };
const company = async () => ({ legalName: "บริษัททดสอบ", taxId: "", branch: "", address: "" });

async function setup(t) {
  const rootDir = await mkdtemp(join(tmpdir(), "resubmit-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date"], now: new Date(FEB2) });
  const settings = { ...people };
  const signing = createDocumentSigning({ signerFor: async role => settings[role] || null, accountOf: async () => null });
  return { rootDir, settings, signing, at: time => t.mock.timers.setTime(Date.parse(time)), common: { rootDir, signing, companySettingsResolver: company } };
}
const printed = async result => pdfText(await readFile(result.pdfFiles[0].absolutePath || join(result.absoluteFolderPath, "pdf", result.pdfFiles[0].fileName)));

const KINDS = {
  request: {
    first: { accountingMonth: "2027-01", requestTitle: "ค่าส่ง", requestType: "reimbursement", requesterName: "ผู้เบิก", requesterRole: "ทดสอบ", expenseDate: "2027-01-05", businessPurpose: "ทดสอบ", paymentTargetName: "ผู้เบิก",
      expenseLines: [{ date: "2027-01-05", category: "ค่าส่ง/ขนส่ง", description: "ค่าส่ง", vendor: "ร้าน", amountBeforeVat: "100", vatAmount: "0", withholdingTax: "0" }] },
    edit: { expenseLines: [{ date: "2027-01-05", category: "ค่าส่ง/ขนส่ง", description: "ค่าส่ง", vendor: "ร้าน", amountBeforeVat: "120", vatAmount: "0", withholdingTax: "0" }] },
    number: "requestNo", save: logic.saveExpenseSubmission, read: logic.getSubmittedExpenseRequest, file: "submission.json", signer: "ผู้ขอเบิก",
    uploads: [{ evidenceKey: "receipt", originalName: "r.jpg", type: "image/jpeg", buffer: Buffer.from("receipt") }],
  },
  certificate: {
    first: { accountingMonth: "2027-01", receiptType: "expense", receiptTitle: "รับรอง", requesterName: "ผู้รับรอง", requesterRole: "ทดสอบ", receiptDate: "2027-01-05", businessPurpose: "ทดสอบ", noReceiptReason: "ไม่มีใบเสร็จ", payeeName: "ร้าน", paymentDate: "2027-01-05", certificationAccepted: true,
      lines: [{ date: "2027-01-05", itemName: "ค่าส่ง", description: "ค่าส่ง", quantity: "1", unitCost: "100", totalCost: "100" }] },
    edit: { receiptTitle: "รับรอง ฉบับแก้" },
    number: "receiptNo", save: options => logic.saveSubstituteReceiptSubmission({ ...options, createStockMovements: false }), read: logic.getSubmittedSubstituteReceipt, file: "substitute-receipt.json",
    uploads: [{ evidenceKey: "paymentSlip", originalName: "s.jpg", type: "image/jpeg", buffer: Buffer.from("slip") }],
  },
};

for (const [name, kind] of Object.entries(KINDS)) test(`a changed ${name} that waits is dated the day it was sent again`, async t => {
  const { rootDir, common, at } = await setup(t);
  const no = (await kind.save({ ...common, payload: kind.first, uploads: kind.uploads }))[kind.number];
  const stored = async () => (await kind.read(rootDir, no)).payload;
  assert.equal((await stored()).submittedAt, FEB2);
  if (name === "request") await logic.reviewExpenseRequest({ rootDir, requestNo: no, userId: "a1", reviewedBy: "A" });
  const reviewed = (await stored()).signers;

  at(FEB3);
  // Saved again without a change: the same submission, and its review stays.
  const sent = [];
  await kind.save({ ...common, payload: { [kind.number]: no, ...(name === "request" ? { requestTitle: "ค่าส่ง" } : { receiptTitle: "รับรอง" }) }, onServerFields: fields => sent.push(fields) });
  assert.equal((await stored()).submittedAt, FEB2);
  assert.deepEqual((await stored()).signers, reviewed);

  const result = await kind.save({ ...common, payload: { [kind.number]: no, ...kind.edit }, onServerFields: fields => sent.push(fields) });
  const after = await stored();
  assert.equal(after.submittedAt, FEB3);
  assert.equal(after.signers.reviewer?.reviewedAt, undefined);
  assert.deepEqual(after.statusHistory.map(entry => [entry.note, entry.changedAt, entry.previousSubmittedAt]), [["submitted", FEB2, undefined], ["resubmitted", FEB3, FEB2]]);
  // The cloud copy of a web save gets the same.
  assert.deepEqual([sent.at(-1).submittedAt, sent.at(-1).statusHistory], [FEB3, after.statusHistory]);
  const text = await printed(result);
  assert.ok(text.includes("วันที่ 2027-02-03"), text);
  assert.ok(!text.includes("วันที่ 2027-02-02"), text);
});

test("a document sent before names were printed keeps its date and layout when it is changed", async t => {
  const { rootDir, common, at } = await setup(t);
  const { request: kind } = KINDS;
  const saved = await kind.save({ ...common, payload: kind.first, uploads: kind.uploads });
  const file = join(saved.absoluteFolderPath, "data", kind.file);
  const old = JSON.parse(await readFile(file, "utf8"));
  delete old.signers; delete old.submittedAt;
  await writeFile(file, JSON.stringify(old));
  at(FEB3);
  const result = await kind.save({ ...common, payload: { requestNo: saved.requestNo, ...kind.edit, signerNames: { reviewer: { name: "ก", position: "ข" } } } });
  const after = (await kind.read(rootDir, saved.requestNo)).payload;
  assert.deepEqual([after.signers, after.submittedAt, after.signerNames, after.statusHistory.length], [undefined, undefined, undefined, 1]);
  assert.doesNotMatch(await printed(result), /2027-02-0[23]|ผู้ตรวจ ตั้งค่า/);
});

async function voucher(t) {
  const context = await setup(t);
  const typed = { payer: { name: "ผู้จ่าย เฉพาะใบ", position: "เฉพาะใบ" } };
  const data = { documentKind: "payment_voucher", accountingMonth: "2027-01", sequence: 1, documentDate: "2027-01-31", title: "จ่าย", requesterName: "ผู้จัดทำ", payeeName: "ผู้เบิก", businessPurpose: "ทดสอบ", status: "draft",
    lines: [{ description: "จ่าย", quantity: 1, unitCost: 100 }], company: await company(), signerNames: typed };
  const made = await logic.saveWorkflowDocument({ ...context.common, payload: buildWorkflowDocumentPayload(data) });
  const id = { rootDir: context.rootDir, documentKind: "payment_voucher", documentNo: made.documentNo };
  const stored = async () => (await logic.getWorkflowDocument(id.rootDir, id.documentKind, id.documentNo)).payload;
  await logic.submitWorkflowDocument({ ...id, submittedBy: "ผู้จัดทำ", signing: context.signing });
  const save = async change => logic.saveWorkflowDocument({ ...context.common, payload: buildWorkflowDocumentPayload({ ...(await stored()), ...change }) });
  return { ...context, id, stored, save };
}

test("clearing the payer typed for one voucher prints the payer of the settings, and the edit is a new submission", async t => {
  const { at, stored, save, id, settings } = await voucher(t);
  assert.equal((await stored()).signers.payer.name, "ผู้จ่าย เฉพาะใบ");
  at(FEB3);
  await save({});
  assert.equal((await stored()).submittedAt, FEB2);
  let result = await save({ signerNames: {} });
  let after = await stored();
  assert.deepEqual([after.signers.payer, after.signerNames, after.submittedAt, after.statusHistory.at(-1).previousSubmittedAt], [people.payer, undefined, FEB3, FEB2]);
  let text = await printed(result);
  assert.ok(text.includes("ผู้จ่าย ตั้งค่า") && text.includes("วันที่ 2027-02-03") && !text.includes("เฉพาะใบ"), text);

  // Nobody in the settings either: the box is blank, and the user is told.
  settings.payer = null;
  await save({ signerNames: { payer: { name: "ผู้จ่าย เฉพาะใบ", position: "เฉพาะใบ" } } });
  result = await save({ signerNames: {} });
  assert.match(result.warnings.join(), /ยังไม่ได้ตั้งผู้จ่ายเงิน/);
  after = await stored();
  assert.deepEqual(after.signers, {});
  text = await printed(result);
  assert.ok(text.includes("ลงชื่อผู้จ่ายเงิน") && !/เฉพาะใบ|ตั้งค่า/.test(text), text);

  // After the approval the saved name stays the printed one.
  await logic.approveWorkflowDocument({ ...id, approvedBy: "เจ้าของ" });
  await save({ signerNames: { payer: { name: "เปลี่ยนทีหลัง", position: "ก" } } });
  assert.equal((await stored()).signerNames, undefined);
});

test("a monthly voucher without a payer can neither be changed to that nor be closed", async t => {
  const { rootDir, common, signing, settings } = await setup(t);
  settings.payer = null;
  await assert.rejects(signing({ documentKind: "payment_voucher", payload: { signerNames: {} }, inSet: true }), { statusCode: 409, code: "SIGNING_SETTINGS_MISSING", message: /ยังไม่ได้ตั้งผู้จ่ายเงิน/ });
  const made = await logic.saveWorkflowDocument({ ...common, payload: { ...buildWorkflowDocumentPayload({ documentKind: "payment_voucher", accountingMonth: "2027-01", sequence: 2, documentDate: "2027-01-31", title: "จ่าย", requesterName: "ก", payeeName: "ก", businessPurpose: "ก", lines: [{ description: "ก", quantity: 1, unitCost: 100 }] }), status: "approved", signers: {}, setRef: { refId: "EXP20270101", requestNo: "REQ-2027-01-0001", bills: [] } } });
  const id = { rootDir, documentKind: "payment_voucher", documentNo: made.documentNo };
  await assert.rejects(logic.completeWorkflowDocument(id), { statusCode: 409, message: /ยังไม่ได้ตั้งผู้จ่ายเงิน/ });
  assert.equal((await logic.getWorkflowDocument(rootDir, id.documentKind, id.documentNo)).payload.status, "approved");
});
