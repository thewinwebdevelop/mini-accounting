"use strict";
// What the server writes on a document when it is sent for approval: the date, the
// reviewer or payer to print and, on a request, the account that gets the money.
// A later change of the settings never reaches a document that was already sent.
const { SIGNER_ROLES } = require("./document-approver.logic.js");
const { canonicalHash } = require("./data-backend.logic.js");
const { getDocumentTypeDefinition } = require("./workflow.logic.js");

// Written by the server only. A browser must not claim them.
const SERVER_FIELDS = ["submittedAt", "submittedBy", "signers", "requesterAccount", "setRef", "payeeAccount"];
const SIGNER_NAME_ERROR = "กรอกทั้งชื่อและตำแหน่งของผู้ลงชื่อที่แก้เฉพาะใบ ไม่เกิน 100 ตัวอักษร";
const text = value => String(value ?? "").trim();

const roleFor = documentKind => Object.keys(SIGNER_ROLES).find(role => SIGNER_ROLES[role].documentKinds.includes(documentKind)) || "";

// A name typed for this document only. It is printed but has no account, so nobody
// can press "ตรวจแล้ว" for it.
function cleanSignerNames(value, { strict = true } = {}) {
  const names = {};
  for (const role of Object.keys(SIGNER_ROLES)) {
    const [name, position] = [text(value?.[role]?.name), text(value?.[role]?.position)];
    if (!name && !position) continue;
    if (strict && (!name || !position || name.length > 100 || position.length > 100)) throw Object.assign(new Error(SIGNER_NAME_ERROR), { statusCode: 400 });
    names[role] = { name: name.slice(0, 100), position: position.slice(0, 100) };
  }
  return names;
}

function pickServerFields(payload) {
  return Object.fromEntries(SERVER_FIELDS.filter(name => payload[name] !== undefined).map(name => [name, payload[name]]));
}

// The last time this document was sent. Older documents only have it in their history.
function lastSubmittedAt(payload) {
  return payload.submittedAt || [...(Array.isArray(payload.statusHistory) ? payload.statusHistory : [])].reverse()
    .find(entry => ["submitted", "pending_approval"].includes(entry?.toStatus))?.changedAt || "";
}

// What the server, and not a person, writes on a document. The names printed from the
// settings and the review are in `signers`; a name typed for one document is an edit.
const NOT_CONTENT = new Set([...SERVER_FIELDS.filter(name => !["requesterAccount", "payeeAccount"].includes(name)), "status", "statusLabel", "statusHistory", "revisions",
  "createdAt", "updatedAt", "approvedAt", "approvedBy", "approverSnapshot", "rejectedAt", "rejectedBy", "rejectionReason", "completedAt", "completedBy",
  "company", "pdfVersion", "sequence", "folderPath", "draftId", "documentKind", "duplicateCheck", "sheetSync", "driveSync", "syncMetadata", "removedEvidence"]);
function withoutEmpty(value) {
  if (Array.isArray(value)) return value.map(withoutEmpty);
  if (!value || typeof value !== "object") return value ?? "";
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutEmpty(item)])
    .filter(([, item]) => item !== "" && !(typeof item === "object" && !Object.keys(item).length)));
}
// The same text means that no person changed the document since it was sent.
const contentHash = payload => canonicalHash(withoutEmpty(Object.fromEntries(Object.entries(payload).filter(([name]) => !NOT_CONTENT.has(name)))));

