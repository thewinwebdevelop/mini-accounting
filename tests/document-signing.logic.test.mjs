import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { createPaymentAccounts, hideAccountNo } = require("../forms/payment-account.logic.js");
const { assertMatchesSet, cleanSignerNames, createDocumentSigning, lastSubmittedAt, setDocumentDate, SET_DATE_FIELDS } = require("../forms/document-signing.logic.js");
const { slipFields } = require("../forms/voucher-slip.logic.js");
const { validateWorkflowDocumentPayload } = require("../forms/workflow-document.logic.js");
const { createDocumentApprovers } = require("../forms/document-approver.logic.js");
const { nextRefId, REF_ID, certificateLines, billPeriod } = require("../forms/expense-set.logic.js");

const fails = (work, statusCode, message) => assert.rejects(work, error => error.statusCode === statusCode && message.test(error.message));
const stops = (work, message) => assert.throws(work, error => error.statusCode === 409 && message.test(error.message));
const account = { bankName: "ธนาคารตัวอย่าง", accountNo: "000-0-00123-4", accountName: "Owner" };
const employee = { userId: "employee-a", role: "employee" };
async function root(t) {
  const rootDir = await mkdtemp(join(tmpdir(), "signing-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  return rootDir;
}

test("a user keeps their own bank account and every change of it", async t => {
  let time = "2027-01-01T00:00:00.000Z";
  const accounts = createPaymentAccounts({ rootDir: await root(t), now: () => new Date(time) });
  assert.deepEqual(await accounts.read(employee), { revision: 0, account: null, history: [] });
  assert.equal(await accounts.accountOf("employee-a"), null);
  for (const [change, message] of [[{ bankName: " " }, /ธนาคาร/], [{ accountNo: "12345" }, /10-15 หลัก/], [{ accountNo: "00000012ab" }, /10-15 หลัก/], [{ accountNo: "1".repeat(16) }, /10-15 หลัก/], [{ accountName: "" }, /ชื่อบัญชี/]])
    await fails(accounts.save(employee, { revision: 0, account: { ...account, ...change } }), 400, message);

  let state = await accounts.save(employee, { revision: 0, account });
  assert.deepEqual([state.revision, state.account.accountNo], [1, "0000001234"]);
  // The same account again is not a change. An old page cannot overwrite a newer account.
  assert.equal((await accounts.save(employee, { revision: 1, account })).revision, 1);
  await fails(accounts.save(employee, { revision: 0, account }), 409, /โหลดหน้าใหม่/);
  time = "2027-02-01T00:00:00.000Z";
  state = await accounts.save(employee, { revision: 1, account: { ...account, accountNo: "0000005678" } });
  assert.deepEqual(state.history.map(row => [row.last4, row.changedAt.slice(0, 7)]), [["5678", "2027-02"], ["1234", "2027-01"]]);
  assert.ok(!JSON.stringify(state.history).includes("0000001234"));

  assert.match(await accounts.changeSince("employee-a", "2027-01-15T00:00:00.000Z"), /ลงท้าย 1234 → .*ลงท้าย 5678/);
  assert.equal(await accounts.changeSince("employee-a", "2027-02-15T00:00:00.000Z"), "");
  // Nobody reads another user's account here, not even an owner.
  assert.equal((await accounts.read({ userId: "boss", role: "owner" })).account, null);
  await fails(accounts.read({ role: "owner" }), 401, /เข้าสู่ระบบ/);
});

test("the full number is for its owner and for people who prepare or approve the request", () => {
  const payload = { requestNo: "R", ownerUserId: "employee-a", requesterAccount: { userId: "employee-a", bankName: "B", accountNo: "0000001234", last4: "1234" } };
  const sees = (auth, record) => JSON.stringify(hideAccountNo(record, auth)).includes("0000001234");
  // Local records are nested, cloud records are flattened and may hold both.
  for (const record of [{ requestNo: "R", payload }, payload, { ...payload, payload }]) {
    for (const auth of [employee, { userId: "x", role: "owner" }, { userId: "x", role: "accounting" }, { userId: "x", role: "admin" }]) assert.equal(sees(auth, record), true, auth.role);
    for (const auth of [{ userId: "employee-b", role: "employee" }, { role: "employee" }, undefined]) assert.equal(sees(auth, record), false);
    assert.ok(JSON.stringify(hideAccountNo(record, undefined)).includes('"last4":"1234"'));
  }
  assert.equal(payload.requesterAccount.accountNo, "0000001234");
  assert.deepEqual(hideAccountNo({ requestNo: "R" }, undefined), { requestNo: "R" });
});

test("a monthly set waits for what is missing, any other document is sent with a warning", async () => {
  const people = { reviewer: { userId: "a", name: "ผู้ตรวจ", position: "บัญชี" }, payer: { userId: "b", name: "ผู้จ่าย", position: "การเงิน" } };
  const signing = (changes = {}) => createDocumentSigning({ signerFor: async role => people[role], accountOf: async userId => ({ userId, accountName: "Owner", last4: "1234" }), ...changes });
  const nothing = signing({ signerFor: async () => null, accountOf: async () => null });
  const payload = { ownerUserId: "u", requesterName: "Owner" };
  const request = { documentKind: "expense_request", payload, inSet: true };

  const done = await signing()(request);
  assert.deepEqual([done.signers, done.warnings, done.requesterAccount.last4], [{ reviewer: people.reviewer }, [], "1234"]);
  // A set says everything at its first step, and who is missing it.
  await assert.rejects(nothing(request), error => error.statusCode === 409 && [/ผู้ตรวจเอกสารบัญชี/, /ผู้จ่ายเงิน/, /Owner ยังไม่ได้กรอกบัญชีรับเงิน/].every(part => part.test(error.message)));
  await assert.rejects(nothing({ documentKind: "payment_voucher", payload, inSet: true }), /ผู้จ่ายเงิน/);
  const warned = await nothing({ ...request, inSet: false });
  assert.deepEqual([warned.signers, warned.warnings.length, warned.requesterAccount], [{}, 2, undefined]);
  assert.deepEqual(await nothing({ documentKind: "goods_receipt", payload, inSet: false }), { signers: {}, warnings: [] });

  // A name typed for this document wins and carries no account, so nobody can press "ตรวจแล้ว" for it.
  const typed = { reviewer: { name: " ชื่อเฉพาะใบ ", position: "ตำแหน่ง" } };
  assert.deepEqual((await signing()({ ...request, payload: { ...payload, signerNames: typed } })).signers, { reviewer: { name: "ชื่อเฉพาะใบ", position: "ตำแหน่ง" } });
  for (const reviewer of [{ name: "มีแต่ชื่อ" }, { position: "มีแต่ตำแหน่ง" }, { name: "ก".repeat(101), position: "x" }]) assert.throws(() => cleanSignerNames({ reviewer }), { statusCode: 400 });
  assert.deepEqual(cleanSignerNames({ approver: { name: "x", position: "y" } }), {});

  assert.match((await signing()({ ...request, payload: { ...payload, requesterName: "คนอื่น" } })).warnings.join(), /ไม่ตรงกับผู้ขอเบิก คนอื่น/);
  assert.deepEqual((await signing({ accountChange: async () => "บัญชีเปลี่ยน" })({ ...request, payload: { ...payload, expenseSet: { setId: "s" } } })).warnings, ["บัญชีเปลี่ยน"]);
  // When the settings cannot be read, a set stops and the daily documents go on.
  const broken = signing({ signerFor: async () => { throw new Error("offline"); } });
  await assert.rejects(broken(request), /offline/);
  assert.equal((await broken({ ...request, inSet: false })).warnings.length, 1);
});

test("a document of a monthly set says when nobody is set to approve it, and never stops for that", async () => {
  const base = { signerFor: async () => ({ userId: "a", name: "x", position: "y" }), accountOf: async () => ({ accountName: "Owner", last4: "1234" }) };
  const warnings = async (hasApprover, payload, documentKind = "expense_request", inSet = false) =>
    (await createDocumentSigning({ ...base, hasApprover })({ documentKind, payload: { ownerUserId: "u", requesterName: "Owner", ...payload }, inSet })).warnings;
  const none = async () => false;
  for (const kind of ["expense_request", "payment_voucher", "substitute_receipt"]) for (const payload of [{ expenseSet: { setId: "s" } }, { setRef: { refId: "EXP" } }]) for (const inSet of [true, false]) {
    const found = await warnings(none, payload, kind, inSet);
    assert.equal(found.length, 1, kind);
    assert.match(found[0], /ยังไม่ได้ตั้งผู้อนุมัติ.*ช่องผู้อนุมัติใน PDF จะว่าง.*company-settings/);
  }
  assert.deepEqual(await warnings(none, {}), []);
  assert.deepEqual(await warnings(async kind => kind === "payment_voucher", { setRef: {} }, "payment_voucher"), []);
  assert.match((await warnings(async () => { throw new Error("offline"); }, { setRef: {} })).join(), /ตรวจไม่ได้/);
});

test("the server dates a certificate of a set by its last submit in Thai time and the voucher by its slip", () => {
  const sent = submittedAt => setDocumentDate("substitute_receipt", { submittedAt });
  assert.equal(sent("2027-01-31T16:59:59.999Z"), "2027-01-31");
  assert.equal(sent("2027-01-31T17:00:00.000Z"), "2027-02-01");
  assert.equal(setDocumentDate("cash_spend_declaration", { submittedAt: "2027-02-03T01:00:00Z" }), "2027-02-03");
  assert.equal(setDocumentDate("payment_voucher", { submittedAt: "2027-02-01T01:00:00Z", transferProof: { date: "2027-02-04" } }), "2027-02-04");
  assert.equal(setDocumentDate("payment_voucher", { submittedAt: "2027-02-01T01:00:00Z" }), "", "nothing before the transfer");
  assert.equal(SET_DATE_FIELDS.expense_request, undefined, "a request keeps its own date");
});

test("only the voucher of a set may have no date, and only its slip changes the date", () => {
  const voucher = { documentKind: "payment_voucher", accountingMonth: "2027-01", title: "x", businessPurpose: "x" };
  const dateError = data => validateWorkflowDocumentPayload(data).includes("ระบุวันที่เอกสาร");
  assert.equal(dateError({ ...voucher, setRef: { refId: "EXP20270101" } }), false);
  assert.equal(dateError(voucher), true);
  assert.equal(dateError({ ...voucher, documentKind: "cash_spend_declaration", setRef: { refId: "EXP20270101" } }), true);
  const slip = { date: "2027-02-04", reference: "B1", amount: "1", bytes: Buffer.from("x"), name: "s.png", sha256: "h", type: "image/png" };
  assert.equal(slipFields({ ...voucher, documentDate: "2027-01-30" }, slip, "a").documentDate, undefined);
  assert.equal(slipFields({ ...voucher, setRef: { refId: "EXP20270101" } }, slip, "a").documentDate, "2027-02-04");
});

test("the date of an older document comes from its history", () => {
  const history = [{ toStatus: "submitted", changedAt: "1" }, { toStatus: "draft", changedAt: "2" }, { toStatus: "pending_approval", changedAt: "3" }, { toStatus: "approved", changedAt: "4" }];
  assert.equal(lastSubmittedAt({ statusHistory: history }), "3");
  assert.equal(lastSubmittedAt({ submittedAt: "9", statusHistory: history }), "9");
  assert.equal(lastSubmittedAt({}), "");
});

test("later documents of a set repeat its request", () => {
  const bill = { billId: "1", vendor: "คนขับ", date: "2027-01-02", attachmentNos: ["A1-001"] };
  const ref = { requestNo: "REQ-1", requesterName: "Owner", amount: "107.00", bills: [bill] };
  const check = (kind, more = {}, set = {}) => assertMatchesSet({ payeeName: "Owner", totals: { netPayment: "107.00" }, ...more }, kind, { ...ref, ...set });
  for (const kind of ["payment_voucher", "substitute_receipt", "cash_spend_declaration"]) {
    check(kind);
    stops(() => check(kind, { totals: { netPayment: "106.99" } }), /106\.99 บาท ไม่ตรงกับใบเบิก REQ-1/);
  }
  stops(() => check("payment_voucher", { payeeName: "ร้านค้า" }), /ต้องเป็นผู้ขอเบิก Owner/);
  for (const [change, missing] of [[{ date: "" }, "วันที่"], [{ vendor: "" }, "ผู้รับเงิน"], [{ attachmentNos: [] }, "หลักฐาน"]])
    stops(() => check("substitute_receipt", {}, { bills: [bill, { ...bill, billId: "2", ...change }] }), new RegExp(`บิล 2: ไม่มี${missing}`));
  stops(() => check("cash_spend_declaration", {}, { bills: [] }), /ไม่มีรายการบิล/);
});

test("Ref IDs are unique, per accounting month and at most 12 letters and digits", () => {
  const counters = {};
  const ids = Array.from({ length: 999 }, () => nextRefId(counters, "2027-01"));
  assert.deepEqual([ids[0], ids[98], ids[99], ids[998]], ["EXP20270101", "EXP20270199", "EXP202701100", "EXP202701999"]);
  assert.equal(new Set(ids).size, 999);
  assert.ok(ids.every(id => /^[A-Z0-9]{1,12}$/.test(id) && REF_ID.test(id)));
  stops(() => nextRefId(counters, "2027-01"), /ครบ 999/);
  assert.equal(nextRefId(counters, "2027-02"), "EXP20270201");
});

test("a certificate has one line per bill and covers the first to the last date", () => {
  const bill = (documentNo, expenseDate) => ({ documentNo, expenseDate, vendorName: "คนขับ", purpose: "ส่งของ", paidAmount: "107.00" });
  const bills = [bill("B", "2027-01-20"), bill("A", "2027-01-03"), bill("C", "2027-01-11")];
  assert.deepEqual(billPeriod(bills), { certificationStartDate: "2027-01-03", certificationEndDate: "2027-01-20" });
  const lines = certificateLines(bills);
  assert.deepEqual(lines.map(line => [line.description, line.netPayment, line.vatAmount]), ["B", "A", "C"].map(no => [`ส่งของ · คนขับ · ${no}`, "107.00", "0.00"]));
});

test("the owner names one reviewer and payer at a time, and it gives no right to approve", async t => {
  const users = [["boss", "owner"], ["acc", "accounting"], ["staff", "employee"]].map(([userId, role]) => ({ userId, role, displayName: userId, status: "active" }));
  const directory = { listUsers: async () => users, getUser: async id => users.find(user => user.userId === id) || null, listPositions: async () => [] };
  let date = "2027-01-10";
  const people = createDocumentApprovers({ rootDir: await root(t), directory, now: () => new Date(`${date}T05:00:00Z`) });
  const owner = users[0];
  const reviewer = (more = {}) => ({ userId: "acc", name: "ผู้ตรวจ ทดสอบ", position: "บัญชี", documentKinds: ["expense_request"], startDate: "2027-01-10", endDate: "", ...more });
  assert.equal(await people.signerFor("reviewer", "expense_request"), null);
  for (const actor of users.slice(1)) await fails(people.saveSigner(actor, { revision: 0, role: "reviewer", signer: reviewer() }), 403, /ไม่มีสิทธิ์/);
  for (const [role, change, status, message] of [["boss", {}, 400, /ผู้ตรวจหรือผู้จ่ายเงิน/], ["reviewer", { name: "" }, 400, /ชื่อ/], ["reviewer", { documentKinds: ["payment_voucher"] }, 400, /ประเภทเอกสาร/],
    ["reviewer", { userId: "staff" }, 409, /เปิดเอกสารของผู้อื่นไม่ได้/], ["reviewer", { userId: "nobody" }, 409, /ไม่ได้เปิดใช้งาน/], ["reviewer", { endDate: "2027-01-01" }, 400, /วันที่สิ้นสุด/]])
    await fails(people.saveSigner(owner, { revision: 0, role, signer: reviewer(change) }), status, message);

  let state = await people.saveSigner(owner, { revision: 0, role: "reviewer", signer: reviewer() });
  const { id } = state.signers[0];
  await fails(people.saveSigner(owner, { revision: 1, role: "reviewer", signer: reviewer({ startDate: "2027-03-01" }) }), 409, /ช่วงวันที่ซ้อนกับ/);
  state = await people.saveSigner(owner, { revision: 1, id, role: "reviewer", signer: reviewer({ endDate: "2027-02-28" }) });
  state = await people.saveSigner(owner, { revision: 2, role: "reviewer", signer: reviewer({ userId: "boss", name: "คนถัดไป", startDate: "2027-03-01" }) });
  state = await people.saveSigner(owner, { revision: 3, role: "payer", signer: reviewer({ userId: "staff", name: "ผู้จ่าย", documentKinds: ["payment_voucher"] }) });
  assert.deepEqual([state.signers.map(person => person.role), state.approvers, state.history.length], [["reviewer", "reviewer", "payer"], [], 4]);
  assert.deepEqual(await people.signerFor("reviewer", "expense_request"), { userId: "acc", name: "ผู้ตรวจ ทดสอบ", position: "บัญชี" });
  assert.equal((await people.signerFor("payer", "payment_voucher")).name, "ผู้จ่าย");
  date = "2027-03-01";
  assert.equal((await people.signerFor("reviewer", "expense_request")).name, "คนถัดไป");
  await fails(people.saveSigner(owner, { revision: 4, id, role: "payer", signer: null }), 404, /ไม่พบ/);
  state = await people.saveSigner(owner, { revision: 4, id, role: "reviewer", signer: null });
  assert.equal(state.signers.length, 2);
  // An account that is closed is no longer printed.
  users[0].status = "inactive";
  assert.equal(await people.signerFor("reviewer", "expense_request"), null);
});
