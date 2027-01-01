"use strict";
// Where the evidence of a monthly set is shown. Every file is stored once, with the expense
// request, and the request says which document shows it and in what order. Each PDF, the
// checklist, the approver's view and the Drive names read that one list. Documents made
// without it show the files stored with them.
const path = require("node:path");
const { EVIDENCE_LABELS } = require("./expense-request.logic.js");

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

// The files after a document, folder by folder. `own` are the names stored with it.
function annexesOf(rootDir, document, own) {
  const rawDir = (folderPath) => path.join(rootDir, folderPath, "raw");
  const files = (names) => names.map((name) => ({ name }));
  const { expenseSet, setRef } = document;
  const listed = expenseSet ? requestEvidence(document) : [];
  const elsewhere = new Set(listed.map((entry) => entry.name));
  return [
    ...(setRef?.evidence?.length ? [{ dir: rawDir(setRef.requestFolder), files: setRef.evidence.map(({ name, label }) => ({ name, label })) }] : []),
    { dir: rawDir(document.folderPath), files: files([...listed.filter((entry) => entry.showOn === "expense_request").map((entry) => entry.name), ...[...new Set(own)].filter((name) => !elsewhere.has(name))]) },
  ].filter((group) => group.files.length);
}

// The kind of document that shows a file stored with this request.
const shownOn = (request, name) => requestEvidence(request).find((entry) => entry.name === name)?.showOn || "expense_request";

module.exports = { annexesOf, attachmentNoOf, evidenceRef, requestEvidence, shownOn };
