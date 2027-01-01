import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { createDocumentApprovers, createSupabaseDirectory } = require("../forms/document-approver.logic.js");
const { buildMockProfileStore } = require("../forms/mock-auth.logic.js");
const { DOCUMENT_TYPE_DEFINITIONS } = require("../forms/workflow.logic.js");
const { buildWorkflowDocumentPayload } = require("../forms/workflow-document.logic.js");

const owner = { userId: "boss", role: "owner" };
const other = { userId: "mock-other-approver", role: "accounting" };
const input = (changes = {}) => ({ userId: "boss", name: "สมชาย ทดสอบ", position: "ผู้จัดการทดสอบ", documentKinds: ["expense_request", "payment_voucher"], startDate: "2027-01-10", endDate: "", ...changes });

async function setup(t) {
  const rootDir = await mkdtemp(join(tmpdir(), "approvers-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const directory = buildMockProfileStore({ userId: "boss", role: "owner", displayName: "Boss", firstName: "Profile", lastName: "Name", companyPositionId: "mock-owner" });
  let date = "2027-01-10";
  // 18:00 UTC is already the next day in Bangkok.
  const approvers = createDocumentApprovers({ rootDir, directory, now: () => new Date(`${date}T05:00:00Z`) });
  return { approvers, directory, on: value => { date = value; } };
}
const rejects = (promise, statusCode, message) => assert.rejects(promise, error => error.statusCode === statusCode && message.test(error.message));

test("only the owner reads or changes approvers, and every change is kept", async t => {
  const { approvers } = await setup(t);
  for (const role of ["admin", "accounting", "employee"]) {
    await rejects(approvers.read({ userId: "x", role }), 403, /ไม่มีสิทธิ์/);
    await rejects(approvers.saveApprover({ userId: "x", role }, { revision: 0, approver: input() }), 403, /ไม่มีสิทธิ์/);
    await rejects(approvers.addPosition({ userId: "x", role }, { revision: 0, label: "ใหม่" }), 403, /ไม่มีสิทธิ์/);
  }
  let state = await approvers.saveApprover(owner, { revision: 0, approver: input() });
  const { id } = state.approvers[0];
  state = await approvers.saveApprover(owner, { revision: 1, approver: input({ userId: other.userId, name: "คนที่สอง ทดสอบ" }) });
  assert.deepEqual(state.approvers.map(item => item.name), ["สมชาย ทดสอบ", "คนที่สอง ทดสอบ"]);
  await rejects(approvers.saveApprover(owner, { revision: 1, id, approver: null }), 409, /โหลดหน้าใหม่/);
  await approvers.saveApprover(owner, { revision: 2, id, approver: input({ name: "สมชาย แก้ไข" }) });
  state = await approvers.saveApprover(owner, { revision: 3, id, approver: null });
  assert.deepEqual(state.approvers.map(item => item.name), ["คนที่สอง ทดสอบ"]);
  assert.deepEqual(state.history.map(entry => [entry.before?.name, entry.after?.name, entry.changedByName]),
    [["สมชาย แก้ไข", undefined, "Boss"], ["สมชาย ทดสอบ", "สมชาย แก้ไข", "Boss"], [undefined, "คนที่สอง ทดสอบ", "Boss"], [undefined, "สมชาย ทดสอบ", "Boss"]]);
  assert.match(state.history[0].changedAt, /^2027-01-10T/);
});

test("an approver needs a name, a position, one account, known kinds and a valid period", async t => {
  const { approvers } = await setup(t);
  const cases = [[{ name: " " }, 400], [{ position: "" }, 400], [{ userId: "" }, 400], [{ documentKinds: [] }, 400], [{ documentKinds: ["workflow_transaction"] }, 400],
    [{ startDate: "2027-02-30" }, 400], [{ endDate: "2027-01-09" }, 400], [{ userId: "nobody" }, 409]];
  for (const [changes, status] of cases) await rejects(approvers.saveApprover(owner, { revision: 0, approver: input(changes) }), status, /./);
  await rejects(approvers.saveApprover(owner, { revision: 0, id: "missing", approver: input() }), 404, /ไม่พบ/);
  await approvers.saveApprover(owner, { revision: 0, approver: input() });
  await rejects(approvers.saveApprover(owner, { revision: 1, approver: input() }), 409, /มีรายการ/);
  assert.equal((await approvers.read(owner)).revision, 1);
});

test("the right follows the account, the document kind and the dates", async t => {
  const { approvers, on } = await setup(t);
  assert.equal(await approvers.authorize(other, "expense_request"), null);
  await approvers.saveApprover(owner, { revision: 0, approver: input({ endDate: "2027-01-20" }) });
  on("2027-01-09");
  assert.equal(await approvers.authorize(other, "expense_request"), null, "the right has not started");
  for (const day of ["2027-01-10", "2027-01-20"]) {
    on(day);
    assert.deepEqual(await approvers.authorize(owner, "expense_request"), { userId: "boss", name: "สมชาย ทดสอบ", position: "ผู้จัดการทดสอบ" });
    await rejects(approvers.authorize(other, "payment_voucher"), 403, /ไม่ใช่ผู้มีสิทธิ์อนุมัติ/);
  }
  assert.equal(await approvers.authorize(other, "substitute_receipt"), null);
  assert.equal(await approvers.authorize(other, "purchase_order"), null);
  on("2027-01-21");
  await rejects(approvers.authorize(owner, "expense_request"), 403, /หมดอายุ/);
});

test("every document kind in the system can be given an approver", async t => {
  const { approvers } = await setup(t);
  const { documentKinds } = await approvers.read(owner);
  // A new kind fails here until its approval step is decided.
  assert.deepEqual(documentKinds.map(item => item.kind).sort(), Object.keys(DOCUMENT_TYPE_DEFINITIONS).sort());
  for (const { kind, label } of documentKinds) assert.equal(label, DOCUMENT_TYPE_DEFINITIONS[kind].label);
});

for (const kind of Object.keys(DOCUMENT_TYPE_DEFINITIONS)) test(`${kind}: not set, named, not named and expired`, async t => {
  const { approvers, on } = await setup(t);
  // An approver saved before this kind was chosen keeps exactly the kinds the owner picked.
  const others = Object.keys(DOCUMENT_TYPE_DEFINITIONS).filter(item => item !== kind);
  await approvers.saveApprover(owner, { revision: 0, approver: input({ documentKinds: others }) });
  assert.equal(await approvers.authorize(other, kind), null, "the role decides while nobody is named");
  const state = await approvers.saveApprover(owner, { revision: 1, approver: input({ userId: other.userId, name: "คนที่สอง ทดสอบ", documentKinds: [kind], endDate: "2027-01-20" }) });
  assert.deepEqual(state.approvers.map(item => [...item.documentKinds].sort()), [others.sort(), [kind]]);
  assert.deepEqual(await approvers.authorize(other, kind), { userId: other.userId, name: "คนที่สอง ทดสอบ", position: "ผู้จัดการทดสอบ" });
  await rejects(approvers.authorize(owner, kind), 403, /ไม่ใช่ผู้มีสิทธิ์อนุมัติ/);
  on("2027-01-21");
  await rejects(approvers.authorize(other, kind), 403, /หมดอายุ/);
});

test("the printed name never follows the user profile", async t => {
  const { approvers, directory } = await setup(t);
  await approvers.saveApprover(owner, { revision: 0, approver: input() });
  directory.updateProfile("boss", { firstName: "Changed", lastName: "Person", companyPositionId: "mock-marketing" });
  assert.deepEqual(await approvers.authorize(owner, "expense_request"), { userId: "boss", name: "สมชาย ทดสอบ", position: "ผู้จัดการทดสอบ" });
});

test("a new position joins the list once", async t => {
  const { approvers, directory } = await setup(t);
  const state = await approvers.addPosition(owner, { revision: 0, label: " ตำแหน่งใหม่ " });
  assert.ok(directory.listPositions().some(position => position.label === "ตำแหน่งใหม่"));
  assert.deepEqual([state.revision, state.history[0].type, state.history[0].label], [1, "position", "ตำแหน่งใหม่"]);
  await rejects(approvers.addPosition(owner, { revision: 1, label: "ตำแหน่งใหม่" }), 409, /แล้ว/);
  await rejects(approvers.addPosition(owner, { revision: 1, label: "" }), 400, /ระบุ/);
  await rejects(approvers.addPosition(owner, { revision: 0, label: "อีกตำแหน่ง" }), 409, /โหลดหน้าใหม่/);
});

test("Supabase: a lost race stores nothing, and an inactive or demoted account cannot approve", async () => {
  const rows = [];
  let user = { id: "boss", display_name: "Boss", status: "active", app_user_roles: [{ role_code: "owner" }] };
  let lose = false;
  const request = async (_client, path, options = {}) => {
    if (path.startsWith("/rest/v1/app_users")) return [user];
    if (path.startsWith("/rest/v1/company_positions")) return [];
    if (options.method !== "POST") return rows.slice(Number(new URLSearchParams(path.split("?")[1]).get("offset"))).slice(0, 500).map(entry => ({ entry }));
    if (path.includes("/rpc/")) return !lose;
    if (lose) return [];
    rows.push(options.body.entry);
    return [options.body];
  };
  const client = {};
  const approvers = createDocumentApprovers({ client, directory: createSupabaseDirectory(client, request), request, now: () => new Date("2027-01-09T18:00:00Z") });
  lose = true;
  await rejects(approvers.saveApprover(owner, { revision: 0, approver: input() }), 409, /โหลดหน้าใหม่/);
  await rejects(approvers.addPosition(owner, { revision: 0, label: "ใหม่" }), 409, /โหลดหน้าใหม่/);
  lose = false;
  await approvers.saveApprover(owner, { revision: 0, approver: input() });
  assert.equal((await approvers.authorize(owner, "expense_request")).name, "สมชาย ทดสอบ", "Bangkok is already on the start date");
  user = { ...user, status: "inactive" };
  await rejects(approvers.authorize(owner, "expense_request"), 409, /ไม่ได้เปิดใช้งาน/);
  user = { ...user, status: "active", app_user_roles: [{ role_code: "employee" }] };
  await rejects(approvers.authorize(owner, "expense_request"), 409, /ไม่มีสิทธิ์อนุมัติ/);
  // More changes than one page still give the newest setting.
  while (rows.length < 501) rows.push({ type: "position", label: "x", changedBy: "boss", changedAt: "" });
  user = { ...user, app_user_roles: { role_code: "owner" } };
  assert.equal((await approvers.read(owner)).revision, 501);
});

test("a workflow document keeps only the known snapshot fields", () => {
  const build = approverSnapshot => buildWorkflowDocumentPayload({ documentKind: "payment_voucher", lines: [], approverSnapshot }).approverSnapshot;
  assert.equal(build(undefined), undefined);
  assert.deepEqual(build({ userId: "a", name: " b ", position: "c", extra: "d" }), { userId: "a", name: "b", position: "c" });
});
