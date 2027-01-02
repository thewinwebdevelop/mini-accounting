"use strict";
// Who may approve which documents, and the name and position printed for them.
//
// One append-only list keeps every change, so it is the setting and its history
// at once. The printed name and position belong to this setting and never come
// from the user profile; the account is only used to check who approves. They
// are copied onto a document once, when it is approved.
const { randomUUID } = require("node:crypto");
const { openInventoryDatabase } = require("./inventory-db.logic.js");
const { supabaseRequest } = require("./supabase.logic.js");
const { bangkokDate } = require("./bangkok-date.logic.js");
const { ACTIONS, assertPermission, assertDocumentAccess } = require("./authorization.logic.js");
const { getDocumentTypeDefinition } = require("./workflow.logic.js");
const { DOCUMENT_KINDS: ALL_KINDS, availableDocumentActions } = require("./document-lifecycle.logic.js");
const { mapCompanyPositionRow } = require("./company-position.logic.js");

// Every kind that waits for an approval. Read from the lifecycle rules, so a new
// kind with an approval step can be given an approver without a change here.
const DOCUMENT_KINDS = ALL_KINDS.filter(kind => availableDocumentActions(kind, "pending_approval").includes("approve"));
// People printed on a document who do not approve it. Naming them gives no right;
// the linked account only tells who may press "ตรวจแล้ว".
const SIGNER_ROLES = {
  reviewer: { label: "ผู้ตรวจเอกสารบัญชี", documentKinds: ["expense_request"] },
  payer: { label: "ผู้จ่ายเงิน", documentKinds: ["payment_voucher"] },
};
const TABLE = "/rest/v1/document_approver_revisions";
const USER_SELECT = "id,display_name,status,app_user_roles(role_code)";
const CHANGED = "ข้อมูลเปลี่ยนแล้ว กรุณาโหลดหน้าใหม่";

function fail(statusCode, message, code) {
  throw Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}
const first = value => (Array.isArray(value) ? value[0] : value) || {};
const clean = value => String(value ?? "").trim();
const kindLabel = kind => getDocumentTypeDefinition(kind)?.label || kind;

function mapUser(row) {
  return {
    userId: row.id,
    displayName: row.display_name || "",
    status: row.status,
    role: first(row.app_user_roles).role_code || "",
  };
}

// Accounts and positions live where the sign-in lives.
function createSupabaseDirectory(client, request = supabaseRequest) {
  return {
    async listUsers() {
      return (await request(client, `/rest/v1/app_users?select=${encodeURIComponent(USER_SELECT)}&order=display_name.asc`)).map(mapUser);
    },
    async getUser(userId) {
      const rows = await request(client, `/rest/v1/app_users?select=${encodeURIComponent(USER_SELECT)}&id=eq.${encodeURIComponent(userId)}&limit=1`);
      return rows[0] ? mapUser(rows[0]) : null;
    },
    async listPositions() {
      return (await request(client, "/rest/v1/company_positions?select=id,code,label,status,sort_order&order=sort_order.asc,label.asc")).map(mapCompanyPositionRow);
    },
  };
}

// Supabase, or SQLite for the local mock sign-in. `seq` is the version: two
// changes made from the same version cannot both be stored.
function createRevisionStore({ rootDir, client, directory, request = supabaseRequest }) {
  if (client) return {
    async list() {
      const rows = [];
      while (true) {
        const page = await request(client, `${TABLE}?select=entry&order=seq.asc&limit=500&offset=${rows.length}`);
        rows.push(...page.map(row => row.entry));
        if (page.length < 500) return rows;
      }
    },
    async append(seq, entry) {
      return (await request(client, `${TABLE}?on_conflict=seq`, {
        method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" }, body: { seq, entry },
      })).length > 0;
    },
    // The position and its history entry are stored in one transaction.
    async addPosition(seq, entry, { id, code, label }) {
      return await request(client, "/rest/v1/rpc/add_company_position", {
        method: "POST", body: { p_seq: seq, p_entry: entry, p_id: id, p_code: code, p_label: label },
      }) === true;
    },
  };
  const withDb = work => {
    const db = openInventoryDatabase(rootDir);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS document_approver_revisions(seq INTEGER PRIMARY KEY, entry TEXT NOT NULL)");
      return work(db);
    } finally { db.close(); }
  };
  const append = (seq, entry) => withDb(db => db.prepare("INSERT OR IGNORE INTO document_approver_revisions VALUES (?,?)").run(seq, JSON.stringify(entry)).changes > 0);
  return {
    list: async () => withDb(db => db.prepare("SELECT entry FROM document_approver_revisions ORDER BY seq").all().map(row => JSON.parse(row.entry))),
    append: async (seq, entry) => append(seq, entry),
    async addPosition(seq, entry, position) {
      if (!append(seq, entry)) return false;
      directory.addPosition(position);
      return true;
    },
  };
}