// `signerFor(role, kind)` and `accountOf(userId)` read the settings. `accountChange` says
// whether the requester's account differs from the one of their previous set. A monthly set is
// refused when one is missing. Any other document is sent, with a warning.
function createDocumentSigning({ signerFor, accountOf, accountChange = async () => "", hasApprover = async () => true }) {
  // Shown when a document of a monthly set is sent and again before it is approved.
  const approverWarnings = async ({ documentKind, payload }) => {
    if (!payload?.expenseSet && !payload?.setRef) return [];
    let named;
    try { named = await hasApprover(documentKind); } catch (error) {
      console.warn("[document-signing] approver not read", error.code || error.message);
      return ["ตรวจไม่ได้ว่าตั้งผู้อนุมัติแล้วหรือยัง ให้เจ้าของดูหัวข้อผู้มีสิทธิ์อนุมัติ ในหน้าข้อมูลบริษัท (/company-settings) ก่อนอนุมัติ"];
    }
    return named ? [] : [`ยังไม่ได้ตั้งผู้อนุมัติ${getDocumentTypeDefinition(documentKind)?.label || ""} ช่องผู้อนุมัติใน PDF จะว่าง ให้เจ้าของตั้งในหน้าข้อมูลบริษัท (/company-settings) หัวข้อผู้มีสิทธิ์อนุมัติ ก่อนอนุมัติ`];
  };
  const sign = async ({ documentKind, payload, inSet }) => {
    const warnings = await approverWarnings({ documentKind, payload });
    const problems = [];
    const missing = message => (inSet ? problems : warnings).push(message);
    const stopIfMissing = () => {
      if (problems.length) throw Object.assign(new Error(problems.join("\n")), { statusCode: 409, code: "SIGNING_SETTINGS_MISSING" });
    };
    // The settings cannot be read: a set waits, any other document is sent without them.
    const lookUp = async work => {
      try { return await work(); } catch (error) {
        if (inSet) throw error;
        console.warn("[document-signing] settings not read", error.code || error.message);
        return null;
      }
    };
    const signers = {};
    const role = roleFor(documentKind);
    // A set is checked for both people at its first step, so it cannot get stuck at the voucher.
    const roles = inSet && documentKind === "expense_request" ? Object.keys(SIGNER_ROLES) : role ? [role] : [];
    for (const name of roles) {
      const signer = cleanSignerNames(payload.signerNames)[name] || await lookUp(() => signerFor(name, SIGNER_ROLES[name].documentKinds[0]));
      if (!signer) missing(`ยังไม่ได้ตั้ง${SIGNER_ROLES[name].label} ให้เจ้าของตั้งในหน้าข้อมูลบริษัทก่อน`);
      else if (name === role) signers[name] = signer;
    }
    if (documentKind !== "expense_request") {
      stopIfMissing();
      return { signers, warnings };
    }
    const account = await lookUp(() => accountOf(text(payload.ownerUserId)));
    if (!account) missing(`${text(payload.requesterName) || "ผู้ขอเบิก"} ยังไม่ได้กรอกบัญชีรับเงินในหน้าข้อมูลส่วนตัว`);
    stopIfMissing();
    if (account && account.accountName.replace(/\s+/g, " ") !== text(payload.requesterName).replace(/\s+/g, " "))
      warnings.push(`ชื่อบัญชีรับเงิน ${account.accountName} ไม่ตรงกับผู้ขอเบิก ${text(payload.requesterName)} ตรวจก่อนโอน`);
    const change = account && payload.expenseSet?.setId && await accountChange({ userId: account.userId, setId: payload.expenseSet.setId });
    if (change) warnings.push(change);
    return { signers, warnings, ...(account && { requesterAccount: account }) };
  };
  return Object.assign(sign, { approverWarnings, accountOf, accountChange });
}

const thaiDate = at => new Date(Date.parse(at) + 7 * 3600000).toISOString().slice(0, 10);
// The date a document of a monthly set is given by the server: a certificate has the day it
// was sent, never an earlier one, and the voucher the day of its slip. Nothing on a voucher
// that is not paid yet. The dates of the bills stay on their lines, and the accounting month,
// the number and the folders never follow this date.
const SET_DATE_FIELDS = { substitute_receipt: "receiptDate", cash_spend_declaration: "documentDate", payment_voucher: "documentDate" };
const setDocumentDate = (documentKind, { submittedAt, transferProof }) =>
  documentKind === "payment_voucher" ? transferProof?.date || "" : thaiDate(submittedAt);

const cents = value => Math.round(Number(String(value ?? "").replace(/,/g, "")) * 100) || 0;
// A later document of a monthly set repeats its request. It must claim the same amount,
// pay the same person, and a certificate must say for every bill who was paid and when.
function assertMatchesSet(payload, documentKind, setRef) {
  const stop = message => { throw Object.assign(new Error(message), { statusCode: 409, code: "DOCUMENT_SET_MISMATCH" }); };
  const { totals = {} } = payload;
  const total = totals.netPayment ?? totals.grossAmount ?? totals.totalAmount;
  if (cents(total) !== cents(setRef.amount)) stop(`ยอดเอกสาร ${(cents(total) / 100).toFixed(2)} บาท ไม่ตรงกับใบเบิก ${setRef.requestNo} ${setRef.amount} บาท`);
  if (documentKind === "payment_voucher" && text(payload.payeeName) !== text(setRef.requesterName))
    stop(`ผู้รับเงินในใบสำคัญจ่ายต้องเป็นผู้ขอเบิก ${setRef.requesterName} ตามใบเบิก ${setRef.requestNo}`);
  if (!["substitute_receipt", "cash_spend_declaration"].includes(documentKind)) return;
  const problems = setRef.bills.flatMap(bill => [[bill.date, "วันที่"], [bill.vendor, "ผู้รับเงิน"], [bill.attachmentNos?.length, "หลักฐาน"]]
    .filter(([value]) => !value).map(([, label]) => `บิล ${bill.billId}: ไม่มี${label}`));
  if (!setRef.bills.length || problems.length) stop(problems.join("\n") || "ใบเบิกไม่มีรายการบิล");
}

// The voucher of a monthly set is never closed without the name of who pays.
function assertPayerNamed({ documentKind, setRef, signers }) {
  if (documentKind === "payment_voucher" && setRef && !signers?.payer?.name)
    throw Object.assign(new Error(`ยังไม่ได้ตั้ง${SIGNER_ROLES.payer.label} ให้เจ้าของตั้งในหน้าข้อมูลบริษัทก่อน`), { statusCode: 409, code: "SIGNING_SETTINGS_MISSING" });
}

module.exports = { SERVER_FIELDS, SET_DATE_FIELDS, assertMatchesSet, assertPayerNamed, cleanSignerNames, contentHash, createDocumentSigning, lastSubmittedAt, pickServerFields, roleFor, setDocumentDate, thaiDate };
