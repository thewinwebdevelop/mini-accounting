"use strict";
// The bank account each user is repaid to. A user fills in their own. Every change is a
// new row, so the rows are the setting and its history. The full number is for the
// account's owner and for people who may prepare or approve the request it is used in.
const { openInventoryDatabase } = require("./inventory-db.logic.js");
const { supabaseRequest } = require("./supabase.logic.js");
const { ACTIONS, assertDocumentAccess, assertPermission } = require("./authorization.logic.js");

const TABLE = "/rest/v1/user_payment_accounts";
const COLUMNS = "user_id,version,bank_name,account_no,account_name,changed_at";
const text = value => String(value ?? "").trim();
const fail = (statusCode, message) => { throw Object.assign(new Error(message), { statusCode }); };
const last4 = accountNo => text(accountNo).slice(-4);
const mapRow = row => ({ userId: row.user_id, version: Number(row.version), bankName: row.bank_name, accountNo: row.account_no, accountName: row.account_name, changedAt: row.changed_at });

function createAccountStore({ rootDir, client, request = supabaseRequest }) {
  if (client) return {
    list: async userId => (await request(client, `${TABLE}?select=${COLUMNS}&user_id=eq.${encodeURIComponent(userId)}&order=version.desc`)).map(mapRow),
    append: async row => (await request(client, `${TABLE}?on_conflict=user_id,version`, {
      method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" }, body: row,
    })).length > 0,
  };
  const withDb = work => {
    const db = openInventoryDatabase(rootDir);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS user_payment_accounts(user_id TEXT NOT NULL, version INTEGER NOT NULL, bank_name TEXT NOT NULL, account_no TEXT NOT NULL, account_name TEXT NOT NULL, changed_at TEXT NOT NULL, PRIMARY KEY(user_id, version))");
      return work(db);
    } finally { db.close(); }
  };
  return {
    list: async userId => withDb(db => db.prepare(`SELECT ${COLUMNS} FROM user_payment_accounts WHERE user_id = ? ORDER BY version DESC`).all(userId).map(mapRow)),
    append: async row => withDb(db => db.prepare(`INSERT OR IGNORE INTO user_payment_accounts(${COLUMNS}) VALUES (?,?,?,?,?,?)`)
      .run(row.user_id, row.version, row.bank_name, row.account_no, row.account_name, row.changed_at).changes > 0),
  };
}

function createPaymentAccounts({ rootDir, client = null, now = () => new Date(), request }) {
  const store = createAccountStore({ rootDir, client, request });
  const ownId = actor => {
    assertPermission(actor, ACTIONS.DOCUMENT_CREATE);
    return text(actor.userId) || fail(401, "กรุณาเข้าสู่ระบบก่อน");
  };
  const view = rows => ({
    revision: rows[0]?.version || 0,
    account: rows[0] ? { bankName: rows[0].bankName, accountNo: rows[0].accountNo, accountName: rows[0].accountName } : null,
    history: rows.map(row => ({ bankName: row.bankName, last4: last4(row.accountNo), accountName: row.accountName, changedAt: row.changedAt })),
  });
  return {
    async read(actor) { return view(await store.list(ownId(actor))); },
    async save(actor, { revision, account } = {}) {
      const userId = ownId(actor);
      const rows = await store.list(userId);
      if (revision !== (rows[0]?.version || 0)) fail(409, "ข้อมูลเปลี่ยนแล้ว กรุณาโหลดหน้าใหม่");
      const [bankName, accountName] = [text(account?.bankName), text(account?.accountName)];
      const accountNo = text(account?.accountNo).replace(/[\s-]/g, "");
      if (!bankName || bankName.length > 100) fail(400, "ระบุธนาคารไม่เกิน 100 ตัวอักษร");
      if (!/^\d{10,15}$/.test(accountNo)) fail(400, "เลขที่บัญชีต้องเป็นตัวเลข 10-15 หลัก");
      if (!accountName || accountName.length > 150) fail(400, "ระบุชื่อบัญชีไม่เกิน 150 ตัวอักษร");
      const same = rows[0] && rows[0].bankName === bankName && rows[0].accountNo === accountNo && rows[0].accountName === accountName;
      if (!same && !await store.append({ user_id: userId, version: (rows[0]?.version || 0) + 1, bank_name: bankName, account_no: accountNo, account_name: accountName, changed_at: now().toISOString() }))
        fail(409, "ข้อมูลเปลี่ยนแล้ว กรุณาโหลดหน้าใหม่");
      return view(await store.list(userId));
    },
    // Says how the account differs from the one in use at an earlier moment, or "".
    async changeSince(userId, moment) {
      const rows = await store.list(userId);
      const before = rows.find(row => row.changedAt <= moment) || rows.at(-1);
      const [current] = rows;
      if (!current || before.version === current.version || ["bankName", "accountNo", "accountName"].every(name => before[name] === current[name])) return "";
      return `บัญชีรับเงินเปลี่ยนจากรอบก่อน: ${before.bankName} ${before.accountName} ลงท้าย ${last4(before.accountNo)} → ${current.bankName} ${current.accountName} ลงท้าย ${last4(current.accountNo)} ตรวจก่อนโอน`;
    },
    // For a request: the account of the user who asks for the money, or null.
    async accountOf(userId) {
      const [row] = userId ? await store.list(userId) : [];
      return row ? { userId: row.userId, bankName: row.bankName, accountNo: row.accountNo, last4: last4(row.accountNo), accountName: row.accountName } : null;
    },
  };
}

function maySeeAccount(auth, document) {
  if (auth?.userId && text(auth.userId) === document.requesterAccount?.userId) return true;
  return [ACTIONS.DOCUMENT_EDIT, ACTIONS.DOCUMENT_APPROVE].some(action => {
    try { return assertDocumentAccess(auth, document, action); } catch { return false; }
  });
}
// A copy of a stored record without the full number, unless this user may see it.
function hideAccountNo(record, auth) {
  const payload = record?.payload || record;
  if (!payload?.requesterAccount || maySeeAccount(auth, payload)) return record;
  const { accountNo, ...account } = payload.requesterAccount;
  return { ...record, ...(record.requesterAccount && { requesterAccount: account }), ...(record.payload && { payload: { ...payload, requesterAccount: account } }) };
}

module.exports = { createPaymentAccounts, hideAccountNo };