// Every change holds one person; `after` is null when they were removed.
function currentPeople(entries, types) {
  const people = new Map();
  for (const { type, id, after } of entries) {
    if (!types.includes(type)) continue;
    if (after) people.set(id, { id, ...(type === "approver" ? {} : { role: type }), ...after });
    else people.delete(id);
  }
  return [...people.values()];
}
const currentApprovers = entries => currentPeople(entries, ["approver"]);
const currentSigners = entries => currentPeople(entries, Object.keys(SIGNER_ROLES));
const overlaps = (a, b) => (!a.endDate || a.endDate >= b.startDate) && (!b.endDate || b.endDate >= a.startDate);
const isActiveOn = (item, date) => item.startDate <= date && (!item.endDate || item.endDate >= date);

function isDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

function mayApprove(user) {
  try { assertPermission(user, ACTIONS.DOCUMENT_APPROVE); return true; } catch { return false; }
}
function assertUsable(user) {
  if (!user || user.status !== "active") fail(409, "บัญชีผู้อนุมัติไม่ได้เปิดใช้งาน");
  if (!mayApprove(user)) fail(409, "บทบาทของบัญชีนี้ไม่มีสิทธิ์อนุมัติเอกสาร");
}

function mayReadAll(user) {
  try { assertDocumentAccess(user, { ownerUserId: "another-account" }, ACTIONS.DOCUMENT_READ); return true; } catch { return false; }
}

// Name, position, account and period are the same for approvers and signers.
function readPerson(input, label, allowedKinds) {
  const [userId, name, position, startDate, endDate] = ["userId", "name", "position", "startDate", "endDate"].map(key => clean(input[key]));
  const kinds = Array.isArray(input.documentKinds) ? input.documentKinds : [];
  const documentKinds = allowedKinds.filter(kind => kinds.includes(kind));
  if (!name || name.length > 100) fail(400, `ระบุชื่อ-นามสกุล${label}ไม่เกิน 100 ตัวอักษร`);
  if (!position || position.length > 100) fail(400, `ระบุตำแหน่ง${label}ไม่เกิน 100 ตัวอักษร`);
  if (!userId) fail(400, `เลือกบัญชี${label}`);
  if (!documentKinds.length || documentKinds.length !== kinds.length) fail(400, "เลือกประเภทเอกสารอย่างน้อย 1 ประเภท");
  if (!isDate(startDate)) fail(400, "ระบุวันที่เริ่มสิทธิ์");
  if (endDate && (!isDate(endDate) || endDate < startDate)) fail(400, "วันที่สิ้นสุดต้องไม่ก่อนวันที่เริ่ม");
  return { name, position, userId, documentKinds, startDate, endDate };
}

