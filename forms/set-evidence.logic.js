"use strict";
// Where the evidence of a monthly set is shown. Every file is stored once, with the expense
// request, and the request says which document shows it and in what order. Each PDF, the
// checklist, the approver's view and the Drive names read that one list. Documents made
// without it show the files stored with them.
const path = require("node:path");
const { EVIDENCE_LABELS } = require("./expense-request.logic.js");
const { sanitizeDriveName } = require("./google-drive.logic.js");

// A1_receipt_002.jpg is attachment A1-002.
const attachmentNoOf = (name) => (/^(A\d+)_.*?_(\d{3})(?:\.[^.]+)?$/.exec(name) || []).slice(1).join("-");

// The list of a request with the stored name, the original name and the heading of each file.
function requestEvidence(request = {}) {
  const stored = new Map(Object.entries(request.evidenceFiles || {}).flatMap(([key, files]) => (files || [])
    .filter((file) => file?.storedName)
    .map((file) => [attachmentNoOf(file.storedName), { name: file.storedName, originalName: file.originalName || "", label: EVIDENCE_LABELS[key] || "" }])));
  return (request.expenseSet?.evidence || []).map((entry) => ({ ...entry, ...stored.get(entry.attachmentNo) })).filter((entry) => entry.name);
}

// What a later document stores about the files it shows.
function evidenceRef(request, documentKind) {
  const evidence = requestEvidence(request).filter((entry) => entry.showOn === documentKind).map(({ showOn, ...entry }) => entry);
  return evidence.length ? { evidence, requestFolder: request.folderPath } : {};
}

// The kind of document that shows a file stored with this request.
const shownOn = (request, name) => requestEvidence(request).find((entry) => entry.name === name)?.showOn || "expense_request";

// On Drive a monthly set has a folder for every bill under raw/, from this accounting month on.
const BILL_FOLDERS_FROM = "2027-01";
const SHARED_FOLDER = "หลักฐานใช้ร่วมหลายบิล";
const REFUND_FOLDER = "สลิปโอนคืนผู้เบิก";
const REFUND_EVIDENCE = ["reimbursementSlip", "transferSlip"];
const REFUND_CODE = /^A4-/;
// A folder name may have 255 characters on a Mac or Windows computer. Only a shop name that
// would pass this is cut. A long name takes more lines in the heading.
const SHOP_NAME_LENGTH = 200;

// The folder of each bill, numbered as in the table of the request, and where a file belongs.
// The request and the later documents of a set both hold the bills, so the evidence pages of
// every document carry the names of the folders.
function billFolders({ expenseSet, expenseLines, setRef }) {
  const bills = ((expenseSet ? expenseLines : setRef?.bills) || []).map((line, index) => {
    const no = String(index + 1).padStart(2, "0");
    const shop = [...sanitizeDriveName(line.vendor, "ไม่ระบุร้าน")];
    const shortShop = shop.length > SHOP_NAME_LENGTH ? `${shop.slice(0, SHOP_NAME_LENGTH).join("").trim()}…` : shop.join("");
    return { no, billId: line.billId, attachmentNos: line.attachmentNos || [], folder: sanitizeDriveName([`บิล ${no}`, line.date, shortShop, line.paidAmount].filter(Boolean).join(" - ")) };
  });
  const billsOf = (attachmentNo) => bills.filter((bill) => bill.attachmentNos.includes(attachmentNo));
  // The folder of a file stored with the request, and the heading of its pages.
  // No folder: the file belongs to no bill.
  const placeOf = (name) => {
    const attachmentNo = attachmentNoOf(name);
    if (REFUND_CODE.test(attachmentNo)) return { folder: REFUND_FOLDER, heading: REFUND_FOLDER };
    const users = billsOf(attachmentNo);
    if (users.length > 1) return { folder: SHARED_FOLDER, heading: `${SHARED_FOLDER} - บิล ${users.map((bill) => bill.no).join(", ")}` };
    return { folder: users[0]?.folder || "", heading: users[0]?.folder || "" };
  };
  return {
    folders: bills.map((bill) => bill.folder),
    placeOf,
    // The same for a file stored with this document. Only the request stores evidence of bills.
    placeOfOwn(document, name) {
      if (document.expenseSet) return placeOf(name);
      const refund = REFUND_EVIDENCE.some((key) => document.evidenceFiles?.[key]?.some((file) => file?.storedName === name));
      return refund ? { folder: REFUND_FOLDER, heading: REFUND_FOLDER } : { folder: "", heading: "" };
    },
    // The attachments a bill names without a stored file, or that the request gives to another bill.
    problems(storedNames) {
      const stored = new Set(storedNames.map(attachmentNoOf));
      return [
        ...bills.flatMap((bill) => bill.attachmentNos.filter((no) => !stored.has(no)).map((no) => `บิล ${bill.no}: ไม่พบไฟล์ ${no}`)),
        ...(expenseSet?.evidence || []).filter((entry) => entry.billId && !billsOf(entry.attachmentNo).some((bill) => bill.billId === entry.billId))
          .map((entry) => `ไฟล์ ${entry.attachmentNo} ไม่ตรงกับบิล ${entry.billId}`),
      ];
    },
  };
}

// The files after a document, folder by folder. `own` are the names stored with it. In a
// monthly set every file has the heading that its pages carry.
function annexesOf(rootDir, document, own) {
  const rawDir = (folderPath) => path.join(rootDir, folderPath, "raw");
  const { expenseSet, setRef } = document;
  const bills = expenseSet || setRef ? billFolders(document) : null;
  const listed = expenseSet ? requestEvidence(document) : [];
  const elsewhere = new Set(listed.map((entry) => entry.name));
  const ownNames = [...listed.filter((entry) => entry.showOn === "expense_request").map((entry) => entry.name), ...[...new Set(own)].filter((name) => !elsewhere.has(name))];
  const headed = (file, place) => ({ ...file, ...(place?.heading && { heading: place.heading }) });
  return [
    ...(setRef?.evidence?.length ? [{ dir: rawDir(setRef.requestFolder), files: setRef.evidence.map(({ name, label }) => headed({ name, label }, bills.placeOf(name))) }] : []),
    { dir: rawDir(document.folderPath), files: ownNames.map((name) => headed({ name }, bills?.placeOfOwn(document, name))) },
  ].filter((group) => group.files.length);
}

module.exports = { BILL_FOLDERS_FROM, annexesOf, attachmentNoOf, billFolders, evidenceRef, requestEvidence, shownOn };