function createDocumentApprovers({ rootDir, client = null, directory, now = () => new Date(), request }) {
  const store = createRevisionStore({ rootDir, client, directory, request });
  const today = () => bangkokDate(now());

  // Both changes need the owner and the version that was on the screen.
  async function begin(actor, revision) {
    assertPermission(actor, ACTIONS.DOCUMENT_APPROVER_MANAGE);
    const entries = await store.list();
    if (revision !== entries.length) fail(409, CHANGED);
    return { entries, seq: entries.length + 1, stamp: { changedBy: actor.userId, changedAt: now().toISOString() } };
  }

  async function read(actor) {
    assertPermission(actor, ACTIONS.DOCUMENT_APPROVER_MANAGE);
    const [entries, users, positions] = await Promise.all([store.list(), directory.listUsers(), directory.listPositions()]);
    const nameOf = id => { const user = users.find(item => item.userId === id); return user?.displayName || id; };
    const named = approver => approver && { ...approver, accountName: nameOf(approver.userId) };
    const withName = entry => ({ ...entry, changedByName: nameOf(entry.changedBy), ...(entry.type !== "position" ? { before: named(entry.before), after: named(entry.after) } : {}) });
    return {
      revision: entries.length,
      today: today(),
      documentKinds: DOCUMENT_KINDS.map(kind => ({ kind, label: kindLabel(kind) })),
      users: users.filter(user => user.status === "active" && mayApprove(user)),
      positions,
      approvers: currentApprovers(entries).map(named),
      signers: currentSigners(entries).map(named),
      signerRoles: Object.entries(SIGNER_ROLES).map(([role, { label, documentKinds }]) => ({
        role, label, documentKinds: documentKinds.map(kind => ({ kind, label: kindLabel(kind) })),
        users: users.filter(user => user.status === "active" && (role !== "reviewer" || mayReadAll(user))),
      })),
      history: entries.map(withName).reverse(),
    };
  }

  // Adds an approver, changes the one with this id, or removes it (approver: null).
  async function saveApprover(actor, { revision, id, approver } = {}) {
    const { entries, seq, stamp } = await begin(actor, revision);
    const others = currentApprovers(entries).filter(item => item.id !== id);
    const { id: currentId, ...before } = currentApprovers(entries).find(item => item.id === id) || {};
    if ((id || !approver) && !currentId) fail(404, "ไม่พบผู้อนุมัติรายการนี้");
    let after = null;
    if (approver) {
      after = readPerson(approver, "ผู้อนุมัติ", DOCUMENT_KINDS);
      if (others.some(item => item.userId === after.userId)) fail(409, "บัญชีนี้มีรายการผู้อนุมัติอยู่แล้ว ให้แก้รายการเดิม");
      assertUsable(await directory.getUser(after.userId));
    }
    const entry = { type: "approver", id: currentId || randomUUID(), before: currentId ? before : null, after, ...stamp };
    if (!await store.append(seq, entry)) fail(409, CHANGED);
    return read(actor);
  }

  // The same for one reviewer or payer. Two for the same kind may not overlap, so
  // a document never has to choose between names.
  async function saveSigner(actor, { revision, id, role, signer } = {}) {
    const { entries, seq, stamp } = await begin(actor, revision);
    const definition = Object.hasOwn(SIGNER_ROLES, role) ? SIGNER_ROLES[role] : fail(400, "ระบุผู้ตรวจหรือผู้จ่ายเงิน");
    const people = currentSigners(entries).filter(item => item.role === role);
    const { id: currentId, role: _role, ...before } = people.find(item => item.id === id) || {};
    if ((id || !signer) && !currentId) fail(404, `ไม่พบ${definition.label}รายการนี้`);
    let after = null;
    if (signer) {
      after = readPerson(signer, definition.label, definition.documentKinds);
      const clash = people.find(item => item.id !== id && overlaps(item, after) && item.documentKinds.some(kind => after.documentKinds.includes(kind)));
      if (clash) fail(409, `ช่วงวันที่ซ้อนกับ${definition.label} ${clash.name} กรุณาใส่วันที่สิ้นสุดของรายการเดิมก่อน`);
      const user = await directory.getUser(after.userId);
      if (!user || user.status !== "active") fail(409, `บัญชี${definition.label}ไม่ได้เปิดใช้งาน`);
      if (role === "reviewer" && !mayReadAll(user)) fail(409, "บทบาทของบัญชีนี้เปิดเอกสารของผู้อื่นไม่ได้ จึงตรวจเอกสารไม่ได้");
    }
    const entry = { type: role, id: currentId || randomUUID(), before: currentId ? before : null, after, ...stamp };
    if (!await store.append(seq, entry)) fail(409, CHANGED);
    return read(actor);
  }

  // The reviewer or payer to print on a document sent for approval today, or null.
  async function signerFor(role, documentKind) {
    const date = today();
    const person = currentSigners(await store.list()).find(item => item.role === role && item.documentKinds.includes(documentKind) && isActiveOn(item, date));
    if (!person || (await directory.getUser(person.userId))?.status !== "active") return null;
    return { userId: person.userId, name: person.name, position: person.position };
  }

  async function addPosition(actor, { revision, label: input } = {}) {
    const { seq, stamp } = await begin(actor, revision);
    const label = clean(input);
    if (!label || label.length > 100) fail(400, "ระบุชื่อตำแหน่งไม่เกิน 100 ตัวอักษร");
    if ((await directory.listPositions()).some(position => position.label.toLowerCase() === label.toLowerCase())) fail(409, "มีตำแหน่งนี้ในรายการแล้ว");
    const id = randomUUID();
    if (!await store.addPosition(seq, { type: "position", label, ...stamp }, { id, code: `position-${id}`, label })) fail(409, CHANGED);
    return read(actor);
  }

  // Without a started approver the role decides who approves, and the PDF shows no name.
  async function hasApprover(documentKind) {
    const date = today();
    return currentApprovers(await store.list()).some(item => item.documentKinds.includes(documentKind) && item.startDate <= date);
  }

  // Called for every approval, in addition to the role check. Returns what the
  // document must keep, or null while no approver has started for this kind.
  async function authorize(actor, documentKind) {
    const date = today();
    const started = currentApprovers(await store.list()).filter(item => item.documentKinds.includes(documentKind) && item.startDate <= date);
    if (!started.length) return null;
    const approver = started.find(item => item.userId === clean(actor?.userId));
    if (!approver) fail(403, `บัญชีนี้ไม่ใช่ผู้มีสิทธิ์อนุมัติ${kindLabel(documentKind)}ที่เจ้าของกำหนด`, "AUTH_FORBIDDEN");
    if (approver.endDate && approver.endDate < date) fail(403, `สิทธิ์อนุมัติ${kindLabel(documentKind)}ของบัญชีนี้หมดอายุแล้ว`, "AUTH_FORBIDDEN");
    assertUsable(await directory.getUser(approver.userId));
    return { userId: approver.userId, name: approver.name, position: approver.position };
  }

  return { read, saveApprover, saveSigner, signerFor, hasApprover, addPosition, authorize };
}

module.exports = { SIGNER_ROLES, createDocumentApprovers, createSupabaseDirectory };
