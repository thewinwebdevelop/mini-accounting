const { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { execFile } = require("node:child_process");
const { existsSync } = require("node:fs");
const { homedir } = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");

const {
  EXPENSE_REQUEST_STATUS_LABELS,
  buildExpensePayload,
  buildRawFileName,
  formatPayloadMarkdown,
  validateExpenseRequest,
} = require("./expense-request.logic.js");
const {
  SUBSTITUTE_RECEIPT_STATUS_LABELS,
  assertSubstituteReceiptTransition,
  buildSubstituteReceiptPayload,
  buildSubstituteReceiptRawFileName,
  formatSubstituteReceiptMarkdown,
  normalizeSubstituteReceiptStatus,
  validateSubstituteReceipt,
  validateSubstituteReceiptPeriod,
} = require("./substitute-receipt.logic.js");
const {
  LIGHTWEIGHT_DOCUMENT_KINDS,
  WORKFLOW_DOCUMENT_PREFIXES,
  WORKFLOW_DOCUMENT_PDF_VERSION,
  WORKFLOW_DOCUMENT_STATUS_LABELS,
  STOCK_COST_EVIDENCE,
  buildWorkflowDocumentRawFileName,
  formatWorkflowDocumentMarkdown,
  goodsReceiptStockLines,
  sanitizeEvidenceKey,
  validateGoodsReceiptStock,
  validateStockCostCompletion,
} = require("./workflow-document.logic.js");
const { SERVER_FIELDS, SET_DATE_FIELDS, assertMatchesSet, assertPayerNamed, cleanSignerNames, contentHash, lastSubmittedAt, pickServerFields, setDocumentDate } = require("./document-signing.logic.js");
const { assertDocumentTransition } = require("./document-lifecycle.logic.js");
const { bangkokDate } = require("./bangkok-date.logic.js");
const { canonicalHash } = require("./data-backend.logic.js");
const {
  DOCUMENT_TYPE_DEFINITIONS,
  buildWorkflowTransactionPayload,
  deriveWorkflowProgress,
  formatWorkflowSummaryMarkdown,
  getDefaultWorkflowTemplates,
  getDocumentTypeDefinition,
  normalizeDocumentWorkflowStatus,
  normalizeWorkflowTemplate,
  stockReceivingStep,
  validateWorkflowTemplate,
} = require("./workflow.logic.js");
const {
  buildWorkflowPrefillContext,
  RECEIVABLE_PREFILL_GROUPS,
} = require("./workflow-prefill.logic.js");
const { getCompanySettings } = require("./company-settings.logic.js");
const { sanitizeDriveName, uploadFilesToGoogleDrive } = require("./google-drive.logic.js");
const { recordMonthlyExpense, findMonthlyExpenseSourceKeyConflicts, deleteMonthlyExpenseRowsBySourceKey } = require("./google-sheets.logic.js");
const {
  createPurchaseInMovement,
  createPurchaseInMovementsForReference,
  listStockMovementsByReference,
  listInventoryBalances,
  reversePurchaseInMovementsByReference,
} = require("./inventory.logic.js");
const {
  allocateDocumentNumber,
  peekNextDocumentNumber,
  getDocumentIndexRowByNumber,
  queryDocumentIndexRows,
  indexDocument,
  withDocumentIndexDatabase,
} = require("./document-index.logic.js");
const {
  assertVendorSelection,
  createVendor,
  findVendorMatches,
  buildVendorSnapshot,
  getVendorById,
  listVendors,
  normalizeVendorInput,
  updateVendor,
  vendorSnapshotFromRecord,
} = require("./vendor.logic.js");

const storedFiles = require("./stored-files.logic.js");
const { annexesOf, billFolders, evidenceRef, shownOn } = require("./set-evidence.logic.js");
const execFileAsync = promisify(execFile);
const pdfGeneratorPath = path.join(__dirname, "..", "scripts", "generate_expense_pdfs.py");
const workflowDocumentPdfGeneratorPath = path.join(__dirname, "..", "scripts", "generate_workflow_document_pdf.py");
const workflowAuditPacketPdfGeneratorPath = path.join(__dirname, "..", "scripts", "generate_workflow_audit_packet_pdf.py");
const workflowPacketPdfGeneratorPath = path.join(__dirname, "..", "scripts", "generate_workflow_packet_pdf.py");
const workflowDocumentMutationQueues = new Map();
const expenseRequestMutationQueues = new Map();
const substituteReceiptMutationQueues = new Map();
const workflowCancellationQueues = new Map();
const workflowMutationGates = new Map();
const workflowMutationLeases = new Map();
// An in-memory admission barrier closes the small interval between a
// cancellation request and its durable sidecar.  It is always set/cleared
// under the short mutation gate; remote work only sees it while acquiring a
// lease and never holds the gate across the network call.
const workflowCancellationIntents = new Map();

const EXPENSE_NUMBERED_STATUS_LABELS = {
  draft: "แบบร่าง",
  pending_approval: "รอตรวจอนุมัติ",
  submitted: "รอตรวจอนุมัติ",
  approved: "อนุมัติแล้ว",
  completed: "เสร็จสิ้น",
  cancelled: "ยกเลิก",
};
const LEGACY_DRAFT_ID_PATTERN = /^DRAFT-\d{4}-(0[1-9]|1[0-2])-[A-Za-z0-9-]+$/;
const LEGACY_SR_DRAFT_ID_PATTERN = /^SR-DRAFT-\d{4}-(0[1-9]|1[0-2])-[A-Za-z0-9-]+$/;
const EXPENSE_NUMBER_PATTERN = /^REQ-\d{4}-(0[1-9]|1[0-2])-\d{4}$/;
const SUBSTITUTE_RECEIPT_NUMBER_PATTERN = /^SR-\d{4}-(0[1-9]|1[0-2])-\d{4}$/;
const WORKFLOW_TRANSACTION_NUMBER_PATTERN = /^TXN-\d{4}-(0[1-9]|1[0-2])-\d{4}$/;
const WORKFLOW_CANCELLATION_SCHEMA_VERSION = 1;

function withMutationQueue(queue, rootDir, documentNo, work) {
  const key = `${path.resolve(rootDir)}\u0000${documentNo}`;
  const previous = queue.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  queue.set(key, next);
  return next.finally(() => {
    if (queue.get(key) === next) queue.delete(key);
  });
}

function withExpenseRequestMutation(rootDir, requestNo, work) {
  return withMutationQueue(expenseRequestMutationQueues, rootDir, requestNo, work);
}

function withSubstituteReceiptMutation(rootDir, receiptNo, work) {
  return withMutationQueue(substituteReceiptMutationQueues, rootDir, receiptNo, work);
}

function createStateError(code, message, statusCode = 409) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function withWorkflowDocumentMutation(rootDir, documentKind, documentNo, work) {
  const key = `${path.resolve(rootDir)}\u0000${documentKind}\u0000${documentNo}`;
  const previous = workflowDocumentMutationQueues.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  workflowDocumentMutationQueues.set(key, next);
  return next.finally(() => {
    if (workflowDocumentMutationQueues.get(key) === next) workflowDocumentMutationQueues.delete(key);
  });
}

// A short per-transaction gate serializes the final local read/decision/write
// boundary of forward actions with cancellation sidecar creation. It is kept
// separate from the cancellation queue so Google network work never nests this
// gate or holds it across an external call.
function withWorkflowMutationGate(rootDir, transactionNo, work) {
  const key = `${path.resolve(rootDir)}\u0000${transactionNo}`;
  const previous = workflowMutationGates.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  workflowMutationGates.set(key, next);
  return next.finally(() => {
    if (workflowMutationGates.get(key) === next) workflowMutationGates.delete(key);
  });
}

async function withWorkflowMutationLease(rootDir, transactionNo, work) {
  if (!transactionNo) return work();
  const key = `${path.resolve(rootDir)}\u0000${transactionNo}`;
  let previous;
  let release;
  let lease;
  await withWorkflowMutationGate(rootDir, transactionNo, async () => {
    if (workflowCancellationIntents.has(key)) {
      throw workflowCancellationError("WORKFLOW_CANCELLATION_IN_PROGRESS", "Workflow นี้อยู่ระหว่างการยกเลิก");
    }
    previous = workflowMutationLeases.get(key) || Promise.resolve();
    lease = previous.catch(() => {}).then(() => new Promise((resolve) => { release = resolve; }));
    workflowMutationLeases.set(key, lease);
  });
  await previous.catch(() => {});
  try { return await work(); }
  finally {
    release();
    if (workflowMutationLeases.get(key) === lease) workflowMutationLeases.delete(key);
  }
}

async function awaitWorkflowMutationLease(rootDir, transactionNo) {
  if (!transactionNo) return;
  const key = `${path.resolve(rootDir)}\u0000${transactionNo}`;
  await (workflowMutationLeases.get(key) || Promise.resolve()).catch(() => {});
}

function cancellationIntentKey(rootDir, transactionNo) {
  return `${path.resolve(rootDir)}\u0000${transactionNo}`;
}

async function setWorkflowCancellationIntent(rootDir, transactionNo) {
  const key = cancellationIntentKey(rootDir, transactionNo);
  await withWorkflowMutationGate(rootDir, transactionNo, async () => {
    workflowCancellationIntents.set(key, true);
  });
}

async function clearWorkflowCancellationIntent(rootDir, transactionNo) {
  const key = cancellationIntentKey(rootDir, transactionNo);
  await withWorkflowMutationGate(rootDir, transactionNo, async () => {
    workflowCancellationIntents.delete(key);
  });
}

// Fixed name so the packet always overwrites the previous one on refresh
// (there is only ever one packet per transaction) and so the transaction
// page and API tests can reference it by a known name rather than a glob.
const WORKFLOW_PACKET_PDF_FILE_NAME = "99_ชุดรวมเอกสาร_workflow-transaction.pdf";
const WORKFLOW_AUDIT_PACKET_PDF_FILE_NAME = "02_ชุดรวมเอกสาร_audit-packet.pdf";

function getMonthParts(accountingMonth = "") {
  const [year, month] = String(accountingMonth).split("-");
  if (!/^\d{4}$/.test(year) || !/^\d{2}$/.test(month)) {
    throw new Error("Invalid accounting month");
  }
  return { year, month };
}

function getDraftMonthDir(rootDir, accountingMonth) {
  const { year, month } = getMonthParts(accountingMonth);
  return path.join(rootDir, "drafts", year, month);
}

function createDraftId(accountingMonth) {
  const { year, month } = getMonthParts(accountingMonth);
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `DRAFT-${year}-${month}-${unique}`;
}

function getDraftFolderPath(accountingMonth, draftId) {
  const { year, month } = getMonthParts(accountingMonth);
  return path.join("drafts", year, month, draftId);
}

function createSubstituteReceiptDraftId(accountingMonth) {
  const { year, month } = getMonthParts(accountingMonth);
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `SR-DRAFT-${year}-${month}-${unique}`;
}

function getSubstituteReceiptDraftFolderPath(accountingMonth, draftId) {
  const { year, month } = getMonthParts(accountingMonth);
  return path.join("drafts", year, month, "substitute-receipts", draftId);
}

// Used to scan folder names under documents/YYYY/MM/... for the highest
// sequence in use, while allocateExpenseRequestNumber (the real write-path
// allocator, below) read the same "next number" from the
// document_number_allocations ledger instead. Two different sources of
// truth for the same question meant a "/next" preview could show REQ-...-0007
// while the request that actually got submitted a moment later became
// REQ-...-0008 (a concurrent submission won the race), or — permanently,
// once it first happened — a folder failing to get created after a number
// was allocated (see the module comment in document-index.logic.js) would
// leave the disk scan and the ledger disagreeing forever, since the disk
// scan has no way to know a number was ever spent. peekNextDocumentNumber
// reads the exact same ledger allocateExpenseRequestNumber writes to, so the
// number a form previews is always the number the next real submission will
// receive — and being a plain SELECT with no INSERT, it can be called any
// number of times (reopening the form, switching months) without ever
// spending a real document number itself.
async function getNextExpenseRequestInfo(rootDir, accountingMonth) {
  // Validates the accountingMonth format exactly as before (throws the same
  // "Invalid accounting month" error) even though only that validation is
  // used here now — the number itself comes from the ledger.
  getMonthParts(accountingMonth);

  return withDocumentIndexDatabase(rootDir, (db) => {
    const { sequence, documentNo } = peekNextDocumentNumber(db, {
      documentKind: "expense_request",
      accountingMonth,
    });
    return { sequence, requestNo: documentNo };
  });
}

async function getNextSubstituteReceiptInfo(rootDir, accountingMonth) {
  getMonthParts(accountingMonth);

  return withDocumentIndexDatabase(rootDir, (db) => {
    const { sequence, documentNo } = peekNextDocumentNumber(db, {
      documentKind: "substitute_receipt",
      accountingMonth,
    });
    return { sequence, receiptNo: documentNo };
  });
}

// Unlike getNextExpenseRequestInfo/getNextSubstituteReceiptInfo/
// getNextWorkflowTransactionInfo, this function has exactly one caller
// (handleWorkflowDocumentSubmission in local-server.mjs, right before a
// lightweight document is actually created) and no separate read-only
// "preview the next number" route, so it is safe — and necessary, to close
// the scan-then-write race described in the module-level comment above — to
// make this the real atomic allocation rather than a scan.
async function getNextWorkflowDocumentInfo(rootDir, documentKind, accountingMonth) {
  const prefix = WORKFLOW_DOCUMENT_PREFIXES[documentKind];
  if (!prefix) throw new Error(`Invalid workflow document kind: ${documentKind}`);

  // Validates the accountingMonth format exactly as before (throws the same
  // "Invalid accounting month" error), even though only its side effect
  // (validation) is used here — the actual number now comes from the DB
  // ledger, keyed on documentKind directly rather than a rebuilt prefix.
  getMonthParts(accountingMonth);

  return withDocumentIndexDatabase(rootDir, (db) => {
    const { sequence, documentNo } = allocateDocumentNumber(db, {
      documentKind,
      accountingMonth,
    });
    return { sequence, documentNo };
  });
}

async function getNextWorkflowTransactionInfo(rootDir, accountingMonth) {
  getMonthParts(accountingMonth);

  return withDocumentIndexDatabase(rootDir, (db) => {
    const { sequence, documentNo } = peekNextDocumentNumber(db, {
      documentKind: "workflow_transaction",
      accountingMonth,
    });
    return { sequence, transactionNo: documentNo };
  });
}

// The real write-path allocators. Each of getNextExpenseRequestInfo/
// getNextSubstituteReceiptInfo/getNextWorkflowTransactionInfo above is a
// read-only peek at the exact same document_number_allocations ledger these
// write to (see peekNextDocumentNumber in document-index.logic.js) — the two
// used to read from different sources entirely (the preview scanned disk
// folder names, these always read the ledger), which is what let a "/next"
// preview permanently disagree with the number a submission actually
// received. They still differ in one respect: only these are allowed to
// actually spend a number (via allocateDocumentNumber's INSERT), because
// only these run on the real write path (the moment a document is actually
// about to be created) rather than on every form open/month change. A UNIQUE
// constraint on (document_kind, accounting_month, sequence) in SQLite makes
// a second caller landing on the same sequence fail its INSERT rather than
// silently succeed, so the allocator retries with the next number instead of
// ever handing out a duplicate. See document-index.logic.js for why the
// ledger is a separate table from the documents index itself.
async function allocateExpenseRequestNumber(rootDir, accountingMonth, numberAllocator, requestKey = "") {
  if (typeof numberAllocator === "function") {
    const allocated = await numberAllocator({ documentKind: "expense_request", accountingMonth, requestKey });
    return { sequence: allocated.sequence, requestNo: allocated.documentNo };
  }
  return withDocumentIndexDatabase(rootDir, (db) => {
    const { sequence, documentNo } = allocateDocumentNumber(db, {
      documentKind: "expense_request",
      accountingMonth,
    });
    return { sequence, requestNo: documentNo };
  });
}

async function allocateSubstituteReceiptNumber(rootDir, accountingMonth, numberAllocator, requestKey = "") {
  if (typeof numberAllocator === "function") {
    const allocated = await numberAllocator({ documentKind: "substitute_receipt", accountingMonth, requestKey });
    return { sequence: allocated.sequence, receiptNo: allocated.documentNo };
  }
  return withDocumentIndexDatabase(rootDir, (db) => {
    const { sequence, documentNo } = allocateDocumentNumber(db, {
      documentKind: "substitute_receipt",
      accountingMonth,
    });
    return { sequence, receiptNo: documentNo };
  });
}

function allocateWorkflowTransactionNumber(rootDir, accountingMonth) {
  return withDocumentIndexDatabase(rootDir, (db) => {
    const { sequence, documentNo } = allocateDocumentNumber(db, {
      documentKind: "workflow_transaction",
      accountingMonth,
    });
    return { sequence, transactionNo: documentNo };
  });
}

function splitBuffer(buffer, delimiter) {
  const parts = [];
  let start = 0;
  let index = buffer.indexOf(delimiter, start);

  while (index !== -1) {
    parts.push(buffer.subarray(start, index));
    start = index + delimiter.length;
    index = buffer.indexOf(delimiter, start);
  }

  parts.push(buffer.subarray(start));
  return parts;
}

function trimMultipartPart(buffer) {
  let start = 0;
  let end = buffer.length;

  if (buffer.subarray(0, 2).toString("latin1") === "\r\n") start = 2;
  if (buffer.subarray(start, start + 2).toString("latin1") === "--") return null;
  if (buffer.subarray(end - 2, end).toString("latin1") === "\r\n") end -= 2;
  if (buffer.subarray(end - 2, end).toString("latin1") === "--") return null;

  return buffer.subarray(start, end);
}

function parseContentDisposition(value = "") {
  const result = {};
  for (const segment of value.split(";")) {
    const [rawKey, ...rawValue] = segment.trim().split("=");
    if (!rawValue.length) continue;
    result[rawKey] = rawValue.join("=").replace(/^"|"$/g, "");
  }
  return result;
}

function parseMultipartForm(body, contentType = "") {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) {
    throw new Error("Missing multipart boundary");
  }

  const boundary = Buffer.from(`--${boundaryMatch[1] || boundaryMatch[2]}`, "latin1");
  const fields = {};
  const files = [];

  for (const rawPart of splitBuffer(body, boundary).slice(1)) {
    const part = trimMultipartPart(rawPart);
    if (!part?.length) continue;

    const headerEnd = part.indexOf(Buffer.from("\r\n\r\n", "latin1"));
    if (headerEnd === -1) continue;

    const headerText = part.subarray(0, headerEnd).toString("latin1");
    const content = part.subarray(headerEnd + 4);
    const headers = Object.fromEntries(
      headerText.split("\r\n").map((line) => {
        const separator = line.indexOf(":");
        return [line.slice(0, separator).toLowerCase(), line.slice(separator + 1).trim()];
      }),
    );
    const disposition = parseContentDisposition(headers["content-disposition"]);
    if (!disposition.name) continue;

    if (!disposition.filename) {
      fields[disposition.name] = content.toString("utf8");
      continue;
    }

    files.push({
      evidenceKey: disposition.name.replace(/^evidence_/, ""),
      originalName: disposition.filename,
      type: headers["content-type"] || "application/octet-stream",
      buffer: content,
    });
  }

  return { fields, files };
}

// keyNormalizer defaults to identity so expense-request and substitute-receipt
// (whose evidenceKey values are never sanitized/collapsed before naming) keep
// counting against the raw key exactly as before. workflow-document is the one
// caller that passes its own sanitizeEvidenceKey here — see prepareUploadRecords.
function countEvidenceFiles(evidenceFiles = {}, keyNormalizer = (key) => key) {
  const counts = {};
  for (const [key, files] of Object.entries(evidenceFiles)) {
    const normalizedKey = keyNormalizer(key);
    const fileCount = Array.isArray(files) ? files.length : 0;
    counts[normalizedKey] = (counts[normalizedKey] ?? 0) + fileCount;
  }
  return counts;
}

// fileNameBuilder derives the stored file's slug from evidenceKey internally
// (workflow-document's buildWorkflowDocumentRawFileName sanitizes it, lowercasing
// and stripping a wide character class including dots). Left uncorrected, two
// different raw evidenceKeys that sanitize to the same slug ("a.b" and "ab" both
// become "ab") would each start counting from 0 here and collide on the same
// stored file name, silently clobbering one upload with the other. keyNormalizer
// lets a caller (workflow-document only — see saveWorkflowDocument) count against
// the same slug fileNameBuilder will actually use, so colliding raw keys share
// one counter ("ab_001", "ab_002") instead of each claiming "ab_001". Defaults to
// identity so expense-request and substitute-receipt, which pass no normalizer,
// see no behavior change.
function prepareUploadRecords(uploads = [], existingEvidenceFiles = {}, fileNameBuilder = buildRawFileName, keyNormalizer = (key) => key) {
  const counts = countEvidenceFiles(existingEvidenceFiles, keyNormalizer);
  const evidenceFiles = {};
  const writes = [];

  for (const upload of uploads) {
    if (!upload?.evidenceKey || !upload.buffer?.length) continue;
    const countingKey = keyNormalizer(upload.evidenceKey);
    const nextIndex = counts[countingKey] ?? 0;
    counts[countingKey] = nextIndex + 1;

    const storedName = fileNameBuilder(upload.evidenceKey, upload.originalName, nextIndex);
    const fileRecord = {
      evidenceKey: upload.evidenceKey,
      originalName: upload.originalName,
      storedName,
      size: upload.buffer.length,
      type: upload.type || "application/octet-stream",
    };

    if (!evidenceFiles[upload.evidenceKey]) evidenceFiles[upload.evidenceKey] = [];
    evidenceFiles[upload.evidenceKey].push(fileRecord);
    writes.push({
      fileRecord,
      buffer: upload.buffer,
    });
  }

  return {
    evidenceFiles,
    writes,
  };
}

function groupUploadsByEvidence(uploads = [], existingEvidenceFiles = {}) {
  return prepareUploadRecords(uploads, existingEvidenceFiles).evidenceFiles;
}

function mergeEvidenceFiles(...sources) {
  const merged = {};
  for (const source of sources) {
    for (const [key, files] of Object.entries(source ?? {})) {
      if (!Array.isArray(files) || files.length === 0) continue;
      if (!merged[key]) merged[key] = [];
      merged[key].push(...files.map((file) => ({ ...file })));
    }
  }
  return merged;
}

// Takes saved files out of a draft. What was removed stays listed on the document, so a
// later upload never gets an old file's name and a copy left on another server's disk
// is never published again.
function removeSavedEvidence({ stored = {}, evidenceFiles = {}, names = [], status }) {
  const removed = Array.isArray(stored.removedEvidence) ? [...stored.removedEvidence] : [];
  const wanted = new Set((Array.isArray(names) ? names : []).map(String));
  if (!wanted.size) return { evidenceFiles, removedEvidence: removed };
  if (status !== "draft") throw createStateError("EVIDENCE_LOCKED", "ลบไฟล์แนบได้เฉพาะเอกสารที่เป็นแบบร่าง", 409);
  const kept = {};
  const removedAt = new Date().toISOString();
  for (const [evidenceKey, files] of Object.entries(evidenceFiles)) {
    if (!Array.isArray(files)) continue;
    const rest = files.filter((file) => {
      if (!wanted.delete(String(file?.storedName || ""))) return true;
      removed.push({ evidenceKey, storedName: file.storedName, originalName: file.originalName || "", removedAt });
      return false;
    });
    if (rest.length) kept[evidenceKey] = rest;
  }
  if (wanted.size) throw createStateError("EVIDENCE_NOT_FOUND", `ไม่พบไฟล์แนบ ${[...wanted].join(", ")} ให้โหลดหน้านี้ใหม่`, 409);
  return { evidenceFiles: kept, removedEvidence: removed };
}

function evidenceWithRemoved(evidenceFiles, removedEvidence) {
  const removed = {};
  for (const file of removedEvidence) (removed[file.evidenceKey] ||= []).push(file);
  return mergeEvidenceFiles(evidenceFiles, removed);
}

function setRemovedEvidence(payload, removedEvidence) {
  if (removedEvidence.length) payload.removedEvidence = removedEvidence;
  else delete payload.removedEvidence;
}

async function deleteRemovedEvidence(rawDir, removedEvidence = []) {
  for (const { storedName } of removedEvidence) {
    await rm(assertPathWithinDirectory(rawDir, path.join(rawDir, String(storedName)), "ชื่อไฟล์แนบไม่ถูกต้อง"), { force: true });
  }
}

function flattenEvidenceFiles(evidenceFiles = {}) {
  return Object.values(evidenceFiles).flat().filter(Boolean);
}

function getPythonExecutable() {
  if (process.env.SWEET_HOUSE_PYTHON) return process.env.SWEET_HOUSE_PYTHON;
  if (process.env.PYTHON) return process.env.PYTHON;

  const bundledPython = path.join(
    homedir(),
    ".cache",
    "codex-runtimes",
    "codex-primary-runtime",
    "dependencies",
    "python",
    "bin",
    "python3",
  );

  return existsSync(bundledPython) ? bundledPython : "python3";
}

// On Cloud Run one PDF is drawn at a time: two large ones together do not fit in its memory.
let lastPdf = Promise.resolve();
async function runPdfGenerator(args) {
  const draw = () => {
    if (storedFiles.active()) storedFiles.returnMemory();
    return execFileAsync(getPythonExecutable(), args, { maxBuffer: 1024 * 1024 });
  };
  const drawing = storedFiles.active() ? lastPdf.then(draw) : draw();
  lastPdf = drawing.catch(() => {});
  const { stdout, stderr } = await drawing;
  if (stderr.trim()) console.warn(stderr.trim());
  return JSON.parse(stdout);
}

// The evidence pages of a document: the files it shows, with their page copies made.
async function readyAnnexes(rootDir, document, own = rawFileNames(document)) {
  const annexes = annexesOf(rootDir, document, own);
  for (const { dir, files } of annexes) await storedFiles.readyForPdf(dir, files.map((file) => file.name));
  return annexes;
}

async function generateExpensePdfs({ payloadPath, outputDir, rawDir, rootDir, payload }) {
  await mkdir(outputDir, { recursive: true });
  const annexes = await readyAnnexes(rootDir, payload);
  return runPdfGenerator([
    pdfGeneratorPath,
    "--payload",
    payloadPath,
    "--output-dir",
    outputDir,
    "--raw-dir",
    rawDir,
    "--annexes",
    JSON.stringify(annexes),
  ]);
}

async function generateSubstituteReceiptPdfs(options) {
  return generateExpensePdfs(options);
}

async function generateWorkflowDocumentPdf({ payloadPath, outputDir }) {
  await mkdir(outputDir, { recursive: true });
  return runPdfGenerator([
    workflowDocumentPdfGeneratorPath,
    "--payload",
    payloadPath,
    "--output-dir",
    outputDir,
  ]);
}

async function generateWorkflowAuditPacketPdf({ payloadPath, formPath, rawDir, annexes, outputPath }) {
  await mkdir(path.dirname(outputPath), { recursive: true });
  return runPdfGenerator([
    workflowAuditPacketPdfGeneratorPath,
    "--payload",
    payloadPath,
    "--form",
    formPath,
    "--raw-dir",
    rawDir,
    "--annexes",
    JSON.stringify(annexes),
    "--output",
    outputPath,
  ]);
}

// The packet PDF is a transaction-level summary/index, not a merge of the
// child documents' own PDFs — it lists the template, every step and its
// status, every child document with its own number/status, and the PDF/raw
// files that belong to each, so the whole transaction can be handed over as
// one document. Unlike generateWorkflowDocumentPdf (which is handed an
// already-written payload file), this helper owns writing its own payload
// JSON — {transaction, childDocuments} — into the transaction's data folder
// (a sibling of outputPath's pdf/ folder) because no persisted record already
// combines a transaction with its live-resolved child documents.
async function generateWorkflowPacketPdf({ transaction, childDocuments, summaryPage, outputPath }) {
  const pdfDir = path.dirname(outputPath);
  const dataDir = path.join(path.dirname(pdfDir), "data");
  await mkdir(pdfDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const payloadPath = path.join(dataDir, "workflow-packet-payload.json");
  await writeFile(
    payloadPath,
    JSON.stringify({ transaction, childDocuments, summaryPage }, null, 2),
    "utf8",
  );

  return runPdfGenerator([
    workflowPacketPdfGeneratorPath,
    "--payload",
    payloadPath,
    "--output",
    outputPath,
  ]);
}

async function findDraftRecords(rootDir, includeSubmitted = false) {
  const draftsRoot = path.join(rootDir, "drafts");
  const records = [];

  async function walk(dir) {
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return;
    }

    for (const entry of entries) {
      const absolutePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
        continue;
      }

      if (entry.name !== "draft.json") continue;
      const record = JSON.parse(await readFile(absolutePath, "utf8"));
      if (!LEGACY_DRAFT_ID_PATTERN.test(String(record.draftId || ""))) continue;
      if (!includeSubmitted && record.status === "submitted") continue;
      records.push({
        ...record,
        absoluteFolderPath: path.join(rootDir, record.folderPath),
      });
    }
  }

  await walk(draftsRoot);
  return records.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

async function getExpenseDraft(rootDir, draftId, options = {}) {
  if (!LEGACY_DRAFT_ID_PATTERN.test(String(draftId || ""))) throw new Error("Draft not found");
  const includeSubmitted = options.includeSubmitted === undefined ? true : options.includeSubmitted;
  const records = await findDraftRecords(rootDir, includeSubmitted);
  const draft = records.find((record) => record.draftId === draftId);
  if (!draft) throw new Error("Draft not found");
  const rawFiles = await listLegacyDraftRawFiles(rootDir, draft, "expense_request");
  for (const file of rawFiles) file.url = `/api/expense-drafts/${encodeURIComponent(draftId)}/files/raw/${encodeURIComponent(file.name)}`;
  return {
    ...draft,
    legacyReadOnly: true,
    status: "draft",
    evidenceFiles: draft.evidenceFiles || {},
    rawFiles,
  };
}

async function assertLegacyDraftRecordContained(rootDir, draft, kind) {
  const pattern = kind === "substitute_receipt" ? LEGACY_SR_DRAFT_ID_PATTERN : LEGACY_DRAFT_ID_PATTERN;
  if (!pattern.test(String(draft.draftId || ""))) throw new Error("ไม่พบแบบร่างเก่า");
  const rootReal = await realpath(rootDir);
  const folderPath = path.resolve(rootReal, String(draft.folderPath || ""));
  if (!folderPath.startsWith(`${rootReal}${path.sep}`)) throw new Error("ที่อยู่แบบร่างไม่ถูกต้อง");
  const folderReal = await realpath(folderPath);
  assertPathWithinDirectory(rootReal, folderReal, "ที่อยู่แบบร่างไม่ถูกต้อง");
  if (!(await stat(folderReal)).isDirectory()) throw new Error("ที่อยู่แบบร่างไม่ถูกต้อง");
  const rawPath = path.join(folderReal, "raw");
  let rawReal;
  try { rawReal = await realpath(rawPath); } catch (error) {
    if (error.code === "ENOENT") return { rawDir: null };
    throw error;
  }
  assertPathWithinDirectory(rootReal, rawReal, "ที่อยู่ไฟล์แนบไม่ถูกต้อง");
  if (!(await stat(rawReal)).isDirectory()) throw new Error("ที่อยู่ไฟล์แนบไม่ถูกต้อง");
  return { rawDir: rawReal };
}

async function listLegacyDraftRawFiles(rootDir, draft, kind) {
  const { rawDir } = await assertLegacyDraftRecordContained(rootDir, draft, kind);
  if (!rawDir) return [];
  const storedFiles = new Set(flattenEvidenceFiles(draft.evidenceFiles || {}).map((file) => file.storedName));
  const names = Array.isArray(draft.rawFiles) ? draft.rawFiles : [];
  const allowed = names.length ? names : [...storedFiles];
  const files = [];
  for (const name of allowed) {
    if (typeof name !== "string" || !name || name.includes("/") || name.includes("\\") || name === "." || name === "..") continue;
    if (!storedFiles.has(name) && names.length) continue;
    const absolutePath = path.join(rawDir, name);
    try {
      const fileReal = await realpath(absolutePath);
      assertPathWithinDirectory(rawDir, fileReal, "ที่อยู่ไฟล์แนบไม่ถูกต้อง");
      const info = await stat(fileReal);
      if (!info.isFile()) continue;
      files.push({ name, storedName: name, path: `raw/${name}`, absolutePath: fileReal, size: info.size, type: "application/octet-stream", url: "" });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

async function listExpenseDrafts(rootDir) {
  return (await findDraftRecords(rootDir, false)).map((draft) => ({
    draftId: draft.draftId,
    status: draft.status,
    requestTitle: draft.payload?.requestTitle || "ยังไม่ได้ตั้งชื่อ",
    requesterName: draft.payload?.requesterName || "",
    accountingMonth: draft.payload?.accountingMonth || "",
    updatedAt: draft.updatedAt,
    rawFileCount: flattenEvidenceFiles(draft.evidenceFiles).length,
  }));
}

function getAccountingMonthFromRequestNo(requestNo = "") {
  const match = String(requestNo).match(/^REQ-(\d{4})-(\d{2})-/);
  return match ? `${match[1]}-${match[2]}` : "";
}

function getAccountingMonthFromReceiptNo(receiptNo = "") {
  const match = String(receiptNo).match(/^SR-(\d{4})-(\d{2})-/);
  return match ? `${match[1]}-${match[2]}` : "";
}

function getRequestTitleFromFolderPath(folderPath = "", requestNo = "") {
  const folderName = path.basename(folderPath);
  const prefix = `${requestNo}_`;
  return folderName.startsWith(prefix) ? folderName.slice(prefix.length).replace(/-/g, " ") : folderName;
}

async function listPdfFiles(rootDir, folderPath) {
  const pdfDir = path.join(rootDir, folderPath, "pdf");
  const requestNo = path.basename(folderPath).split("_")[0];
  let files = [];
  try {
    files = await readdir(pdfDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  return files
    .filter((file) => file.isFile() && file.name.toLowerCase().endsWith(".pdf"))
    .map((file) => ({
      name: file.name,
      path: `pdf/${file.name}`,
      absolutePath: path.join(pdfDir, file.name),
      url: buildRequestFileUrl(requestNo, "pdf", file.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function listRawFiles(rootDir, folderPath) {
  const rawDir = path.join(rootDir, folderPath, "raw");
  const requestNo = path.basename(folderPath).split("_")[0];
  let files = [];
  try {
    files = await readdir(rawDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const rawFiles = [];
  for (const file of files.filter((entry) => entry.isFile())) {
    const absolutePath = path.join(rawDir, file.name);
    const info = await stat(absolutePath);
    rawFiles.push({
      name: file.name,
      path: `raw/${file.name}`,
      absolutePath,
      url: buildRequestFileUrl(requestNo, "raw", file.name),
      storedName: file.name,
      originalName: file.name,
      size: info.size,
      type: "application/octet-stream",
    });
  }

  return rawFiles
    .sort((a, b) => a.name.localeCompare(b.name));
}

function buildRequestFileUrl(requestNo, section, fileName) {
  return `/api/expense-requests/${encodeURIComponent(requestNo)}/files/${encodeURIComponent(section)}/${encodeURIComponent(fileName)}`;
}

function buildSubstituteReceiptFileUrl(receiptNo, section, fileName) {
  return `/api/substitute-receipts/${encodeURIComponent(receiptNo)}/files/${encodeURIComponent(section)}/${encodeURIComponent(fileName)}`;
}

async function listSubstituteReceiptPdfFiles(rootDir, folderPath, receiptNo) {
  const files = await listPdfFiles(rootDir, folderPath);
  return files.map((file) => ({
    ...file,
    url: buildSubstituteReceiptFileUrl(receiptNo, "pdf", file.name),
  }));
}

async function listSubstituteReceiptRawFiles(rootDir, folderPath, receiptNo) {
  const files = await listRawFiles(rootDir, folderPath);
  return files.map((file) => ({
    ...file,
    url: buildSubstituteReceiptFileUrl(receiptNo, "raw", file.name),
  }));
}

// Lightweight workflow documents (purchase_order, payment_voucher,
// cash_spend_declaration, payee_acknowledgement, goods_receipt) are served by
// their own route — GET /workflow-documents/<documentKind>/<documentNo>/<section>/<fileName>,
// handled by getWorkflowDocumentFile in local-server.mjs — which is neither
// the expense-request nor the substitute-receipt file route. Note this one
// has no "/api" prefix, unlike the other two. listPdfFiles/listRawFiles only
// know how to build the expense-request URL, so every caller on the
// workflow-document path must re-point the url through this builder instead,
// the same way substitute receipts already do with their own wrapper.
function buildWorkflowDocumentFileUrl(documentKind, documentNo, section, fileName) {
  return `/workflow-documents/${encodeURIComponent(documentKind)}/${encodeURIComponent(documentNo)}/${encodeURIComponent(section)}/${encodeURIComponent(fileName)}`;
}

async function listWorkflowDocumentPdfFiles(rootDir, folderPath, documentKind, documentNo) {
  const files = await listPdfFiles(rootDir, folderPath);
  return files.map((file) => ({
    ...file,
    url: buildWorkflowDocumentFileUrl(documentKind, documentNo, "pdf", file.name),
  }));
}

async function listWorkflowDocumentRawFiles(rootDir, folderPath, documentKind, documentNo) {
  const files = await listRawFiles(rootDir, folderPath);
  return files.map((file) => ({
    ...file,
    url: buildWorkflowDocumentFileUrl(documentKind, documentNo, "raw", file.name),
  }));
}

// The workflow-transaction packet PDF is served through its own route, GET
// /api/workflow-transactions/:transactionNo/files/:section/:fileName (handled
// by getWorkflowTransactionFile) — not the expense-request, substitute-receipt,
// or lightweight-workflow-document routes above, so it needs its own URL
// builder just like each of those already has.
function buildWorkflowTransactionFileUrl(transactionNo, section, fileName) {
  return `/api/workflow-transactions/${encodeURIComponent(transactionNo)}/files/${encodeURIComponent(section)}/${encodeURIComponent(fileName)}`;
}

async function listWorkflowTransactionPdfFiles(rootDir, folderPath, transactionNo) {
  const files = await listPdfFiles(rootDir, folderPath);
  return files.map((file) => ({
    ...file,
    url: buildWorkflowTransactionFileUrl(transactionNo, "pdf", file.name),
  }));
}

async function readDriveSyncMetadata(rootDir, folderPath) {
  try {
    return JSON.parse(await readFile(path.join(rootDir, folderPath, "data", "drive-sync.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

async function writeDriveSyncMetadata(rootDir, folderPath, metadata) {
  const dataDir = path.join(rootDir, folderPath, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, "drive-sync.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
}

const GOOGLE_DRIVE_LAYOUT_VERSION = 2;

function documentTypeDriveFolderName(documentKind) {
  return sanitizeDriveName(getDocumentTypeDefinition(documentKind)?.label || documentKind);
}

function documentDrivePath(documentKind, accountingMonth) {
  const { year, month } = getMonthParts(accountingMonth);
  return `${year}/${month}/${documentTypeDriveFolderName(documentKind)}`;
}

function workflowDrivePath(transaction) {
  const { year, month } = getMonthParts(transaction.accountingMonth);
  const folderName = sanitizeDriveName(`${transaction.transactionNo} - ${transaction.title || "ธุรกรรม"}`);
  return `${year}/${month}/${folderName}`;
}

function driveFileName(documentNo, fileName) {
  return `${sanitizeDriveName(documentNo, "เอกสาร")}__${sanitizeDriveName(fileName, "ไฟล์")}`;
}

async function buildDriveManifestForFolder(rootDir, folderPath, documentNo) {
  assertPathWithinDirectory(rootDir, path.join(rootDir, folderPath), "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง");
  const [pdfFiles, rawFiles] = await Promise.all([
    listPdfFiles(rootDir, folderPath),
    listRawFiles(rootDir, folderPath),
  ]);
  const files = [
    ...pdfFiles.map((file) => ({
      absolutePath: file.absolutePath,
      relativePath: driveFileName(documentNo, file.name),
    })),
    ...rawFiles.map((file) => ({
      absolutePath: file.absolutePath,
      relativePath: `raw/${driveFileName(documentNo, file.name)}`,
    })),
  ];
  if (!files.length) throw new Error(`ไม่พบไฟล์ PDF หรือหลักฐานของเอกสาร ${documentNo}`);
  return files;
}

async function uploadStandaloneDocumentToDrive({ rootDir, documentKind, documentNo, accountingMonth, folderPath, driveUploader, now }) {
  const files = await buildDriveManifestForFolder(rootDir, folderPath, documentNo);
  return driveUploader({
    rootDir,
    drivePath: documentDrivePath(documentKind, accountingMonth),
    files,
    layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION,
    now,
  });
}

function normalizeExpenseRequestStatus(status) {
  const raw = String(status || "pending_approval").trim();
  const normalized = raw === "submitted" ? "pending_approval" : raw;
  if (!["draft", "pending_approval", "approved", "completed", "cancelled"].includes(normalized)) {
    throw new Error(`Invalid expense request status: ${normalized}`);
  }
  return normalized;
}

function getExpenseRequestNextAction(status) {
  if (status === "pending_approval" || status === "submitted") return "อนุมัติ";
  if (status === "draft") return "แก้ไขแบบร่าง";
  if (status === "approved") return "บันทึกรายจ่ายแล้ว";
  if (status === "completed") return "เสร็จสิ้น";
  if (status === "cancelled") return "ยกเลิกแล้ว";
  return "ดูเอกสาร";
}

function getFirstExpenseCategory(lines = []) {
  const categories = [...new Set((Array.isArray(lines) ? lines : [])
    .map((line) => String(line.category || "").trim())
    .filter(Boolean))];
  if (categories.length <= 1) return categories[0] || "";
  return `${categories[0]} +${categories.length - 1}`;
}

// One sheet row per expense line. A monthly set has a line for every bill. Another request
// may have lines without amounts of their own; it is then recorded as a whole.
function billsOfExpenseRequest(payload) {
  const cents = (value) => Math.round(Number(value || 0) * 100);
  const bills = (payload.expenseLines || []).map((line, index) => ({
    billKey: line.billId || String(index + 1), date: line.date || payload.expenseDate || "", category: line.category || "",
    title: line.description || payload.requestTitle || "", purpose: line.purpose || payload.businessPurpose || "",
    payeeName: line.vendor || payload.expenseVendorName || payload.paymentTargetName || "", billNo: line.billNo || "",
    amountBeforeVat: line.amountBeforeVat, vatAmount: line.vatAmount, withholdingTax: line.withholdingTax,
    netPayment: (cents(line.amountBeforeVat) + cents(line.vatAmount) - cents(line.withholdingTax)) / 100,
    attachmentNos: (line.attachmentNos || []).join(", "), note: line.note || "",
  }));
  const whole = bills.reduce((sum, bill) => sum + cents(bill.netPayment), 0) === cents(payload.totals?.netPayment);
  return whole || payload.expenseSet ? bills : [];
}

function buildExpenseRequestSheetEntry(payload = {}, driveMetadata = {}, approvedAt = "") {
  return {
    sourceKey: `expense_request:${payload.requestNo}`,
    approvedAt,
    accountingMonth: payload.accountingMonth || getAccountingMonthFromRequestNo(payload.requestNo),
    documentType: "ใบเบิกจ่าย",
    documentNo: payload.requestNo,
    payeeName: payload.paymentTargetName || payload.requesterName || "",
    title: payload.requestTitle || payload.businessPurpose || "",
    category: getFirstExpenseCategory(payload.expenseLines),
    amountBeforeVat: payload.totals?.amountBeforeVat || "0.00",
    vatAmount: payload.totals?.vatAmount || "0.00",
    grossAmount: payload.totals?.grossAmount || "0.00",
    withholdingTax: payload.totals?.withholdingTax || "0.00",
    netPayment: payload.totals?.netPayment || "0.00",
    documentUrl: driveMetadata?.driveFolderUrl || "",
    documentDate: payload.expenseDate || "",
    refId: payload.expenseSet?.refId || payload.setRef?.refId || "",
    transactionNo: payload.transactionNo || "",
    bills: billsOfExpenseRequest(payload),
  };
}

function buildSubstituteReceiptSheetEntry(payload = {}, driveMetadata = {}, approvedAt = "") {
  return {
    sourceKey: `substitute_receipt:${payload.receiptNo}`,
    approvedAt,
    accountingMonth: payload.accountingMonth || getAccountingMonthFromReceiptNo(payload.receiptNo),
    documentType: "ใบรับรองแทนใบเสร็จรับเงิน",
    documentNo: payload.receiptNo,
    payeeName: payload.payeeName || "",
    title: payload.receiptTitle || payload.businessPurpose || "",
    category: payload.receiptTypeLabel || payload.receiptType || "",
    amountBeforeVat: payload.totals?.totalAmount || "0.00",
    vatAmount: "0.00",
    grossAmount: payload.totals?.totalAmount || "0.00",
    withholdingTax: "0.00",
    netPayment: payload.totals?.totalAmount || "0.00",
    documentUrl: driveMetadata?.driveFolderUrl || "",
    documentDate: payload.receiptDate || "",
    transactionNo: payload.transactionNo || "",
  };
}

function assertWorkflowSheetTransaction(transaction) {
  const transactionNo = typeof transaction?.transactionNo === "string" ? transaction.transactionNo.trim() : "";
  const accountingMonth = typeof transaction?.accountingMonth === "string" ? transaction.accountingMonth.trim() : "";
  if (!transactionNo || !/^(?:\d{4})-(?:0[1-9]|1[0-2])$/.test(accountingMonth)) {
    throw new Error("ข้อมูล workflow transaction ไม่ครบถ้วนหรือเดือนไม่ถูกต้อง");
  }
}

function resolveWorkflowSheetExpenseSource(transaction, childDocuments) {
  assertWorkflowSheetTransaction(transaction);
  const matchingChildren = (Array.isArray(childDocuments) ? childDocuments : [])
    .filter((child) => child?.transactionNo === transaction.transactionNo);
  const expenseRequests = matchingChildren.filter((child) => child.documentKind === "expense_request");
  if (expenseRequests.length === 1) return expenseRequests[0];
  if (expenseRequests.length > 1) {
    throw new Error(`พบเอกสาร expense_request มากกว่าหนึ่งรายการสำหรับ workflow ${transaction.transactionNo}`);
  }

  const substituteReceipts = matchingChildren.filter((child) => child.documentKind === "substitute_receipt");
  if (substituteReceipts.length === 1) return substituteReceipts[0];
  if (substituteReceipts.length > 1) {
    throw new Error(`พบเอกสาร substitute_receipt มากกว่าหนึ่งรายการสำหรับ workflow ${transaction.transactionNo}`);
  }
  throw new Error(`ไม่พบเอกสารค่าใช้จ่าย REQ หรือ SR สำหรับ workflow ${transaction.transactionNo}`);
}

function isNonNegativeDecimalString(value) {
  return typeof value === "string"
    && /^(?:\d+)(?:\.\d+)?$/.test(value)
    && Number.isFinite(Number(value));
}

function assertWorkflowSheetSource(transaction, sourceDocument) {
  if (!sourceDocument || sourceDocument.transactionNo !== transaction.transactionNo) {
    throw new Error("เอกสารต้นทางไม่ตรงกับ workflow transaction");
  }
  if (!["expense_request", "substitute_receipt"].includes(sourceDocument.documentKind)) {
    throw new Error("เอกสารต้นทางไม่ใช่ REQ หรือ SR");
  }
  const nativeId = sourceDocument.documentKind === "expense_request" ? sourceDocument.requestNo : sourceDocument.receiptNo;
  if (typeof nativeId !== "string" || !nativeId.trim()) {
    throw new Error("เอกสารต้นทางไม่มีเลขที่เอกสาร");
  }
  if (sourceDocument.accountingMonth && sourceDocument.accountingMonth !== transaction.accountingMonth) {
    throw new Error("เดือนบัญชีของเอกสารต้นทางไม่ตรงกับ workflow transaction");
  }

  const monetaryValues = sourceDocument.documentKind === "expense_request"
    ? [
      sourceDocument.totals?.amountBeforeVat,
      sourceDocument.totals?.vatAmount,
      sourceDocument.totals?.grossAmount,
      sourceDocument.totals?.withholdingTax,
      sourceDocument.totals?.netPayment,
    ]
    : [sourceDocument.totals?.totalAmount];
  if (!monetaryValues.every(isNonNegativeDecimalString)) {
    throw new Error("ยอดเงินของเอกสารต้นทางไม่ถูกต้อง");
  }
}

function buildWorkflowTransactionSheetEntry(transaction, sourceDocument) {
  assertWorkflowSheetTransaction(transaction);
  assertWorkflowSheetSource(transaction, sourceDocument);
  const sourceEntry = sourceDocument.documentKind === "expense_request"
    ? buildExpenseRequestSheetEntry(sourceDocument, {}, sourceDocument.approvedAt || "")
    : buildSubstituteReceiptSheetEntry(sourceDocument, {}, sourceDocument.approvedAt || "");
  const entry = {
    ...sourceEntry,
    sourceKey: `workflow_transaction:${transaction.transactionNo}`,
    accountingMonth: transaction.accountingMonth,
    documentNo: transaction.transactionNo,
    documentUrl: transaction.driveSync?.driveFolderUrl || "",
    transactionNo: transaction.transactionNo,
    sourceDocumentNo: sourceEntry.documentNo,
  };
  const emittedAmounts = [
    entry.amountBeforeVat,
    entry.vatAmount,
    entry.grossAmount,
    entry.withholdingTax,
    entry.netPayment,
  ];
  if (!emittedAmounts.every(isNonNegativeDecimalString)) {
    throw new Error("ยอดเงินของเอกสารต้นทางไม่ถูกต้อง");
  }
  return entry;
}

async function recordExpenseSheetMetadata({
  rootDir,
  folderPath,
  payload,
  entry,
  expenseRecorder = recordMonthlyExpense,
  now = () => new Date().toISOString(),
}) {
  try {
    payload.sheetSync = await expenseRecorder({ rootDir, entry, now });
  } catch (error) {
    const failedAt = now();
    payload.sheetSync = {
      syncStatus: "sync_failed",
      error: error.message || "Google Sheets sync failed",
      syncedAt: "",
      updatedAt: failedAt,
    };
  }

  return payload.sheetSync;
}

// Generic disk fallback used only when the documents index has no row for an
// identifier a caller asked for by number (see getSubmittedExpenseRequest,
// getSubmittedSubstituteReceipt, getWorkflowDocument, getWorkflowTransaction
// below) -- an index miss can mean the row genuinely does not exist, or that
// the index has fallen behind disk somehow (write-through failed, the
// process was killed between the file write and the index write, ...).
// Disk is always the source of truth, so on a miss these fall back to
// exactly this: a full walk for every file the app recognizes as this kind
// of document, the same walk every read path used to do unconditionally.
// This keeps a stale/incomplete index from ever hiding a real document --
// the cost of a full walk is only ever paid on that rare miss, not on every
// read.
async function walkDocumentsForFolderPaths(rootDir, canonicalFileName) {
  const documentsRoot = path.join(rootDir, "documents");
  const folderPaths = [];

  async function walk(dir) {
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return;
    }

    for (const entry of entries) {
      const absolutePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
        continue;
      }
      if (entry.name !== canonicalFileName) continue;
      folderPaths.push(path.relative(rootDir, path.dirname(path.dirname(absolutePath))));
    }
  }

  await walk(documentsRoot);
  return folderPaths;
}

// Logged whenever the index points at a folder that no longer holds the file
// it should (deleted out from under the app, moved, or never written through
// -- see the module comment in document-index.logic.js on why disk always
// wins). Never thrown: every caller degrades by skipping the affected record
// (a listing) or falling back to a full disk search (a lookup by number),
// same "degrade, don't crash" contract as the rest of this file's read
// paths.
function logIndexDriftWarning(documentNo, folderPath) {
  console.error(
    `[ดัชนีเอกสาร] พบ ${documentNo} ในดัชนีแต่ไม่พบไฟล์บนดิสก์ที่ ${folderPath} — ดิสก์คือแหล่งความจริง ข้ามรายการนี้/ค้นหาบนดิสก์แทน กรุณารัน scripts/rebuild-document-index.sh เพื่อซ่อมดัชนี`,
  );
}

async function buildSubmittedExpenseRequestRecord(rootDir, folderPath) {
  const absolutePath = path.join(rootDir, folderPath, "data", "submission.json");
  const payload = JSON.parse(await readFile(absolutePath, "utf8"));
  const resolvedFolderPath = payload.folderPath || folderPath;
  const syncMetadata = await readDriveSyncMetadata(rootDir, resolvedFolderPath);
  const status = normalizeExpenseRequestStatus(payload.status || "pending_approval");

  return {
    id: payload.requestNo,
    status,
    statusLabel: EXPENSE_NUMBERED_STATUS_LABELS[status] || payload.statusLabel || status,
    requestNo: payload.requestNo,
    refId: payload.expenseSet?.refId || "",
    requestTitle: getRequestTitleFromFolderPath(resolvedFolderPath, payload.requestNo),
    requesterName: payload.requesterName || "",
    accountingMonth: getAccountingMonthFromRequestNo(payload.requestNo),
    updatedAt: payload.updatedAt || payload.createdAt || "",
    netPayment: payload.totals?.netPayment || "0.00",
    rawFileCount: Array.isArray(payload.rawFiles) ? payload.rawFiles.length : 0,
    rawFiles: await listRawFiles(rootDir, resolvedFolderPath),
    folderPath: resolvedFolderPath,
    pdfFiles: await listPdfFiles(rootDir, resolvedFolderPath),
    syncStatus: syncMetadata?.syncStatus || "not_synced",
    driveFolderUrl: syncMetadata?.driveFolderUrl || "",
    driveFolderId: syncMetadata?.driveFolderId || "",
    drivePath: syncMetadata?.drivePath || "",
    uploadedFileCount: syncMetadata?.uploadedFileCount || 0,
    syncedAt: syncMetadata?.syncedAt || "",
    syncError: syncMetadata?.error || "",
    sheetSyncStatus: payload.sheetSync?.syncStatus || "not_synced",
    sheetSpreadsheetUrl: payload.sheetSync?.spreadsheetUrl || "",
    sheetSpreadsheetId: payload.sheetSync?.spreadsheetId || "",
    sheetName: payload.sheetSync?.sheetName || "",
    sheetRowNumber: payload.sheetSync?.rowNumber || 0,
    sheetSyncedAt: payload.sheetSync?.syncedAt || "",
    sheetSyncError: payload.sheetSync?.error || "",
    nextAction: getExpenseRequestNextAction(status),
    legacyReadOnly: false,
    transactionNo: payload.transactionNo || "",
    workflowTemplateId: payload.workflowTemplateId || "",
    workflowStepId: payload.workflowStepId || "",
    completedAt: payload.completedAt || "",
    completedBy: payload.completedBy || "",
    vendorId: payload.vendorId || "",
    vendorSnapshot: payload.vendorSnapshot || {},
  };
}

// Reads the documents index instead of walking documents/ recursively: one
// SQL query for every row indexed as document_kind='expense_request'
// (populated write-through by indexExpenseRequest, and backfilled by
// rebuildDocumentIndex -- see local-server.mjs's startup call), then one
// targeted file read per matching folder rather than a JSON.parse-per-file
// scan of the entire tree (including every other document kind, month, and
// the drafts/ tree, none of which can ever be a submission.json anyway). A
// row whose folder has gone missing on disk is dropped with a warning
// (logIndexDriftWarning) rather than failing the whole listing -- the same
// "degrade, don't crash" contract the rest of this file already uses for a
// single bad record.
async function findSubmittedExpenseRequests(rootDir) {
  const rows = withDocumentIndexDatabase(rootDir, (db) => queryDocumentIndexRows(db, { documentKind: "expense_request" }));
  const records = [];

  for (const row of rows) {
    try {
      records.push(await buildSubmittedExpenseRequestRecord(rootDir, row.folderPath));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(row.documentNo, row.folderPath);
    }
  }

  return records;
}

function evidenceKeyFromStoredName(storedName = "") {
  const ref = String(storedName).match(/^A(\d+)_/)?.[1];
  const key = Object.keys(buildExpensePayload({
    accountingMonth: "2000-01",
    sequence: "1",
    expenseLines: [],
  }).evidence)[Number(ref) - 1];
  return key || "otherEvidence";
}

function buildSubmittedEvidenceFiles(payload = {}, rawFiles = []) {
  const evidenceFiles = {};
  const rawFileByName = new Map(rawFiles.map((file) => [file.name, file]));

  for (const [evidenceKey, evidence] of Object.entries(payload.evidence ?? {})) {
    const files = Array.isArray(evidence.files) ? evidence.files : [];
    for (const storedName of files) {
      const rawFile = rawFileByName.get(storedName) ?? {};
      if (!evidenceFiles[evidenceKey]) evidenceFiles[evidenceKey] = [];
      evidenceFiles[evidenceKey].push({
        evidenceKey,
        originalName: rawFile.originalName || storedName,
        storedName,
        size: rawFile.size || 0,
        type: rawFile.type || "application/octet-stream",
      });
    }
  }

  for (const rawFile of rawFiles) {
    if ([].concat(...Object.values(evidenceFiles)).some((file) => file.storedName === rawFile.name)) continue;
    const evidenceKey = evidenceKeyFromStoredName(rawFile.name);
    if (!evidenceFiles[evidenceKey]) evidenceFiles[evidenceKey] = [];
    evidenceFiles[evidenceKey].push({
      evidenceKey,
      originalName: rawFile.originalName || rawFile.name,
      storedName: rawFile.name,
      size: rawFile.size || 0,
      type: rawFile.type || "application/octet-stream",
    });
  }

  return evidenceFiles;
}

// The point-lookup counterpart of findSubmittedExpenseRequests: looks up the
// one row keyed by (expense_request, requestNo) instead of listing every
// expense request just to find one of them -- the O(one recursive tree walk)
// this used to cost on every single call (a request's own page, every file
// download under it, cross-document prefill, ...) drops to one indexed SQL
// lookup plus one targeted file read. Falls back to a full disk search
// (never silently reports "not found" just because the index has not caught
// up) if the index has no row, or if the row it has points at a folder that
// no longer holds a submission.json.
async function getSubmittedExpenseRequestRecord(rootDir, requestNo) {
  const row = withDocumentIndexDatabase(rootDir, (db) => getDocumentIndexRowByNumber(db, "expense_request", requestNo));
  if (row) {
    try {
      return await buildSubmittedExpenseRequestRecord(rootDir, row.folderPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(requestNo, row.folderPath);
    }
  }

  for (const folderPath of await walkDocumentsForFolderPaths(rootDir, "submission.json")) {
    try {
      const candidate = await buildSubmittedExpenseRequestRecord(rootDir, folderPath);
      if (candidate.requestNo === requestNo) return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  return null;
}

async function getSubmittedExpenseRequest(rootDir, requestNo) {
  if (!requestNo) throw new Error("Missing expense request number");
  if (!EXPENSE_NUMBER_PATTERN.test(String(requestNo))) throw createStateError("INVALID_DOCUMENT_NUMBER", "เลขที่ใบเบิกจ่ายไม่ถูกต้อง", 400);

  const request = await getSubmittedExpenseRequestRecord(rootDir, requestNo);
  if (!request) throw new Error("Expense request not found");

  const payload = JSON.parse(await readFile(path.join(rootDir, request.folderPath, "data", "submission.json"), "utf8"));
  const rawFiles = await listRawFiles(rootDir, request.folderPath);
  const evidenceFiles = payload.evidenceFiles || buildSubmittedEvidenceFiles(payload, rawFiles);

  return {
    ...request,
    payload: {
      ...payload,
      requestNo: payload.requestNo || request.requestNo,
      folderPath: payload.folderPath || request.folderPath,
      accountingMonth: getAccountingMonthFromRequestNo(payload.requestNo || request.requestNo),
      requestType: payload.requestType || "reimbursement",
      requestTitle: payload.requestTitle || request.requestTitle,
    },
    evidenceFiles,
    rawFiles,
    legacyReadOnly: false,
    editUrl: `/expense-request?requestNo=${encodeURIComponent(request.requestNo)}`,
  };
}

async function listExpenseRequests(rootDir) {
  const draftRecords = (await listExpenseDrafts(rootDir)).map((draft) => ({
    id: draft.draftId,
    status: "draft",
    draftId: draft.draftId,
    requestNo: "",
    requestTitle: draft.requestTitle,
    requesterName: draft.requesterName,
    accountingMonth: draft.accountingMonth,
    updatedAt: draft.updatedAt,
    netPayment: "",
    rawFileCount: draft.rawFileCount,
    rawFiles: [],
    folderPath: "",
    pdfFiles: [],
    editUrl: `/expense-request?draftId=${encodeURIComponent(draft.draftId)}`,
    legacyReadOnly: true,
    nextAction: "ดูแบบร่างเก่า",
  }));
  const submittedRecords = await findSubmittedExpenseRequests(rootDir);

  return [
    ...draftRecords,
    ...submittedRecords.map((request) => ({
      ...request,
      editUrl: `/expense-request?requestNo=${encodeURIComponent(request.requestNo)}`,
    })),
  ].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

async function writeDraftRecord(rootDir, record) {
  const absoluteFolderPath = path.join(rootDir, record.folderPath);
  await mkdir(path.join(absoluteFolderPath, "data"), { recursive: true });
  await writeFile(
    path.join(absoluteFolderPath, "data", "draft.json"),
    `${JSON.stringify(record, null, 2)}\n`,
    "utf8",
  );
}

async function findSubstituteReceiptDraftRecords(rootDir, includeSubmitted = false) {
  const draftsRoot = path.join(rootDir, "drafts");
  const records = [];

  async function walk(dir) {
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return;
    }

    for (const entry of entries) {
      const absolutePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
        continue;
      }

      if (entry.name !== "draft.json") continue;
      const record = JSON.parse(await readFile(absolutePath, "utf8"));
      if (!LEGACY_SR_DRAFT_ID_PATTERN.test(String(record.draftId || ""))) continue;
      if (!includeSubmitted && record.status === "submitted") continue;
      records.push({
        ...record,
        absoluteFolderPath: path.join(rootDir, record.folderPath),
      });
    }
  }

  await walk(draftsRoot);
  return records.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

async function getSubstituteReceiptDraft(rootDir, draftId, options = {}) {
  if (!LEGACY_SR_DRAFT_ID_PATTERN.test(String(draftId || ""))) throw new Error("Substitute receipt draft not found");
  const includeSubmitted = options.includeSubmitted === undefined ? true : options.includeSubmitted;
  const records = await findSubstituteReceiptDraftRecords(rootDir, includeSubmitted);
  const draft = records.find((record) => record.draftId === draftId);
  if (!draft) throw new Error("Substitute receipt draft not found");
  const rawFiles = await listLegacyDraftRawFiles(rootDir, draft, "substitute_receipt");
  for (const file of rawFiles) file.url = `/api/substitute-receipt-drafts/${encodeURIComponent(draftId)}/files/raw/${encodeURIComponent(file.name)}`;
  return {
    ...draft,
    legacyReadOnly: true,
    status: "draft",
    evidenceFiles: draft.evidenceFiles || {},
    rawFiles,
  };
}

const SUBSTITUTE_RECEIPT_TEMPLATE_TYPE_LABELS = {
  stock_purchase: "ซื้อสต๊อกสินค้า",
  general_expense: "รายจ่ายทั่วไป",
};

// Locking the <select> in forms/substitute-receipt.html when opened from a
// workflow step (see workflowContext.receiptType in
// substitute-receipt.logic.browser.js) is a UI affordance only, not
// enforcement -- a crafted request can still POST any receiptType. This is
// the actual guard: given a transactionNo + workflowStepId, look up the
// *snapshotted* template on that transaction (never the live one in
// data/workflow-templates.json, which may have been edited since the
// transaction started -- see getWorkflowTransaction below) and refuse a
// receiptType that disagrees with what that step declared.
//
// A step that declares no receiptType at all -- every workflow-templates.json
// persisted before this feature shipped, or a template step whose kind is
// not substitute_receipt -- has nothing to enforce, so this is a no-op for
// those (a running install must not break because of this change).
async function assertSubstituteReceiptTypeMatchesWorkflowStep(rootDir, payload = {}) {
  const transactionNo = payload.transactionNo;
  const workflowStepId = payload.workflowStepId;
  const workflowTemplateId = payload.workflowTemplateId;
  const hasRelation = transactionNo || workflowTemplateId || workflowStepId;
  if (!hasRelation) return payload.receiptType || "stock_purchase";
  if (!transactionNo || !workflowTemplateId || !workflowStepId || !/^TXN-\d{4}-(0[1-9]|1[0-2])-\d{4}$/.test(transactionNo)) {
    throw new Error("ข้อมูล Workflow ของใบรับรองแทนใบเสร็จไม่ครบถ้วน");
  }

  const transaction = await getWorkflowTransaction(rootDir, transactionNo);
  if (!transaction || transaction.workflowTemplateId !== workflowTemplateId) {
    throw new Error("ไม่พบ Workflow ที่ผูกกับใบรับรองแทนใบเสร็จ");
  }

  const templateStep = (transaction.templateSnapshot?.documentSteps || [])
    .find((step) => step.stepId === workflowStepId);
  if (!templateStep || templateStep.documentKind !== "substitute_receipt") {
    throw new Error("ขั้นตอน Workflow ของใบรับรองแทนใบเสร็จไม่ถูกต้อง");
  }
  if (!templateStep.receiptType) return payload.receiptType || "stock_purchase";

  const expectedReceiptType = templateStep.receiptType;
  const actualReceiptType = payload.receiptType || expectedReceiptType || "stock_purchase";
  if (actualReceiptType !== expectedReceiptType) {
    const expectedLabel = SUBSTITUTE_RECEIPT_TEMPLATE_TYPE_LABELS[expectedReceiptType] || expectedReceiptType;
    throw new Error(`ขั้นตอนนี้ใน Workflow กำหนดประเภทใบรับรองแทนใบเสร็จไว้เป็น "${expectedLabel}" เท่านั้น ไม่สามารถบันทึกเป็นประเภทอื่นได้`);
  }
  return expectedReceiptType;
}

// What a later document repeats from the request of its workflow: in a monthly set the
// request and its bills, and on a voucher that repays the requester the account to pay.
async function readRequestRef(rootDir, payload) {
  if (!payload.transactionNo || payload.documentKind === "expense_request") return {};
  const request = (await findWorkflowChildDocuments(rootDir, payload.transactionNo)).find((child) => child.documentKind === "expense_request");
  if (!request) return {};
  const { requesterAccount, expenseSet } = request;
  return {
    ...(requesterAccount && payload.documentKind === "payment_voucher" && payload.payeeName === request.requesterName && {
      payeeAccount: { bankName: requesterAccount.bankName, accountName: requesterAccount.accountName, last4: requesterAccount.last4 },
    }),
    ...(expenseSet && { setRef: {
      refId: expenseSet.refId || "", requestNo: request.requestNo, requesterName: request.requesterName,
      businessPurpose: request.businessPurpose, amount: request.totals?.netPayment || "",
      bills: (request.expenseLines || []).map(({ billId, date, vendor, purpose, billNo, paidAmount, note, attachmentNos }) => ({ billId, date, vendor, purpose, billNo, paidAmount, note, attachmentNos })),
      ...evidenceRef(request, payload.documentKind),
    } }),
  };
}

// Names typed for this document only. A draft may hold half of one.
function setSignerNames(payload, options) {
  const names = cleanSignerNames(payload.signerNames, options);
  if (Object.keys(names).length) payload.signerNames = names;
  else delete payload.signerNames;
}

// What the cloud copy of a web submission must get from the server.
const savedServerFields = (payload) => ({ ...pickServerFields(payload), statusHistory: payload.statusHistory || [] });

// A draft has no printed names yet.
function clearSubmission(payload, onServerFields) {
  for (const field of SERVER_FIELDS) delete payload[field];
  setSignerNames(payload, { strict: false });
  onServerFields?.(savedServerFields(payload));
}

// Writes the date and the printed names of one submission. An edit of a document that
// still waits (`before`) is a new submission: it gets the date of today, keeps the earlier
// one in its history, and has to be reviewed again. Saving it unchanged is not.
async function stampSubmission({ rootDir, payload, before, documentKind, now, signing }) {
  // Sent before the names and dates were printed: it keeps its layout until it is sent again.
  if (before && !before.signers) {
    for (const field of SERVER_FIELDS) if (before[field] === undefined) delete payload[field];
    delete payload.signerNames;
    return [];
  }
  setSignerNames(payload);
  delete payload.setRef;
  delete payload.payeeAccount;
  Object.assign(payload, await readRequestRef(rootDir, { ...payload, documentKind }));
  const { setRef } = payload;
  if (setRef) assertMatchesSet(payload, documentKind, setRef);
  const { signers = {}, requesterAccount, warnings = [] } = await signing?.({ documentKind, payload, inSet: Boolean(payload.expenseSet || setRef) }) || {};
  if (requesterAccount) payload.requesterAccount = requesterAccount;
  else delete payload.requesterAccount;
  // The server writes this date, so a form that sends another one is not an edit.
  const dateField = setRef && SET_DATE_FIELDS[documentKind];
  if (dateField) payload[dateField] = before?.[dateField] || "";
  const edited = before && contentHash(before) !== contentHash(payload);
  const sentAt = before && lastSubmittedAt(before);
  payload.submittedAt = edited || !sentAt ? now : sentAt;
  if (dateField) payload[dateField] = setDocumentDate(documentKind, payload);
  if (edited) payload.statusHistory = [...(payload.statusHistory || []), { fromStatus: "pending_approval", toStatus: "pending_approval", changedAt: now, note: "resubmitted", previousSubmittedAt: sentAt }];
  for (const [role, signer] of Object.entries(signers)) {
    const { reviewedAt, reviewedBy, ...printed } = before?.signers[role] || {};
    if (!edited && reviewedAt && canonicalHash(printed) === canonicalHash(signer)) signers[role] = before.signers[role];
  }
  payload.signers = signers;
  return warnings;
}

function preserveNumberedServerMetadata(nextPayload, storedPayload, fields) {
  for (const field of fields) {
    if (storedPayload && Object.prototype.hasOwnProperty.call(storedPayload, field)) nextPayload[field] = storedPayload[field];
    else delete nextPayload[field];
  }
  return nextPayload;
}

// Vendor identity is server-owned. A document may retain a snapshot for a
// vendor that was deactivated after the document was created, but a new or
// changed selection must resolve to an existing active master record. The
// snapshot is then rebuilt from the master plus the document's submitted
// editable fields; a client cannot attach an arbitrary ID or snapshot.
async function prepareDocumentVendorPayload(rootDir, payload = {}, existingPayload = {}, options = {}) {
  const hasSubmittedVendorId = Object.prototype.hasOwnProperty.call(payload, "vendorId");
  const requestedId = String(payload.vendorId ?? "").trim();
  const existingId = String(existingPayload.vendorId ?? "").trim();
  const existingSnapshot = existingPayload.vendorSnapshot && typeof existingPayload.vendorSnapshot === "object"
    ? existingPayload.vendorSnapshot
    : {};

  if (!requestedId) {
    // An explicit empty vendorId means the user switched an existing master
    // selection back to document-only entry. Start from a blank snapshot in
    // that case so fields from the old master (tax/address/bank/payment) do
    // not survive invisibly. Existing document-only vendors have no master
    // identity, so their snapshot remains editable and is preserved here.
    const snapshotSource = existingId && hasSubmittedVendorId ? {} : existingSnapshot;
    return {
      ...payload,
      vendorId: "",
      vendorSnapshot: buildVendorSnapshot({ ...payload, vendorSnapshot: snapshotSource }),
    };
  }

  const vendor = await (options.vendorResolver || ((vendorId) => getVendorById(rootDir, vendorId)))(requestedId);
  if (vendor?.status === "inactive" && requestedId === existingId && Object.keys(existingSnapshot).length) {
    return {
      ...payload,
      vendorId: requestedId,
      vendorSnapshot: buildVendorSnapshot({ ...payload, vendorSnapshot: existingSnapshot }),
    };
  }
  assertVendorSelection(vendor, { allowInactive: false });
  return {
    ...payload,
    vendorId: requestedId,
    vendorSnapshot: buildVendorSnapshot({ ...payload, vendorSnapshot: vendorSnapshotFromRecord(vendor) }),
  };
}

async function validateWorkflowRelation(rootDir, payload = {}, documentKind) {
  const fields = [payload.transactionNo, payload.workflowTemplateId, payload.workflowStepId];
  if (!fields.some(Boolean)) return { transactionNo: "", workflowTemplateId: "", workflowStepId: "" };
  if (fields.some((value) => !value) || !/^TXN-\d{4}-(0[1-9]|1[0-2])-\d{4}$/.test(String(payload.transactionNo))) {
    throw new Error("ข้อมูล Workflow ของเอกสารไม่ครบถ้วน");
  }
  const transaction = await getWorkflowTransaction(rootDir, payload.transactionNo);
  if (!transaction || transaction.workflowTemplateId !== payload.workflowTemplateId) {
    throw new Error("ไม่พบ Workflow ที่ผูกกับเอกสาร");
  }
  const step = (transaction.templateSnapshot?.documentSteps || []).find((candidate) => candidate.stepId === payload.workflowStepId);
  if (!step || step.documentKind !== documentKind) {
    throw new Error("ขั้นตอน Workflow ไม่ตรงกับชนิดเอกสาร");
  }
  await assertWorkflowMutationAllowed(rootDir, transaction.transactionNo);
  return {
    transactionNo: transaction.transactionNo,
    workflowTemplateId: transaction.workflowTemplateId,
    workflowStepId: step.stepId,
  };
}

async function writeSubstituteReceiptDraftRecord(rootDir, record) {
  const absoluteFolderPath = path.join(rootDir, record.folderPath);
  await mkdir(path.join(absoluteFolderPath, "data"), { recursive: true });
  await writeFile(
    path.join(absoluteFolderPath, "data", "draft.json"),
    `${JSON.stringify(record, null, 2)}\n`,
    "utf8",
  );
}

async function writeNumberedDraftFiles(rootDir, payload, fileName, rawFiles) {
  const absoluteFolderPath = assertPathWithinDirectory(rootDir, path.join(rootDir, payload.folderPath), "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง");
  const rawDir = path.join(absoluteFolderPath, "raw");
  const dataDir = path.join(absoluteFolderPath, "data");
  await mkdir(rawDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  for (const write of rawFiles) {
    await writeFile(assertPathWithinDirectory(rawDir, path.join(rawDir, write.fileRecord.storedName), "ชื่อไฟล์แนบไม่ถูกต้อง"), write.buffer);
  }
  await writeFile(path.join(dataDir, fileName), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await deleteRemovedEvidence(rawDir, payload.removedEvidence);
  if (fileName === "submission.json") indexExpenseRequest(rootDir, payload);
  else indexSubstituteReceipt(rootDir, payload);
  return { absoluteFolderPath };
}

function assertLegacyDraftWriteId(id, kind) {
  const pattern = kind === "substitute_receipt" ? LEGACY_SR_DRAFT_ID_PATTERN : LEGACY_DRAFT_ID_PATTERN;
  if (!id) return;
  if (pattern.test(String(id))) throw createStateError("LEGACY_DRAFT_READ_ONLY", "แบบร่างเก่านี้เปิดอ่านได้อย่างเดียว");
  throw createStateError("INVALID_DRAFT_ID", "รหัสแบบร่างไม่ถูกต้อง", 400);
}

async function saveSubstituteReceiptDraft({ rootDir, payload, uploads = [], removedEvidenceFiles = [], vendorResolver, numberAllocator, companySettingsResolver, onServerFields }) {
  assertLegacyDraftWriteId(payload.draftId, "substitute_receipt");
  getMonthParts(payload.accountingMonth);
  const requestedNo = String(payload.receiptNo || "");
  if (requestedNo && !SUBSTITUTE_RECEIPT_NUMBER_PATTERN.test(requestedNo)) throw new Error("เลขที่ใบรับรองแทนใบเสร็จไม่ถูกต้อง");
  const relationPromise = validateWorkflowRelation(rootDir, payload, "substitute_receipt");
  const perform = async () => {
    const relation = await relationPromise;
    const requestedReceiptType = await assertSubstituteReceiptTypeMatchesWorkflowStep(rootDir, { ...payload, ...relation });
    const existing = requestedNo ? await getSubmittedSubstituteReceipt(rootDir, requestedNo).catch((error) => {
      if (error.message === "Substitute receipt not found") return null;
      throw error;
    }) : null;
    if (requestedNo && !existing) throw createStateError("DOCUMENT_NOT_FOUND", "ไม่พบเอกสาร", 404);
    if (existing && existing.status !== "draft") throw createStateError("DOCUMENT_NOT_DRAFT", "เอกสารนี้ไม่อยู่ในสถานะแบบร่าง");
    const existingPayload = existing?.payload || {};
    const periodError = validateSubstituteReceiptPeriod({ ...existingPayload, ...payload });
    if (periodError) throw new Error(periodError);
    const allocation = existing ? { receiptNo: requestedNo, sequence: requestedNo.split("-").at(-1) } : await allocateSubstituteReceiptNumber(rootDir, payload.accountingMonth, numberAllocator, payload.idempotencyKey || payload.clientRequestId || "");
    const authoritativeRelation = existing ? { transactionNo: existingPayload.transactionNo || "", workflowTemplateId: existingPayload.workflowTemplateId || "", workflowStepId: existingPayload.workflowStepId || "" } : relation;
    const base = existing ? { ...existingPayload, ...payload, ...authoritativeRelation, receiptNo: allocation.receiptNo, folderPath: existing.folderPath } : { ...payload, ...relation, receiptNo: allocation.receiptNo, folderPath: "", createdAt: undefined, rawFiles: [] };
    if (existing && !Object.prototype.hasOwnProperty.call(payload, "receiptType")) base.receiptType = existingPayload.receiptType;
    const authoritativeReceiptType = await assertSubstituteReceiptTypeMatchesWorkflowStep(rootDir, base);
    base.receiptType = authoritativeReceiptType || base.receiptType || requestedReceiptType;
    const { evidenceFiles: existingEvidenceFiles, removedEvidence } = removeSavedEvidence({ stored: existingPayload, evidenceFiles: existing?.evidenceFiles || {}, names: removedEvidenceFiles, status: "draft" });
    const preparedUploads = prepareUploadRecords(uploads, evidenceWithRemoved(existingEvidenceFiles, removedEvidence), buildSubstituteReceiptRawFileName);
    const evidenceFiles = mergeEvidenceFiles(existingEvidenceFiles, preparedUploads.evidenceFiles);
    const company = typeof companySettingsResolver === "function" ? await companySettingsResolver() : await getCompanySettings(rootDir);
    const now = new Date().toISOString();
    const vendorPayload = await prepareDocumentVendorPayload(rootDir, base, existingPayload, { vendorResolver });
    const draftPayload = buildSubstituteReceiptPayload({ ...vendorPayload, company, sequence: allocation.sequence, status: "draft", evidenceFiles, statusHistory: existingPayload.statusHistory || [], createdAt: existingPayload.createdAt || now });
    draftPayload.status = "draft";
    draftPayload.statusLabel = SUBSTITUTE_RECEIPT_STATUS_LABELS.draft;
    draftPayload.statusHistory = Array.isArray(existingPayload.statusHistory) ? existingPayload.statusHistory : [];
    draftPayload.receiptNo = allocation.receiptNo;
    draftPayload.folderPath = existing?.folderPath || draftPayload.folderPath;
    draftPayload.receiptType = base.receiptType;
    draftPayload.ownerUserId = existing ? String(existingPayload.ownerUserId || "").trim() : String(draftPayload.ownerUserId || "").trim();
    draftPayload.createdAt = existingPayload.createdAt || draftPayload.createdAt;
    preserveNumberedServerMetadata(draftPayload, existingPayload, ["sheetSync", "driveSync", "syncMetadata", "stockReceipt", "revisions", "completedAt", "completedBy", "ownerUserId"]);
    draftPayload.ownerUserId = existing ? String(existingPayload.ownerUserId || "").trim() : String(base.ownerUserId || "").trim();
    if (existingPayload.accountingMonth) draftPayload.accountingMonth = existingPayload.accountingMonth;
    setRemovedEvidence(draftPayload, removedEvidence);
    clearSubmission(draftPayload, onServerFields);
    const result = await writeNumberedDraftFiles(rootDir, draftPayload, "substitute-receipt.json", preparedUploads.writes);
    return { receiptNo: draftPayload.receiptNo, status: "draft", statusLabel: draftPayload.statusLabel, folderPath: draftPayload.folderPath, absoluteFolderPath: result.absoluteFolderPath, updatedAt: draftPayload.updatedAt, evidenceFiles, removedEvidence, rawFiles: flattenEvidenceFiles(evidenceFiles) };
  };
  return requestedNo ? withSubstituteReceiptMutation(rootDir, requestedNo, perform) : perform();
}

// A request made from a bill set changes only together with its bills.
const SET_MANAGED_MESSAGE = "ใบเบิกนี้สร้างจากชุดหลายบิลผ่าน MCP ให้แก้บิลและส่งขออนุมัติผ่าน MCP";
function assertNotSetManaged(stored, fromSet) {
  if (stored?.expenseSet && !fromSet) throw createStateError("DOCUMENT_SET_MANAGED", SET_MANAGED_MESSAGE, 409);
}

// Makes the raw folder hold exactly these files. Files that are already right stay, so
// changing one bill does not read every original again.
async function replaceExpenseEvidence(rootDir, folderPath, sources) {
  const rawDir = assertPathWithinDirectory(rootDir, path.join(rootDir, folderPath, "raw"), "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง");
  await mkdir(rawDir, { recursive: true });
  const counts = {};
  const evidenceFiles = {};
  // One file at a time, and no photo waits on the disk for the others.
  await storedFiles.withPageCopies(async (copy) => { for (const source of sources) {
    const index = counts[source.evidenceKey] || 0;
    counts[source.evidenceKey] = index + 1;
    const storedName = buildRawFileName(source.evidenceKey, source.originalName, index);
    const target = assertPathWithinDirectory(rawDir, path.join(rawDir, storedName), "ชื่อไฟล์แนบไม่ถูกต้อง");
    const saved = await storedFiles.fileDigest(target).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    let size = saved?.size;
    if (saved?.sha256 !== source.sha256) {
      const bytes = await source.read().catch(() => null);
      if (!bytes || createHash("sha256").update(bytes).digest("hex") !== source.sha256) throw createStateError("EVIDENCE_FILE_MISSING", `อ่านไฟล์แนบ ${source.originalName} ไม่ได้ ให้ส่งไฟล์นี้ใหม่`, 409);
      size = bytes.length;
      await rm(target, { force: true });
      await writeFile(target, bytes);
      await storedFiles.settlePhoto(rootDir, target, copy);
    }
    (evidenceFiles[source.evidenceKey] ||= []).push({ evidenceKey: source.evidenceKey, originalName: source.originalName, storedName, size, type: source.type });
  } });
  await removeOtherRawFiles(rawDir, evidenceFiles);
  return evidenceFiles;
}

async function removeOtherRawFiles(rawDir, evidenceFiles) {
  const keep = new Set(flattenEvidenceFiles(evidenceFiles).map((file) => file.storedName));
  for (const name of await readdir(rawDir)) if (!keep.has(name)) await rm(path.join(rawDir, name), { force: true });
}

async function saveExpenseDraft({ rootDir, payload, uploads = [], removedEvidenceFiles = [], evidence, fromSet = false, vendorResolver, numberAllocator, companySettingsResolver, onServerFields }) {
  assertLegacyDraftWriteId(payload.draftId, "expense_request");
  getMonthParts(payload.accountingMonth);
  const requestedNo = String(payload.requestNo || "");
  if (requestedNo && !EXPENSE_NUMBER_PATTERN.test(requestedNo)) throw new Error("เลขที่ใบเบิกจ่ายไม่ถูกต้อง");
  const relationPromise = validateWorkflowRelation(rootDir, payload, "expense_request");
  const perform = async () => {
    const relation = await relationPromise;
    const existing = requestedNo ? await getSubmittedExpenseRequest(rootDir, requestedNo).catch((error) => {
      if (error.message === "Expense request not found") return null;
      throw error;
    }) : null;
    if (requestedNo && !existing) throw createStateError("DOCUMENT_NOT_FOUND", "ไม่พบเอกสาร", 404);
    if (existing && existing.status !== "draft") throw createStateError("DOCUMENT_NOT_DRAFT", "เอกสารนี้ไม่อยู่ในสถานะแบบร่าง");
    const allocation = existing ? { requestNo: requestedNo, sequence: requestedNo.split("-").at(-1) } : await allocateExpenseRequestNumber(rootDir, payload.accountingMonth, numberAllocator, payload.idempotencyKey || payload.clientRequestId || "");
    const existingPayload = existing?.payload || {};
    assertNotSetManaged(existingPayload, fromSet);
    const authoritativeRelation = existing ? { transactionNo: existingPayload.transactionNo || "", workflowTemplateId: existingPayload.workflowTemplateId || "", workflowStepId: existingPayload.workflowStepId || "" } : relation;
    const base = existing ? { ...existingPayload, ...payload, ...authoritativeRelation, requestNo: allocation.requestNo, folderPath: existing.folderPath } : { ...payload, ...relation, requestNo: allocation.requestNo, folderPath: "", createdAt: undefined, rawFiles: [] };
    const { evidenceFiles: existingEvidenceFiles, removedEvidence } = removeSavedEvidence({ stored: existingPayload, evidenceFiles: existing?.evidenceFiles || {}, names: removedEvidenceFiles, status: "draft" });
    const preparedUploads = prepareUploadRecords(uploads, evidenceWithRemoved(existingEvidenceFiles, removedEvidence));
    let evidenceFiles = mergeEvidenceFiles(existingEvidenceFiles, preparedUploads.evidenceFiles);
    const company = typeof companySettingsResolver === "function" ? await companySettingsResolver() : await getCompanySettings(rootDir);
    const now = new Date().toISOString();
    const vendorPayload = await prepareDocumentVendorPayload(rootDir, base, existingPayload, { vendorResolver });
    if (evidence) {
      const folderPath = existing?.folderPath || buildExpensePayload({ ...vendorPayload, sequence: allocation.sequence }).folderPath;
      evidenceFiles = await replaceExpenseEvidence(rootDir, folderPath, evidence);
    }
    const draftPayload = buildExpensePayload({ ...vendorPayload, company, sequence: allocation.sequence, status: "draft", evidenceFiles, statusHistory: existingPayload.statusHistory || [], createdAt: existingPayload.createdAt || now });
    draftPayload.status = "draft";
    draftPayload.statusLabel = EXPENSE_NUMBERED_STATUS_LABELS.draft;
    draftPayload.statusHistory = Array.isArray(existingPayload.statusHistory) ? existingPayload.statusHistory : [];
    draftPayload.requestNo = allocation.requestNo;
    draftPayload.folderPath = existing?.folderPath || draftPayload.folderPath;
    draftPayload.ownerUserId = existing ? String(existingPayload.ownerUserId || "").trim() : String(draftPayload.ownerUserId || "").trim();
    draftPayload.createdAt = existingPayload.createdAt || draftPayload.createdAt;
    draftPayload.accountingMonth = existingPayload.accountingMonth || getAccountingMonthFromRequestNo(allocation.requestNo) || payload.accountingMonth;
    preserveNumberedServerMetadata(draftPayload, existingPayload, ["sheetSync", "driveSync", "syncMetadata", "completedAt", "completedBy", "ownerUserId"]);
    draftPayload.ownerUserId = existing ? String(existingPayload.ownerUserId || "").trim() : String(base.ownerUserId || "").trim();
    setRemovedEvidence(draftPayload, removedEvidence);
    clearSubmission(draftPayload, onServerFields);
    const result = await writeNumberedDraftFiles(rootDir, draftPayload, "submission.json", preparedUploads.writes);
    return { requestNo: draftPayload.requestNo, status: "draft", statusLabel: draftPayload.statusLabel, folderPath: draftPayload.folderPath, absoluteFolderPath: result.absoluteFolderPath, updatedAt: draftPayload.updatedAt, evidenceFiles, removedEvidence, rawFiles: flattenEvidenceFiles(evidenceFiles) };
  };
  return requestedNo ? withExpenseRequestMutation(rootDir, requestedNo, perform) : perform();
}

// Keeps the `documents` index row for one expense request in step with
// whatever was just written to submission.json — called immediately after
// that write succeeds (never before), so an index row can never claim a
// request that doesn't exist on disk. See document-index.logic.js for why
// this write-through happens per document write rather than via some
// separate background sync.
function indexExpenseRequest(rootDir, expensePayload) {
  indexDocument(rootDir, {
    documentKind: "expense_request",
    documentNo: expensePayload.requestNo,
    accountingMonth: expensePayload.accountingMonth,
    status: expensePayload.status,
    folderPath: expensePayload.folderPath,
    transactionNo: expensePayload.transactionNo,
    workflowTemplateId: expensePayload.workflowTemplateId,
    workflowStepId: expensePayload.workflowStepId,
    createdAt: expensePayload.createdAt,
    updatedAt: expensePayload.updatedAt,
  });
}

function normalizeExpensePayloadForWrite(expensePayload = {}) {
  if (expensePayload.evidence && expensePayload.totals && expensePayload.requestTypeLabel) return expensePayload;

  // Supabase stores the browser's input payload on the initial submit. That
  // payload intentionally contains evidenceFiles/expenseLines, but not the
  // derived evidence/totals/requestTypeLabel fields written to the local
  // submission.json. Rebuild the canonical shape before any lifecycle action
  // regenerates Markdown/PDF files on a fresh Cloud Run instance.
  const canonical = buildExpensePayload({
    ...expensePayload,
    accountingMonth: expensePayload.accountingMonth || getAccountingMonthFromRequestNo(expensePayload.requestNo),
    sequence: expensePayload.sequence || String(expensePayload.requestNo || "").split("-").at(-1),
    evidenceFiles: expensePayload.evidenceFiles || {},
    rawFiles: expensePayload.rawFiles || [],
  });
  return { ...expensePayload, ...canonical };
}

async function writeSubmittedExpenseRequestFiles(rootDir, expensePayload) {
  const normalizedPayload = normalizeExpensePayloadForWrite(expensePayload);
  const absoluteFolderPath = path.join(rootDir, normalizedPayload.folderPath);
  const rawDir = path.join(absoluteFolderPath, "raw");
  const dataDir = path.join(absoluteFolderPath, "data");
  const workingMdDir = path.join(absoluteFolderPath, "working-md");
  const pdfDir = path.join(absoluteFolderPath, "pdf");
  const submissionJsonPath = path.join(dataDir, "submission.json");

  await mkdir(dataDir, { recursive: true });
  await mkdir(workingMdDir, { recursive: true });
  await mkdir(pdfDir, { recursive: true });
  await writeFile(submissionJsonPath, `${JSON.stringify(normalizedPayload, null, 2)}\n`, "utf8");
  indexExpenseRequest(rootDir, normalizedPayload);
  await writeFile(path.join(workingMdDir, "submission.md"), formatPayloadMarkdown(normalizedPayload), "utf8");
  await generateExpensePdfs({
    payloadPath: submissionJsonPath,
    outputDir: pdfDir,
    rawDir,
    rootDir,
    payload: normalizedPayload,
  });
  // Re-listed via listPdfFiles (the same disk scan every other "no-op/repeat"
  // branch already uses — see approveExpenseRequest/completeExpenseRequest's
  // idempotent paths) rather than returned straight from generateExpensePdfs,
  // so a caller of this helper always gets the same {name, path,
  // absolutePath, url} shape regardless of whether it just regenerated the
  // PDFs or short-circuited on a repeat call. generateExpensePdfs's own
  // {name, path, absolutePath, size, pageCount, annexedRawFiles} shape is
  // still exactly what saveExpenseSubmission (the original, non-repeatable
  // submission) returns — untouched, since it calls generateExpensePdfs
  // directly rather than through this helper.
  const pdfFiles = await listPdfFiles(rootDir, normalizedPayload.folderPath);

  return {
    absoluteFolderPath,
    pdfFiles,
  };
}

async function saveExpenseSubmissionLegacy({ rootDir, payload, uploads = [] }) {
  let draft = null;
  if (payload.draftId) {
    draft = await getExpenseDraft(rootDir, payload.draftId, { includeSubmitted: true });
  }

  const existingRequest = payload.requestNo ? await getSubmittedExpenseRequest(rootDir, payload.requestNo) : null;
  const existingEvidenceFiles = existingRequest?.evidenceFiles ?? draft?.evidenceFiles ?? {};
  const preparedUploads = prepareUploadRecords(uploads, existingEvidenceFiles);
  const evidenceFiles = mergeEvidenceFiles(existingEvidenceFiles, preparedUploads.evidenceFiles);
  const nextRequest = existingRequest
    ? {
        sequence: existingRequest.requestNo.split("-").at(-1),
        requestNo: existingRequest.requestNo,
      }
    : await allocateExpenseRequestNumber(rootDir, payload.accountingMonth);
  const company = await getCompanySettings(rootDir);
  const vendorPayload = await prepareDocumentVendorPayload(rootDir, {
    ...existingRequest?.payload,
    ...payload,
  }, existingRequest?.payload || draft?.payload || {});
  const expensePayload = buildExpensePayload({
    ...existingRequest?.payload,
    ...payload,
    ...vendorPayload,
    company,
    requestNo: existingRequest?.requestNo || payload.requestNo,
    folderPath: existingRequest?.folderPath || payload.folderPath,
    sequence: nextRequest.sequence,
    evidenceFiles,
    createdAt: existingRequest?.payload?.createdAt,
    status: existingRequest?.payload?.status || "submitted",
    statusHistory: existingRequest?.payload?.statusHistory,
    sheetSync: existingRequest?.payload?.sheetSync,
  });

  if (existingRequest?.payload?.sheetSync?.syncStatus === "synced") {
    expensePayload.sheetSync = {
      ...existingRequest.payload.sheetSync,
      syncStatus: "needs_resync",
      updatedAt: new Date().toISOString(),
    };
  }

  const absoluteFolderPath = path.join(rootDir, expensePayload.folderPath);
  const rawDir = path.join(absoluteFolderPath, "raw");
  const dataDir = path.join(absoluteFolderPath, "data");
  const workingMdDir = path.join(absoluteFolderPath, "working-md");
  const pdfDir = path.join(absoluteFolderPath, "pdf");

  await mkdir(rawDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(workingMdDir, { recursive: true });
  await mkdir(pdfDir, { recursive: true });

  const rawFiles = [];
  if (existingRequest) {
    rawFiles.push(...flattenEvidenceFiles(existingEvidenceFiles));
  } else if (draft) {
    const draftRawDir = path.join(rootDir, draft.folderPath, "raw");
    for (const fileRecord of flattenEvidenceFiles(existingEvidenceFiles)) {
      const targetPath = path.join(rawDir, fileRecord.storedName);
      if (!path.join(draftRawDir, fileRecord.storedName).startsWith(rawDir)) {
        await copyFile(path.join(draftRawDir, fileRecord.storedName), targetPath);
      }
      rawFiles.push(fileRecord);
    }
  }

  for (const write of preparedUploads.writes) {
    await writeFile(path.join(rawDir, write.fileRecord.storedName), write.buffer);
    rawFiles.push(write.fileRecord);
  }

  const submissionJsonPath = path.join(dataDir, "submission.json");
  await writeFile(submissionJsonPath, `${JSON.stringify(expensePayload, null, 2)}\n`, "utf8");
  indexExpenseRequest(rootDir, expensePayload);
  await writeFile(path.join(workingMdDir, "submission.md"), formatPayloadMarkdown(expensePayload), "utf8");
  const pdfFiles = await generateExpensePdfs({
    payloadPath: submissionJsonPath,
    outputDir: pdfDir,
    rawDir,
    rootDir,
    payload: expensePayload,
  });

  if (draft) {
    await writeDraftRecord(rootDir, {
      ...draft,
      status: "submitted",
      submittedRequestNo: expensePayload.requestNo,
      submittedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  if (existingRequest) {
    const syncMetadata = await readDriveSyncMetadata(rootDir, existingRequest.folderPath);
    if (syncMetadata?.syncStatus === "synced") {
      await writeDriveSyncMetadata(rootDir, existingRequest.folderPath, {
        ...syncMetadata,
        syncStatus: "needs_resync",
        updatedAt: new Date().toISOString(),
      });
    }
  }

  return {
    requestNo: expensePayload.requestNo,
    folderPath: expensePayload.folderPath,
    absoluteFolderPath,
    pdfFiles,
    rawFiles,
  };
}

async function saveSubstituteReceiptSubmissionLegacy({
  rootDir,
  payload,
  uploads = [],
  createStockMovements = true,
  vendorResolver,
}) {
  if (payload.receiptNo) throw new Error("Submitted substitute receipts cannot be edited");

  let draft = null;
  if (payload.draftId) {
    draft = await getSubstituteReceiptDraft(rootDir, payload.draftId, { includeSubmitted: true });
    if (draft.status === "submitted") {
      throw new Error("Submitted substitute receipt drafts cannot be submitted again");
    }
  }

  const submissionPayload = {
    ...draft?.payload,
    ...payload,
    draftId: payload.draftId || draft?.draftId,
  };
  await assertSubstituteReceiptTypeMatchesWorkflowStep(rootDir, submissionPayload);
  const nextReceipt = await allocateSubstituteReceiptNumber(rootDir, submissionPayload.accountingMonth);
  const existingEvidenceFiles = draft?.evidenceFiles ?? submissionPayload.evidenceFiles ?? {};
  const preparedUploads = prepareUploadRecords(uploads, existingEvidenceFiles, buildSubstituteReceiptRawFileName);
  const evidenceFiles = mergeEvidenceFiles(existingEvidenceFiles, preparedUploads.evidenceFiles);
  const errors = validateSubstituteReceipt({
    ...submissionPayload,
    sequence: nextReceipt.sequence,
    receiptNo: nextReceipt.receiptNo,
    evidenceFiles,
  });
  if (errors.length) throw new Error(errors.join(", "));

  const company = await getCompanySettings(rootDir);
  const now = new Date().toISOString();
  const vendorPayload = await prepareDocumentVendorPayload(rootDir, submissionPayload, draft?.payload || {}, { vendorResolver });
  const receiptPayload = buildSubstituteReceiptPayload({
    ...submissionPayload,
    ...vendorPayload,
    company,
    receiptNo: nextReceipt.receiptNo,
    sequence: nextReceipt.sequence,
    evidenceFiles,
    createdAt: now,
  });
  receiptPayload.status = "pending_approval";
  receiptPayload.statusLabel = SUBSTITUTE_RECEIPT_STATUS_LABELS.pending_approval;
  receiptPayload.statusHistory = [{
    fromStatus: "",
    toStatus: "pending_approval",
    changedAt: now,
    note: "submitted",
  }];
  receiptPayload.stockReceipt = null;
  receiptPayload.revisions = [];

  const absoluteFolderPath = path.join(rootDir, receiptPayload.folderPath);
  const rawDir = path.join(absoluteFolderPath, "raw");
  const dataDir = path.join(absoluteFolderPath, "data");
  const workingMdDir = path.join(absoluteFolderPath, "working-md");
  const pdfDir = path.join(absoluteFolderPath, "pdf");

  await mkdir(rawDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(workingMdDir, { recursive: true });
  await mkdir(pdfDir, { recursive: true });

  const rawFiles = flattenEvidenceFiles(existingEvidenceFiles);
  if (draft) {
    const draftRawDir = path.join(rootDir, draft.folderPath, "raw");
    for (const fileRecord of rawFiles) {
      await copyFile(path.join(draftRawDir, fileRecord.storedName), path.join(rawDir, fileRecord.storedName));
    }
  }

  for (const write of preparedUploads.writes) {
    await writeFile(path.join(rawDir, write.fileRecord.storedName), write.buffer);
    rawFiles.push(write.fileRecord);
  }

  const submissionJsonPath = path.join(dataDir, "substitute-receipt.json");
  await writeFile(submissionJsonPath, `${JSON.stringify(receiptPayload, null, 2)}\n`, "utf8");
  indexSubstituteReceipt(rootDir, receiptPayload);
  await writeFile(path.join(workingMdDir, "substitute-receipt.md"), formatSubstituteReceiptMarkdown(receiptPayload), "utf8");
  const pdfFiles = await generateSubstituteReceiptPdfs({
    payloadPath: submissionJsonPath,
    outputDir: pdfDir,
    rawDir,
    rootDir,
    payload: receiptPayload,
  });

  const stockMovements = [];

  if (draft) {
    await writeSubstituteReceiptDraftRecord(rootDir, {
      ...draft,
      status: "submitted",
      submittedReceiptNo: receiptPayload.receiptNo,
      submittedAt: now,
      updatedAt: now,
    });
  }

  return {
    receiptNo: receiptPayload.receiptNo,
    status: receiptPayload.status,
    folderPath: receiptPayload.folderPath,
    absoluteFolderPath,
    pdfFiles,
    rawFiles,
    stockMovements,
  };
}

async function loadNumberedExpense(rootDir, requestNo) {
  if (!EXPENSE_NUMBER_PATTERN.test(String(requestNo || ""))) throw new Error("เลขที่ใบเบิกจ่ายไม่ถูกต้อง");
  return getSubmittedExpenseRequest(rootDir, requestNo).catch((error) => {
    if (error.message === "Expense request not found") return null;
    throw error;
  });
}

async function loadNumberedReceipt(rootDir, receiptNo) {
  if (!SUBSTITUTE_RECEIPT_NUMBER_PATTERN.test(String(receiptNo || ""))) throw new Error("เลขที่ใบรับรองแทนใบเสร็จไม่ถูกต้อง");
  return getSubmittedSubstituteReceipt(rootDir, receiptNo).catch((error) => {
    if (error.message === "Substitute receipt not found") return null;
    throw error;
  });
}

function numberedSubmissionResult(payload, pdfFiles, rawFiles) {
  return {
    requestNo: payload.requestNo,
    receiptNo: payload.receiptNo,
    status: payload.status,
    statusLabel: payload.statusLabel,
    statusHistory: payload.statusHistory || [],
    folderPath: payload.folderPath,
    absoluteFolderPath: path.join(payload.__rootDir || "", payload.folderPath),
    pdfFiles,
    rawFiles,
    evidenceFiles: payload.evidenceFiles || {},
    removedEvidence: payload.removedEvidence || [],
    vendorId: payload.vendorId || "",
    vendorSnapshot: payload.vendorSnapshot || {},
    stockMovements: [],
  };
}

async function saveExpenseSubmission({ rootDir, payload, uploads = [], removedEvidenceFiles = [], fromSet = false, vendorResolver, numberAllocator, companySettingsResolver, signing, onServerFields }) {
  assertLegacyDraftWriteId(payload.draftId, "expense_request");
  if (payload.requestNo && !EXPENSE_NUMBER_PATTERN.test(String(payload.requestNo))) throw new Error("เลขที่ใบเบิกจ่ายไม่ถูกต้อง");
  if (!payload.requestNo) {
    // Checked first, so a refused submission does not leave a draft behind.
    cleanSignerNames(payload.signerNames);
    const draft = await saveExpenseDraft({ rootDir, payload, uploads, vendorResolver, numberAllocator, companySettingsResolver });
    return saveExpenseSubmission({ rootDir, payload: { requestNo: draft.requestNo }, uploads: [], vendorResolver, numberAllocator, companySettingsResolver, signing, onServerFields });
  }
  return withExpenseRequestMutation(rootDir, payload.requestNo, async () => {
    const existing = await loadNumberedExpense(rootDir, payload.requestNo);
    if (!existing) throw createStateError("DOCUMENT_NOT_FOUND", "ไม่พบเอกสาร", 404);
    const stored = existing.payload || {};
    assertNotSetManaged(stored, fromSet);
    await assertWorkflowMutationAllowed(rootDir, stored.transactionNo);
    const currentStatus = normalizeExpenseRequestStatus(stored.status || "pending_approval");
    const isPendingEdit = currentStatus === "pending_approval";
    if (currentStatus !== "draft" && !isPendingEdit) throw createStateError("DOCUMENT_NOT_DRAFT", "เอกสารนี้ไม่อยู่ในสถานะแบบร่างหรือรอตรวจอนุมัติ");
    if (isPendingEdit && !uploads.length && !removedEvidenceFiles.length && !Object.keys(payload).some((key) => !["requestNo", "status", "folderPath", "draftId"].includes(key))) {
      return numberedSubmissionResult({ ...stored, status: currentStatus, statusLabel: EXPENSE_NUMBERED_STATUS_LABELS[currentStatus], __rootDir: rootDir }, existing.pdfFiles, existing.rawFiles);
    }
    const { evidenceFiles: existingEvidenceFiles, removedEvidence } = removeSavedEvidence({ stored, evidenceFiles: existing.evidenceFiles || {}, names: removedEvidenceFiles, status: currentStatus });
    const preparedUploads = prepareUploadRecords(uploads, evidenceWithRemoved(existingEvidenceFiles, removedEvidence));
    const evidenceFiles = mergeEvidenceFiles(existingEvidenceFiles, preparedUploads.evidenceFiles);
    const company = typeof companySettingsResolver === "function" ? await companySettingsResolver() : await getCompanySettings(rootDir);
    const now = new Date().toISOString();
    const accountingMonth = stored.accountingMonth || getAccountingMonthFromRequestNo(existing.requestNo);
    const vendorPayload = await prepareDocumentVendorPayload(rootDir, { ...stored, ...payload }, stored, { vendorResolver });
    const nextPayload = buildExpensePayload({ ...vendorPayload, accountingMonth, transactionNo: stored.transactionNo || "", workflowTemplateId: stored.workflowTemplateId || "", workflowStepId: stored.workflowStepId || "", company, requestNo: existing.requestNo, folderPath: existing.folderPath, sequence: existing.requestNo.split("-").at(-1), evidenceFiles, createdAt: stored.createdAt, status: "pending_approval", statusHistory: stored.statusHistory || [] });
    nextPayload.status = "pending_approval";
    nextPayload.statusLabel = EXPENSE_NUMBERED_STATUS_LABELS.pending_approval;
    nextPayload.statusHistory = isPendingEdit
      ? (Array.isArray(stored.statusHistory) ? stored.statusHistory : [])
      : [...(Array.isArray(stored.statusHistory) ? stored.statusHistory : []), { fromStatus: "draft", toStatus: "pending_approval", changedAt: now, note: "submitted" }];
    nextPayload.updatedAt = now;
    nextPayload.requestNo = existing.requestNo;
    nextPayload.folderPath = existing.folderPath;
    nextPayload.ownerUserId = String(stored.ownerUserId || "").trim();
    nextPayload.createdAt = stored.createdAt;
    nextPayload.accountingMonth = accountingMonth;
    preserveNumberedServerMetadata(nextPayload, stored, ["sheetSync", "driveSync", "syncMetadata", "submittedAt", "submittedBy", "approvedAt", "approvedBy", "completedAt", "completedBy", "ownerUserId"]);
    nextPayload.ownerUserId = String(stored.ownerUserId || "").trim();
    setRemovedEvidence(nextPayload, removedEvidence);
    const validationErrors = validateExpenseRequest({ ...nextPayload, accountingMonth, evidenceFiles });
    if (validationErrors.length) throw new Error(validationErrors.join(", "));
    const warnings = await stampSubmission({ rootDir, payload: nextPayload, before: isPendingEdit ? normalizeExpensePayloadForWrite(stored) : undefined, documentKind: "expense_request", now, signing });
    onServerFields?.(savedServerFields(nextPayload));
    const absoluteFolderPath = assertPathWithinDirectory(rootDir, path.join(rootDir, existing.folderPath), "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง");
    const rawDir = path.join(absoluteFolderPath, "raw");
    await mkdir(rawDir, { recursive: true });
    for (const fileRecord of flattenEvidenceFiles(existingEvidenceFiles)) {
      if (!existsSync(path.join(rawDir, fileRecord.storedName))) throw createStateError("EVIDENCE_FILE_MISSING", `ไม่พบไฟล์แนบเดิม ${fileRecord.originalName || fileRecord.storedName}`, 409);
    }
    // A file taken out of a set may still be on another server's disk.
    if (stored.expenseSet) await removeOtherRawFiles(rawDir, existingEvidenceFiles);
    for (const write of preparedUploads.writes) await writeFile(assertPathWithinDirectory(rawDir, path.join(rawDir, write.fileRecord.storedName), "ชื่อไฟล์แนบไม่ถูกต้อง"), write.buffer);
    await assertWorkflowMutationAllowed(rootDir, nextPayload.transactionNo);
    const dataPath = path.join(absoluteFolderPath, "data", "submission.json");
    await mkdir(path.dirname(dataPath), { recursive: true });
    await withWorkflowMutationGate(rootDir, nextPayload.transactionNo, async () => {
      await assertWorkflowMutationAllowed(rootDir, nextPayload.transactionNo);
      await writeFile(dataPath, `${JSON.stringify(nextPayload, null, 2)}\n`, "utf8");
      indexExpenseRequest(rootDir, nextPayload);
    });
    await deleteRemovedEvidence(rawDir, removedEvidence);
    const workingMdDir = path.join(absoluteFolderPath, "working-md");
    const pdfDir = path.join(absoluteFolderPath, "pdf");
    await mkdir(workingMdDir, { recursive: true });
    await mkdir(pdfDir, { recursive: true });
    await writeFile(path.join(workingMdDir, "submission.md"), formatPayloadMarkdown(nextPayload), "utf8");
    const pdfFiles = await generateExpensePdfs({ payloadPath: dataPath, outputDir: pdfDir, rawDir, rootDir, payload: nextPayload });
    const rawFiles = await listRawFiles(rootDir, existing.folderPath);
    return { ...numberedSubmissionResult({ ...nextPayload, __rootDir: rootDir }, pdfFiles, rawFiles), ...(warnings.length && { warnings }) };
  });
}

async function saveSubstituteReceiptSubmission({ rootDir, payload, uploads = [], removedEvidenceFiles = [], createStockMovements = true, vendorResolver, numberAllocator, companySettingsResolver, signing, onServerFields }) {
  assertLegacyDraftWriteId(payload.draftId, "substitute_receipt");
  if (payload.receiptNo && !SUBSTITUTE_RECEIPT_NUMBER_PATTERN.test(String(payload.receiptNo))) throw new Error("เลขที่ใบรับรองแทนใบเสร็จไม่ถูกต้อง");
  if (!payload.receiptNo) {
    const draft = await saveSubstituteReceiptDraft({ rootDir, payload, uploads, vendorResolver, numberAllocator, companySettingsResolver });
    return saveSubstituteReceiptSubmission({ rootDir, payload: { receiptNo: draft.receiptNo }, uploads: [], createStockMovements, vendorResolver, numberAllocator, companySettingsResolver, signing, onServerFields });
  }
  return withSubstituteReceiptMutation(rootDir, payload.receiptNo, async () => {
    const existing = await loadNumberedReceipt(rootDir, payload.receiptNo);
    if (!existing) throw createStateError("DOCUMENT_NOT_FOUND", "ไม่พบเอกสาร", 404);
    const stored = existing.payload || {};
    await assertWorkflowMutationAllowed(rootDir, stored.transactionNo);
    const currentStatus = normalizeSubstituteReceiptStatus(stored.status || "pending_approval");
    const isPendingEdit = currentStatus === "pending_approval";
    if (currentStatus !== "draft" && !isPendingEdit) throw createStateError("DOCUMENT_NOT_DRAFT", "เอกสารนี้ไม่อยู่ในสถานะแบบร่างหรือรอตรวจอนุมัติ");
    if (isPendingEdit && !uploads.length && !removedEvidenceFiles.length && !Object.keys(payload).some((key) => !["receiptNo", "status", "folderPath", "draftId"].includes(key))) {
      return numberedSubmissionResult({ ...stored, status: currentStatus, statusLabel: SUBSTITUTE_RECEIPT_STATUS_LABELS[currentStatus], __rootDir: rootDir }, existing.pdfFiles, existing.rawFiles);
    }
    const authoritative = { transactionNo: stored.transactionNo || "", workflowTemplateId: stored.workflowTemplateId || "", workflowStepId: stored.workflowStepId || "" };
    const candidate = { ...stored, ...payload, ...authoritative };
    await assertSubstituteReceiptTypeMatchesWorkflowStep(rootDir, candidate);
    const { evidenceFiles: existingEvidenceFiles, removedEvidence } = removeSavedEvidence({ stored, evidenceFiles: existing.evidenceFiles || {}, names: removedEvidenceFiles, status: currentStatus });
    const preparedUploads = prepareUploadRecords(uploads, evidenceWithRemoved(existingEvidenceFiles, removedEvidence), buildSubstituteReceiptRawFileName);
    const evidenceFiles = mergeEvidenceFiles(existingEvidenceFiles, preparedUploads.evidenceFiles);
    const accountingMonth = stored.accountingMonth || getAccountingMonthFromReceiptNo(existing.receiptNo);
    const company = typeof companySettingsResolver === "function" ? await companySettingsResolver() : await getCompanySettings(rootDir);
    const now = new Date().toISOString();
    const vendorPayload = await prepareDocumentVendorPayload(rootDir, { ...stored, ...payload, ...authoritative }, stored, { vendorResolver });
    const nextPayload = buildSubstituteReceiptPayload({ ...vendorPayload, ...authoritative, accountingMonth, company, receiptNo: existing.receiptNo, folderPath: existing.folderPath, sequence: existing.receiptNo.split("-").at(-1), evidenceFiles, createdAt: stored.createdAt, status: "pending_approval" });
    nextPayload.status = "pending_approval";
    nextPayload.statusLabel = SUBSTITUTE_RECEIPT_STATUS_LABELS.pending_approval;
    nextPayload.statusHistory = isPendingEdit
      ? (Array.isArray(stored.statusHistory) ? stored.statusHistory : [])
      : [...(Array.isArray(stored.statusHistory) ? stored.statusHistory : []), { fromStatus: "draft", toStatus: "pending_approval", changedAt: now, note: "submitted" }];
    nextPayload.stockReceipt = stored.stockReceipt || null;
    nextPayload.revisions = Array.isArray(stored.revisions) ? stored.revisions : [];
    nextPayload.updatedAt = now;
    nextPayload.receiptNo = existing.receiptNo;
    nextPayload.folderPath = existing.folderPath;
    nextPayload.ownerUserId = String(stored.ownerUserId || "").trim();
    nextPayload.createdAt = stored.createdAt;
    nextPayload.receiptType = stored.receiptType;
    nextPayload.accountingMonth = accountingMonth;
    preserveNumberedServerMetadata(nextPayload, stored, ["sheetSync", "driveSync", "syncMetadata", "submittedAt", "submittedBy", "approvedAt", "approvedBy", "stockReceipt", "revisions", "completedAt", "completedBy", "ownerUserId"]);
    nextPayload.ownerUserId = String(stored.ownerUserId || "").trim();
    setRemovedEvidence(nextPayload, removedEvidence);
    const warnings = await stampSubmission({ rootDir, payload: nextPayload, before: isPendingEdit ? normalizeSubstituteReceiptPayloadForWrite(stored) : undefined, documentKind: "substitute_receipt", now, signing });
    const errors = validateSubstituteReceipt(nextPayload);
    if (errors.length) throw new Error(errors.join(", "));
    onServerFields?.(savedServerFields(nextPayload));
    const absoluteFolderPath = assertPathWithinDirectory(rootDir, path.join(rootDir, existing.folderPath), "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง");
    const rawDir = path.join(absoluteFolderPath, "raw");
    await mkdir(rawDir, { recursive: true });
    for (const write of preparedUploads.writes) await writeFile(assertPathWithinDirectory(rawDir, path.join(rawDir, write.fileRecord.storedName), "ชื่อไฟล์แนบไม่ถูกต้อง"), write.buffer);
    await assertWorkflowMutationAllowed(rootDir, nextPayload.transactionNo);
    const dataPath = path.join(absoluteFolderPath, "data", "substitute-receipt.json");
    await mkdir(path.dirname(dataPath), { recursive: true });
    await withWorkflowMutationGate(rootDir, nextPayload.transactionNo, async () => {
      await assertWorkflowMutationAllowed(rootDir, nextPayload.transactionNo);
      await writeFile(dataPath, `${JSON.stringify(nextPayload, null, 2)}\n`, "utf8");
      indexSubstituteReceipt(rootDir, nextPayload);
    });
    await deleteRemovedEvidence(rawDir, removedEvidence);
    const workingMdDir = path.join(absoluteFolderPath, "working-md");
    const pdfDir = path.join(absoluteFolderPath, "pdf");
    await mkdir(workingMdDir, { recursive: true });
    await mkdir(pdfDir, { recursive: true });
    await writeFile(path.join(workingMdDir, "substitute-receipt.md"), formatSubstituteReceiptMarkdown(nextPayload), "utf8");
    const pdfFiles = await generateSubstituteReceiptPdfs({ payloadPath: dataPath, outputDir: pdfDir, rawDir, rootDir, payload: nextPayload });
    const rawFiles = await listSubstituteReceiptRawFiles(rootDir, existing.folderPath, existing.receiptNo);
    return { ...numberedSubmissionResult({ ...nextPayload, __rootDir: rootDir }, pdfFiles, rawFiles), ...(warnings.length && { warnings }) };
  });
}

// Same write-through contract as indexExpenseRequest above: called only
// after substitute-receipt.json has actually been written.
function indexSubstituteReceipt(rootDir, receiptPayload) {
  indexDocument(rootDir, {
    documentKind: "substitute_receipt",
    documentNo: receiptPayload.receiptNo,
    accountingMonth: receiptPayload.accountingMonth,
    status: receiptPayload.status,
    folderPath: receiptPayload.folderPath,
    transactionNo: receiptPayload.transactionNo,
    workflowTemplateId: receiptPayload.workflowTemplateId,
    workflowStepId: receiptPayload.workflowStepId,
    createdAt: receiptPayload.createdAt,
    updatedAt: receiptPayload.updatedAt,
  });
}

// Same reason as normalizeExpensePayloadForWrite: the stored browser payload has
// no derived totals/evidence, which the regenerated PDF needs.
function normalizeSubstituteReceiptPayloadForWrite(receiptPayload = {}) {
  if (receiptPayload.evidence && receiptPayload.totals) return receiptPayload;
  const canonical = buildSubstituteReceiptPayload({
    ...receiptPayload,
    accountingMonth: receiptPayload.accountingMonth || getAccountingMonthFromReceiptNo(receiptPayload.receiptNo),
  });
  return { ...receiptPayload, ...canonical };
}

async function writeSubmittedSubstituteReceiptFiles(rootDir, submittedPayload) {
  const receiptPayload = normalizeSubstituteReceiptPayloadForWrite(submittedPayload);
  const absoluteFolderPath = path.join(rootDir, receiptPayload.folderPath);
  const rawDir = path.join(absoluteFolderPath, "raw");
  const dataDir = path.join(absoluteFolderPath, "data");
  const workingMdDir = path.join(absoluteFolderPath, "working-md");
  const pdfDir = path.join(absoluteFolderPath, "pdf");
  const submissionJsonPath = path.join(dataDir, "substitute-receipt.json");

  await mkdir(dataDir, { recursive: true });
  await mkdir(workingMdDir, { recursive: true });
  await mkdir(pdfDir, { recursive: true });
  await writeFile(submissionJsonPath, `${JSON.stringify(receiptPayload, null, 2)}\n`, "utf8");
  indexSubstituteReceipt(rootDir, receiptPayload);
  await writeFile(path.join(workingMdDir, "substitute-receipt.md"), formatSubstituteReceiptMarkdown(receiptPayload), "utf8");
  await generateSubstituteReceiptPdfs({
    payloadPath: submissionJsonPath,
    outputDir: pdfDir,
    rawDir,
    rootDir,
    payload: receiptPayload,
  });
  // Same shape unification as writeSubmittedExpenseRequestFiles above: every
  // caller of this helper (approveSubstituteReceipt, receiveSubstituteReceiptStock,
  // completeSubstituteReceipt) gets the {name, path, absolutePath, url} shape,
  // matching each of those functions' own idempotent/repeat branch, which
  // already lists via listSubstituteReceiptPdfFiles.
  const pdfFiles = await listSubstituteReceiptPdfFiles(rootDir, receiptPayload.folderPath, receiptPayload.receiptNo);

  return {
    absoluteFolderPath,
    pdfFiles,
  };
}

async function buildSubmittedSubstituteReceiptRecord(rootDir, folderPath) {
  const absolutePath = path.join(rootDir, folderPath, "data", "substitute-receipt.json");
  const payload = JSON.parse(await readFile(absolutePath, "utf8"));
  const resolvedFolderPath = payload.folderPath || folderPath;
  const inferredStatus = listStockMovementsByReference(rootDir, "substitute_receipt", payload.receiptNo).length
    ? "received"
    : "pending_approval";
  const status = normalizeSubstituteReceiptStatus(payload.status || inferredStatus);
  const rawFiles = await listSubstituteReceiptRawFiles(rootDir, resolvedFolderPath, payload.receiptNo);
  const pdfFiles = await listSubstituteReceiptPdfFiles(rootDir, resolvedFolderPath, payload.receiptNo);
  const syncMetadata = await readDriveSyncMetadata(rootDir, resolvedFolderPath);

  return {
    id: payload.receiptNo,
    receiptNo: payload.receiptNo,
    status,
    receiptTitle: payload.receiptTitle || getRequestTitleFromFolderPath(resolvedFolderPath, payload.receiptNo),
    payeeName: payload.payeeName || "",
    folderPath: resolvedFolderPath,
    absoluteFolderPath: path.join(rootDir, resolvedFolderPath),
    accountingMonth: payload.accountingMonth || getAccountingMonthFromReceiptNo(payload.receiptNo),
    updatedAt: payload.updatedAt || payload.createdAt || "",
    totalAmount: payload.totals?.totalAmount || "0.00",
    vendorId: payload.vendorId || "",
    vendorSnapshot: payload.vendorSnapshot || {},
    rawFileCount: rawFiles.length,
    rawFiles,
    pdfFiles,
    syncStatus: syncMetadata?.syncStatus || "not_synced",
    driveFolderUrl: syncMetadata?.driveFolderUrl || "",
    driveFolderId: syncMetadata?.driveFolderId || "",
    drivePath: syncMetadata?.drivePath || "",
    uploadedFileCount: syncMetadata?.uploadedFileCount || 0,
    syncedAt: syncMetadata?.syncedAt || "",
    syncError: syncMetadata?.error || "",
    sheetSyncStatus: payload.sheetSync?.syncStatus || "not_synced",
    sheetSpreadsheetUrl: payload.sheetSync?.spreadsheetUrl || "",
    sheetSpreadsheetId: payload.sheetSync?.spreadsheetId || "",
    sheetName: payload.sheetSync?.sheetName || "",
    sheetRowNumber: payload.sheetSync?.rowNumber || 0,
    sheetSyncedAt: payload.sheetSync?.syncedAt || "",
    sheetSyncError: payload.sheetSync?.error || "",
    payload: {
      ...payload,
      status,
      statusLabel: payload.statusLabel || SUBSTITUTE_RECEIPT_STATUS_LABELS[status],
      folderPath: payload.folderPath || resolvedFolderPath,
    },
    evidenceFiles: payload.evidenceFiles || {},
  };
}

// See findSubmittedExpenseRequests above for why this reads the documents
// index (rows where document_kind='substitute_receipt') instead of walking
// documents/ recursively.
async function findSubmittedSubstituteReceipts(rootDir) {
  const rows = withDocumentIndexDatabase(rootDir, (db) => queryDocumentIndexRows(db, { documentKind: "substitute_receipt" }));
  const records = [];

  for (const row of rows) {
    try {
      records.push(await buildSubmittedSubstituteReceiptRecord(rootDir, row.folderPath));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(row.documentNo, row.folderPath);
    }
  }

  return records.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

function getSubstituteReceiptNextAction(status) {
  if (status === "pending_approval") return "อนุมัติ";
  if (status === "approved") return "รับสินค้าเข้าคลัง";
  if (status === "received") return "ดูเอกสาร";
  if (status === "completed") return "เสร็จสิ้น";
  if (status === "draft") return "แก้ไขแบบร่าง";
  if (status === "cancelled") return "ยกเลิกแล้ว";
  return "ดูเอกสาร";
}

async function listSubstituteReceipts(rootDir) {
  const draftRecords = (await findSubstituteReceiptDraftRecords(rootDir, false)).map((draft) => {
    const payload = draft.payload || {};
    const rawFileCount = flattenEvidenceFiles(draft.evidenceFiles).length;
    return {
      id: draft.draftId,
      status: "draft",
      statusLabel: SUBSTITUTE_RECEIPT_STATUS_LABELS.draft,
      draftId: draft.draftId,
      receiptNo: "",
      receiptTitle: payload.receiptTitle || "ยังไม่ได้ตั้งชื่อ",
      payeeName: payload.payeeName || "",
      accountingMonth: payload.accountingMonth || "",
      updatedAt: draft.updatedAt,
      totalAmount: payload.totals?.totalAmount || "",
      rawFileCount,
      rawFiles: [],
      folderPath: draft.folderPath,
      pdfFiles: [],
      editUrl: `/substitute-receipt?draftId=${encodeURIComponent(draft.draftId)}`,
      nextAction: getSubstituteReceiptNextAction("draft"),
      syncStatus: "",
      driveFolderUrl: "",
      driveFolderId: "",
      drivePath: "",
      uploadedFileCount: 0,
      syncedAt: "",
      syncError: "",
      legacyReadOnly: true,
    };
  });
  const submittedRecords = await findSubmittedSubstituteReceipts(rootDir);

  return [
    ...draftRecords,
    ...submittedRecords.map((receipt) => ({
      id: receipt.receiptNo,
      status: receipt.status,
      statusLabel: SUBSTITUTE_RECEIPT_STATUS_LABELS[receipt.status] || receipt.status,
      draftId: "",
      receiptNo: receipt.receiptNo,
      receiptTitle: receipt.receiptTitle,
      payeeName: receipt.payeeName,
      accountingMonth: receipt.accountingMonth,
      updatedAt: receipt.updatedAt,
      totalAmount: receipt.totalAmount,
      rawFileCount: receipt.rawFileCount,
      rawFiles: receipt.rawFiles,
      folderPath: receipt.folderPath,
      pdfFiles: receipt.pdfFiles,
      editUrl: `/substitute-receipt?receiptNo=${encodeURIComponent(receipt.receiptNo)}`,
      legacyReadOnly: false,
      nextAction: getSubstituteReceiptNextAction(receipt.status),
      syncStatus: receipt.syncStatus,
      driveFolderUrl: receipt.driveFolderUrl,
      driveFolderId: receipt.driveFolderId,
      drivePath: receipt.drivePath,
      uploadedFileCount: receipt.uploadedFileCount,
      syncedAt: receipt.syncedAt,
      syncError: receipt.syncError,
      sheetSyncStatus: receipt.sheetSyncStatus,
      sheetSpreadsheetUrl: receipt.sheetSpreadsheetUrl,
      sheetSpreadsheetId: receipt.sheetSpreadsheetId,
      sheetName: receipt.sheetName,
      sheetRowNumber: receipt.sheetRowNumber,
      sheetSyncedAt: receipt.sheetSyncedAt,
      sheetSyncError: receipt.sheetSyncError,
    })),
  ].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

// Point-lookup counterpart of findSubmittedSubstituteReceipts -- see the
// comment above getSubmittedExpenseRequestRecord for why this indexes first
// and falls back to a full disk search only on an index miss/drift.
async function getSubmittedSubstituteReceiptRecord(rootDir, receiptNo) {
  const row = withDocumentIndexDatabase(rootDir, (db) => getDocumentIndexRowByNumber(db, "substitute_receipt", receiptNo));
  if (row) {
    try {
      return await buildSubmittedSubstituteReceiptRecord(rootDir, row.folderPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(receiptNo, row.folderPath);
    }
  }

  for (const folderPath of await walkDocumentsForFolderPaths(rootDir, "substitute-receipt.json")) {
    try {
      const candidate = await buildSubmittedSubstituteReceiptRecord(rootDir, folderPath);
      if (candidate.receiptNo === receiptNo) return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  return null;
}

async function getSubmittedSubstituteReceipt(rootDir, receiptNo) {
  if (!receiptNo) throw new Error("Missing substitute receipt number");
  if (!SUBSTITUTE_RECEIPT_NUMBER_PATTERN.test(String(receiptNo))) throw createStateError("INVALID_DOCUMENT_NUMBER", "เลขที่ใบรับรองแทนใบเสร็จไม่ถูกต้อง", 400);
  const receipt = await getSubmittedSubstituteReceiptRecord(rootDir, receiptNo);
  if (!receipt) throw new Error("Substitute receipt not found");
  return receipt;
}

async function getSubstituteReceiptFile({ rootDir, receiptNo, section, fileName }) {
  if (!receiptNo) throw new Error("Missing substitute receipt number");
  if (!["pdf", "raw"].includes(section)) throw new Error("Invalid file section");
  if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
    throw new Error("Invalid file name");
  }

  const receipt = await getSubmittedSubstituteReceipt(rootDir, receiptNo);
  const baseDir = path.resolve(rootDir, receipt.folderPath, section);
  const absolutePath = path.resolve(baseDir, fileName);
  if (!absolutePath.startsWith(`${baseDir}${path.sep}`)) {
    throw new Error("Invalid file name");
  }

  return {
    absolutePath,
    fileName,
    section,
  };
}

// `now` is injectable (defaulting to the real wall clock) and must be the
// exact same clock/value the caller uses to stamp its own audit field
// (approvedAt/receivedAt/completedAt) for this same event — otherwise
// statusHistory.at(-1).changedAt and that audit field can disagree even
// though they describe one status change. See the three call sites below,
// each of which computes its timestamp once and passes it in here rather
// than letting this function reach for the clock a second time.
// `audit` adds provenance (e.g. an approval made through MCP) to the entry; it
// can never replace the core fields.
function appendSubstituteReceiptStatus(payload, toStatus, note, actor, now = () => new Date().toISOString(), audit = {}) {
  const fromStatus = normalizeSubstituteReceiptStatus(payload.status || "pending_approval");
  assertSubstituteReceiptTransition(fromStatus, toStatus);
  const changedAt = now();
  payload.status = toStatus;
  payload.statusLabel = SUBSTITUTE_RECEIPT_STATUS_LABELS[toStatus];
  payload.updatedAt = changedAt;
  payload.statusHistory = [
    ...(Array.isArray(payload.statusHistory) ? payload.statusHistory : []),
    {
      ...audit,
      fromStatus,
      toStatus,
      changedAt,
      note,
      actor: actor || "",
    },
  ];
}

function appendExpenseRequestStatus(payload, toStatus, note, actor, now = () => new Date().toISOString(), audit = {}) {
  const fromStatus = normalizeExpenseRequestStatus(payload.status || "submitted");
  const targetStatus = normalizeExpenseRequestStatus(toStatus);
  if ((fromStatus === "cancelled" || fromStatus === "completed") && targetStatus !== fromStatus) {
    throw new Error(`Invalid expense request status transition: ${fromStatus} -> ${targetStatus}`);
  }
  if (targetStatus === "completed" && fromStatus !== "approved" && fromStatus !== "completed") {
    throw new Error(`Invalid expense request status transition: ${fromStatus} -> ${targetStatus}`);
  }
  const changedAt = now();
  payload.status = targetStatus;
  payload.statusLabel = EXPENSE_NUMBERED_STATUS_LABELS[targetStatus] || targetStatus;
  payload.updatedAt = changedAt;
  payload.statusHistory = [
    ...(Array.isArray(payload.statusHistory) ? payload.statusHistory : []),
    {
      ...audit,
      fromStatus,
      toStatus: targetStatus,
      changedAt,
      note,
      actor: actor || "",
    },
  ];
}

async function approveExpenseRequest({
  rootDir,
  requestNo,
  approvedBy = "",
  approverSnapshot = null,
  audit = {},
  expenseRecorder = recordMonthlyExpense,
  now = () => new Date().toISOString(),
}) {
  const request = await getSubmittedExpenseRequest(rootDir, requestNo);
  await assertWorkflowMutationAllowed(rootDir, request.payload?.transactionNo);
  const payload = {
    ...request.payload,
    folderPath: request.folderPath,
  };
  // A repeated approval never changes the name that was locked first.
  if (payload.status !== "approved") payload.approverSnapshot = approverSnapshot || undefined;
  const approvedAt = now();
  appendExpenseRequestStatus(payload, "approved", "approved", approvedBy, () => approvedAt, audit);
  payload.approvedAt = approvedAt;
  payload.approvedBy = approvedBy || "";
  if (payload.transactionNo) {
    payload.workflowSheetSync = { syncStatus: "managed_by_workflow", transactionNo: payload.transactionNo, updatedAt: now() };
    if (!payload.sheetSync) payload.sheetSync = payload.workflowSheetSync;
  } else {
    const driveMetadata = await readDriveSyncMetadata(rootDir, request.folderPath);
    await recordExpenseSheetMetadata({ rootDir, folderPath: request.folderPath, payload, entry: buildExpenseRequestSheetEntry(payload, driveMetadata, approvedAt), expenseRecorder, now });
  }
  await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
  const { pdfFiles } = await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
    await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
    return writeSubmittedExpenseRequestFiles(rootDir, payload);
  });

  return {
    requestNo: payload.requestNo,
    status: payload.status,
    folderPath: payload.folderPath,
    pdfFiles,
    sheetSync: payload.sheetSync,
  };
}

// Records who checked the request and when. It changes neither the content nor the PDF;
// the date is printed when the request is approved.
async function reviewExpenseRequest({ rootDir, requestNo, userId = "", reviewedBy = "", now = () => new Date().toISOString() }) {
  return withExpenseRequestMutation(rootDir, requestNo, async () => {
    const request = await getSubmittedExpenseRequest(rootDir, requestNo);
    const payload = { ...request.payload, folderPath: request.folderPath };
    await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
    const reviewer = payload.signers?.reviewer;
    if (!reviewer?.userId || reviewer.userId !== String(userId)) throw createStateError("AUTH_FORBIDDEN", "บัญชีนี้ไม่ใช่ผู้ตรวจของใบเบิกนี้", 403);
    if (normalizeExpenseRequestStatus(payload.status) !== "pending_approval") throw createStateError("DOCUMENT_NOT_PENDING", "กดตรวจแล้วได้เฉพาะใบเบิกที่รอตรวจอนุมัติ", 409);
    if (!reviewer.reviewedAt) {
      payload.signers = { ...payload.signers, reviewer: { ...reviewer, reviewedAt: now(), reviewedBy } };
      await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
        await writeFile(path.join(rootDir, payload.folderPath, "data", "submission.json"), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      });
    }
    return { requestNo, status: payload.status, signers: payload.signers, pdfFiles: request.pdfFiles };
  });
}

async function approveSubstituteReceipt({
  rootDir,
  receiptNo,
  approvedBy = "",
  approverSnapshot = null,
  audit = {},
  expenseRecorder = recordMonthlyExpense,
  now = () => new Date().toISOString(),
}) {
  const receipt = await getSubmittedSubstituteReceipt(rootDir, receiptNo);
  await assertWorkflowMutationAllowed(rootDir, receipt.payload?.transactionNo);
  const payload = {
    ...receipt.payload,
    folderPath: receipt.folderPath,
  };
  // A repeated approval never changes the name that was locked first.
  if (payload.status !== "approved") payload.approverSnapshot = approverSnapshot || undefined;
  const approvedAt = now();
  appendSubstituteReceiptStatus(payload, "approved", "approved", approvedBy, () => approvedAt, audit);
  payload.approvedAt = approvedAt;
  payload.approvedBy = approvedBy || "";
  if (payload.transactionNo) {
    payload.workflowSheetSync = { syncStatus: "managed_by_workflow", transactionNo: payload.transactionNo, updatedAt: now() };
    if (!payload.sheetSync) payload.sheetSync = payload.workflowSheetSync;
  } else {
    const driveMetadata = await readDriveSyncMetadata(rootDir, receipt.folderPath);
    await recordExpenseSheetMetadata({ rootDir, folderPath: receipt.folderPath, payload, entry: buildSubstituteReceiptSheetEntry(payload, driveMetadata, approvedAt), expenseRecorder, now });
  }
  await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
  const { pdfFiles } = await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
    await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
    return writeSubmittedSubstituteReceiptFiles(rootDir, payload);
  });

  return {
    receiptNo: payload.receiptNo,
    status: payload.status,
    folderPath: payload.folderPath,
    pdfFiles,
    sheetSync: payload.sheetSync,
  };
}

async function rejectExpenseRequest({
  rootDir,
  requestNo,
  rejectedBy = "",
  reason = "",
  audit = {},
  now = () => new Date().toISOString(),
}) {
  const rejectionReason = String(reason || "").trim();
  if (!rejectionReason) throw new Error("ระบุเหตุผลที่ไม่อนุมัติ");
  const request = await getSubmittedExpenseRequest(rootDir, requestNo);
  await assertWorkflowMutationAllowed(rootDir, request.payload?.transactionNo);
  const payload = { ...request.payload, folderPath: request.folderPath };
  const currentStatus = normalizeExpenseRequestStatus(payload.status || "submitted");
  if (currentStatus !== "pending_approval") {
    throw new Error(`Invalid expense request status transition: ${currentStatus} -> draft`);
  }
  const rejectedAt = now();
  appendExpenseRequestStatus(payload, "draft", "rejected", rejectedBy, () => rejectedAt, audit);
  payload.rejectedAt = rejectedAt;
  payload.rejectedBy = rejectedBy || "";
  payload.rejectionReason = rejectionReason;
  clearSubmission(payload);
  await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
  const { pdfFiles } = await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
    await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
    return writeSubmittedExpenseRequestFiles(rootDir, payload);
  });
  return {
    requestNo: payload.requestNo,
    status: payload.status,
    rejectedAt: payload.rejectedAt,
    rejectedBy: payload.rejectedBy,
    rejectionReason: payload.rejectionReason,
    folderPath: payload.folderPath,
    pdfFiles,
  };
}

async function rejectSubstituteReceipt({
  rootDir,
  receiptNo,
  rejectedBy = "",
  reason = "",
  audit = {},
  now = () => new Date().toISOString(),
}) {
  const rejectionReason = String(reason || "").trim();
  if (!rejectionReason) throw new Error("ระบุเหตุผลที่ไม่อนุมัติ");
  const receipt = await getSubmittedSubstituteReceipt(rootDir, receiptNo);
  await assertWorkflowMutationAllowed(rootDir, receipt.payload?.transactionNo);
  const payload = { ...receipt.payload, folderPath: receipt.folderPath };
  const currentStatus = normalizeSubstituteReceiptStatus(payload.status || "pending_approval");
  if (currentStatus !== "pending_approval") {
    throw new Error(`Invalid substitute receipt status transition: ${currentStatus} -> draft`);
  }
  const rejectedAt = now();
  appendSubstituteReceiptStatus(payload, "draft", "rejected", rejectedBy, () => rejectedAt, audit);
  payload.rejectedAt = rejectedAt;
  payload.rejectedBy = rejectedBy || "";
  payload.rejectionReason = rejectionReason;
  clearSubmission(payload);
  await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
  const { pdfFiles } = await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
    await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
    return writeSubmittedSubstituteReceiptFiles(rootDir, payload);
  });
  return {
    receiptNo: payload.receiptNo,
    status: payload.status,
    rejectedAt: payload.rejectedAt,
    rejectedBy: payload.rejectedBy,
    rejectionReason: payload.rejectionReason,
    folderPath: payload.folderPath,
    pdfFiles,
  };
}

async function workflowReceivesStockAtGoodsReceipt(rootDir, transactionNo) {
  return !!transactionNo && !!stockReceivingStep(await getWorkflowTransaction(rootDir, transactionNo));
}

async function receiveSubstituteReceiptStock({
  rootDir,
  receiptNo,
  receivedDate,
  receivedBy = "",
  now = () => new Date().toISOString(),
  inventoryCloudRepository = null,
}) {
  const receipt = await getSubmittedSubstituteReceipt(rootDir, receiptNo);
  await assertWorkflowMutationAllowed(rootDir, receipt.payload?.transactionNo);
  const payload = {
    ...receipt.payload,
    folderPath: receipt.folderPath,
  };
  const currentStatus = normalizeSubstituteReceiptStatus(payload.status || "pending_approval");
  if (currentStatus !== "approved" && currentStatus !== "received") {
    assertSubstituteReceiptTransition(currentStatus, "received");
  }
  if (payload.receiptType !== "stock_purchase") {
    throw new Error("Only stock purchase receipts can be received into inventory");
  }
  if (await workflowReceivesStockAtGoodsReceipt(rootDir, payload.transactionNo)) {
    throw new Error("Workflow นี้เพิ่มสต๊อกเมื่อปิดใบรับของ ไม่ต้องรับสินค้าที่ใบรับรองแทนใบเสร็จ");
  }
  if (!receivedDate) throw new Error("ระบุวันที่รับสินค้า");

  if (currentStatus === "received") {
    // A repeat receive call (retry, double-clicked "receive" button) is a
    // true no-op, the same way completeExpenseRequest/completeSubstituteReceipt
    // treat a repeat completion: stockReceipt.receivedAt/receivedBy is the
    // audit record of who received the goods and when, and native "received"
    // is what the workflow layer treats as completing this step, so a retry
    // must not rewrite that stamp, append to statusHistory, or throw. It also
    // must not create a second set of inventory movements — the existing
    // movements for this receipt (created on the first, real receive) are
    // returned unchanged rather than re-derived from payload.lines.
    return {
      receiptNo: payload.receiptNo,
      status: payload.status,
      folderPath: payload.folderPath,
      pdfFiles: await listSubstituteReceiptPdfFiles(rootDir, payload.folderPath, payload.receiptNo),
      stockMovements: inventoryCloudRepository
        ? await inventoryCloudRepository.listStockMovementsByReference("substitute_receipt", receiptNo)
        : listStockMovementsByReference(rootDir, "substitute_receipt", receiptNo),
    };
  }

  // First (and only legitimate) receive for this receipt. Guard against
  // creating a duplicate movement set even here, in case movements already
  // exist for this reference out of band.
  let stockMovements = inventoryCloudRepository
    ? await inventoryCloudRepository.listStockMovementsByReference("substitute_receipt", receiptNo)
    : listStockMovementsByReference(rootDir, "substitute_receipt", receiptNo);
  if (!stockMovements.length) {
    stockMovements = await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
      await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
      if (inventoryCloudRepository) {
        return inventoryCloudRepository.applyStockMovements((payload.lines || []).map((line, index) => ({
          stockSkuId: line.stockSkuId,
          movementType: "purchase_in",
          movementDate: receivedDate,
          quantity: line.quantity,
          unitCost: line.unitCost,
          referenceType: "substitute_receipt",
          referenceNo: payload.receiptNo,
          note: line.description,
          idempotencyKey: `substitute_receipt:${payload.receiptNo}:${index}`,
        })));
      }
      return (payload.lines || []).map((line) => createPurchaseInMovement(rootDir, {
        stockSkuId: line.stockSkuId,
        movementDate: receivedDate,
        quantity: line.quantity,
        unitCost: line.unitCost,
        referenceType: "substitute_receipt",
        referenceNo: payload.receiptNo,
        note: line.description,
      }));
    });
  }

  const receivedAt = now();
  appendSubstituteReceiptStatus(payload, "received", "received stock", receivedBy, () => receivedAt);
  payload.stockReceipt = {
    receivedAt,
    receivedDate,
    receivedBy,
    movementIds: stockMovements.map((movement) => movement.id),
  };
  await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
  const { pdfFiles } = await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
    await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
    return writeSubmittedSubstituteReceiptFiles(rootDir, payload);
  });

  return {
    receiptNo: payload.receiptNo,
    status: payload.status,
    folderPath: payload.folderPath,
    pdfFiles,
    stockMovements,
  };
}

async function completeExpenseRequest({
  rootDir,
  requestNo,
  completedBy = "",
  now = () => new Date().toISOString(),
}) {
  const request = await getSubmittedExpenseRequest(rootDir, requestNo);
  await assertWorkflowMutationAllowed(rootDir, request.payload?.transactionNo);
  const payload = {
    ...request.payload,
    folderPath: request.folderPath,
  };
  const currentStatus = normalizeExpenseRequestStatus(payload.status || "submitted");

  if (currentStatus === "completed") {
    // A repeat completion call (retry, double-click, replayed request) is a no-op:
    // completedAt/completedBy are the audit record of who closed the document and
    // when, so they must not be overwritten, and no duplicate history entry is added.
    return {
      requestNo: payload.requestNo,
      status: payload.status,
      completedAt: payload.completedAt,
      completedBy: payload.completedBy,
      folderPath: payload.folderPath,
      pdfFiles: await listPdfFiles(rootDir, payload.folderPath),
    };
  }

  const completedAt = now();
  appendExpenseRequestStatus(payload, "completed", "completed", completedBy, () => completedAt);
  payload.completedAt = completedAt;
  payload.completedBy = completedBy || "";
  await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
  const { pdfFiles } = await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
    await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
    return writeSubmittedExpenseRequestFiles(rootDir, payload);
  });

  return {
    requestNo: payload.requestNo,
    status: payload.status,
    completedAt: payload.completedAt,
    completedBy: payload.completedBy,
    folderPath: payload.folderPath,
    pdfFiles,
  };
}

async function completeSubstituteReceipt({
  rootDir,
  receiptNo,
  completedBy = "",
  now = () => new Date().toISOString(),
}) {
  const receipt = await getSubmittedSubstituteReceipt(rootDir, receiptNo);
  await assertWorkflowMutationAllowed(rootDir, receipt.payload?.transactionNo);
  const payload = {
    ...receipt.payload,
    folderPath: receipt.folderPath,
  };
  const currentStatus = normalizeSubstituteReceiptStatus(payload.status || "pending_approval");

  if (currentStatus === "completed") {
    // A repeat completion call (retry, double-click, replayed request) is a no-op:
    // completedAt/completedBy are the audit record of who closed the document and
    // when, so they must not be overwritten, and no duplicate history entry is added.
    return {
      receiptNo: payload.receiptNo,
      status: payload.status,
      completedAt: payload.completedAt,
      completedBy: payload.completedBy,
      folderPath: payload.folderPath,
      pdfFiles: await listSubstituteReceiptPdfFiles(rootDir, payload.folderPath, payload.receiptNo),
    };
  }

  if ((payload.receiptType || "stock_purchase") === "stock_purchase" && currentStatus === "approved"
    && !await workflowReceivesStockAtGoodsReceipt(rootDir, payload.transactionNo)) {
    throw new Error("ซื้อสต๊อกต้องรับสินค้าเข้าคลังก่อนเสร็จสิ้นเอกสาร");
  }

  const completedAt = now();
  appendSubstituteReceiptStatus(payload, "completed", "completed", completedBy, () => completedAt);
  payload.completedAt = completedAt;
  payload.completedBy = completedBy || "";
  await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
  const { pdfFiles } = await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
    await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
    return writeSubmittedSubstituteReceiptFiles(rootDir, payload);
  });

  return {
    receiptNo: payload.receiptNo,
    status: payload.status,
    completedAt: payload.completedAt,
    completedBy: payload.completedBy,
    folderPath: payload.folderPath,
    pdfFiles,
  };
}

async function writeWorkflowDocumentFiles(rootDir, payload, { beforeCommit } = {}) {
  const absoluteFolderPath = path.join(rootDir, payload.folderPath);
  const dataDir = path.join(absoluteFolderPath, "data");
  const workingMdDir = path.join(absoluteFolderPath, "working-md");
  const pdfDir = path.join(absoluteFolderPath, "pdf");

  await mkdir(dataDir, { recursive: true });
  await mkdir(workingMdDir, { recursive: true });
  await mkdir(pdfDir, { recursive: true });

  // Last chance to refuse before the commit write below. Callers (see
  // saveWorkflowDocument) pass a hook that re-reads the on-disk status: the
  // three mkdir calls above are each an awaited event-loop yield a concurrent
  // .../complete request can land in, so the check that decides whether this
  // write may proceed must run *after* them, immediately before the commit —
  // otherwise a completion landing during those mkdirs would still get
  // silently reverted by this write.
  if (beforeCommit) {
    await beforeCommit();
  }

  const dataPath = path.join(dataDir, "workflow-document.json");
  await writeFile(dataPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  // Single write-through choke point for all five lightweight document
  // kinds: saveWorkflowDocument (create/edit) and completeWorkflowDocument
  // both funnel their commit through this function, so indexing here once
  // keeps the `documents` index current for all of them without duplicating
  // this call at each caller.
  indexDocument(rootDir, {
    documentKind: payload.documentKind,
    documentNo: payload.documentNo,
    accountingMonth: payload.accountingMonth,
    status: payload.status,
    folderPath: payload.folderPath,
    transactionNo: payload.transactionNo,
    workflowTemplateId: payload.workflowTemplateId,
    workflowStepId: payload.workflowStepId,
    createdAt: payload.createdAt,
    updatedAt: payload.updatedAt,
  });
  await writeFile(path.join(workingMdDir, "workflow-document.md"), formatWorkflowDocumentMarkdown(payload), "utf8");

  await generateWorkflowDocumentPdf({
    payloadPath: dataPath,
    outputDir: pdfDir,
  });
  const annexes = await readyAnnexes(rootDir, payload);
  const packetPath = path.join(pdfDir, WORKFLOW_AUDIT_PACKET_PDF_FILE_NAME);
  // Files that were moved to another document leave no packet behind.
  if (!annexes.length) await rm(packetPath, { force: true });
  else {
    await generateWorkflowAuditPacketPdf({
      payloadPath: dataPath,
      formPath: path.join(pdfDir, `01_${payload.documentKind}.pdf`),
      rawDir: path.join(absoluteFolderPath, "raw"),
      annexes,
      outputPath: packetPath,
    });
  }
  // Same shape unification as writeSubmittedExpenseRequestFiles/
  // writeSubmittedSubstituteReceiptFiles above: completeWorkflowDocument's
  // idempotent repeat-completion branch already hands back the
  // {name, path, absolutePath, url} shape via listWorkflowDocumentPdfFiles,
  // so the first-time completion (and the initial save, via saveWorkflowDocument)
  // must match it rather than handing back generateWorkflowDocumentPdf's raw
  // {size, pageCount, ...} shape with no url at all.
  const pdfFiles = await listWorkflowDocumentPdfFiles(rootDir, payload.folderPath, payload.documentKind, payload.documentNo);

  return { absoluteFolderPath, pdfFiles };
}

function normalizeWorkflowCompanySettings(company = {}) {
  return {
    legalName: String(company.legalName ?? "").trim(),
    taxId: String(company.taxId ?? "").trim(),
    branch: String(company.branch ?? "").trim(),
    address: String(company.address ?? "").trim(),
  };
}

function stockCostCompanyIsLocked(payload) {
  return payload?.stockCostSettlement === true && ["approved", "completed"].includes(payload.status);
}

// Older lightweight documents were generated before company settings became
// server-owned, so their stored payload/PDF can still contain the fallback tax
// ID text. Refresh the artifact lazily when its PDF is opened; this also makes
// a company-settings change take effect for existing documents without asking
// the user to edit and resave every document one by one.
// An approved stock-cost voucher keeps the buyer details it was approved with.
async function refreshWorkflowDocumentCompanySettings({ rootDir, documentKind, documentNo, companySettingsResolver }) {
  return withWorkflowDocumentMutation(rootDir, documentKind, documentNo, async () => {
    const record = await getWorkflowDocument(rootDir, documentKind, documentNo);
    if (!record) throw new Error("ไม่พบเอกสาร");

    const company = await workflowDocumentPdfRefresh(rootDir, record.payload, companySettingsResolver);
    if (!company) return record;

    const payload = {
      ...record.payload,
      folderPath: record.folderPath,
      company,
      pdfVersion: WORKFLOW_DOCUMENT_PDF_VERSION,
    };
    await withWorkflowMutationGate(rootDir, payload.transactionNo, () => writeWorkflowDocumentFiles(rootDir, payload));
    return getWorkflowDocument(rootDir, documentKind, documentNo);
  });
}

// The company to draw a stored document's PDF with, or null when its PDF is current.
async function workflowDocumentPdfRefresh(rootDir, payload = {}, companySettingsResolver) {
  const currentVersion = payload.pdfVersion === WORKFLOW_DOCUMENT_PDF_VERSION;
  if (stockCostCompanyIsLocked(payload)) return currentVersion ? null : payload.company || {};
  const company = normalizeWorkflowCompanySettings(typeof companySettingsResolver === "function" ? await companySettingsResolver() : await getCompanySettings(rootDir));
  return currentVersion && JSON.stringify(normalizeWorkflowCompanySettings(payload.company)) === JSON.stringify(company) ? null : company;
}

async function buildWorkflowDocumentRecord(rootDir, folderPath) {
  const absolutePath = path.join(rootDir, folderPath, "data", "workflow-document.json");
  const payload = JSON.parse(await readFile(absolutePath, "utf8"));

  return {
    documentKind: payload.documentKind,
    documentNo: payload.documentNo,
    status: payload.status,
    statusLabel: payload.statusLabel || WORKFLOW_DOCUMENT_STATUS_LABELS[payload.status] || payload.status,
    title: payload.title || "",
    transactionNo: payload.transactionNo || "",
    workflowTemplateId: payload.workflowTemplateId || "",
    workflowStepId: payload.workflowStepId || "",
    folderPath: payload.folderPath || folderPath,
    absoluteFolderPath: path.join(rootDir, folderPath),
    updatedAt: payload.updatedAt || payload.createdAt || "",
    payload,
  };
}

// Reads the documents index instead of walking documents/ recursively --
// see findSubmittedExpenseRequests above. Every filter listWorkflowDocuments
// accepts (documentKind, transactionNo, workflowTemplateId, workflowStepId,
// status) maps directly onto an indexed column, so filtering happens in SQL
// rather than "list everything, then filter in JS" -- the whole point of
// findLightweightWorkflowDocuments(rootDir, transactionNo) (a hot path on
// every workflow-transaction page load) is exactly this transactionNo
// pushdown, so it no longer has to look at any lightweight document outside
// the one transaction it cares about.
async function listWorkflowDocuments(rootDir, filters = {}) {
  const rows = withDocumentIndexDatabase(rootDir, (db) => queryDocumentIndexRows(db, {
    documentKind: filters.documentKind || undefined,
    documentKinds: filters.documentKind ? undefined : LIGHTWEIGHT_DOCUMENT_KINDS,
    transactionNo: filters.transactionNo || undefined,
    workflowTemplateId: filters.workflowTemplateId || undefined,
    workflowStepId: filters.workflowStepId || undefined,
    status: filters.status || undefined,
    accountingMonth: filters.accountingMonth || undefined,
  }));

  const records = [];
  for (const row of rows) {
    try {
      records.push(await buildWorkflowDocumentRecord(rootDir, row.folderPath));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(row.documentNo, row.folderPath);
    }
  }

  return records.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

// Stored payloads of whole kinds, without listing each document's files.
async function listDocumentPayloads(rootDir, documentKinds) {
  const rows = withDocumentIndexDatabase(rootDir, (db) => queryDocumentIndexRows(db, { documentKinds }));
  const records = [];
  for (const row of rows) {
    const fileName = { expense_request: "submission.json", substitute_receipt: "substitute-receipt.json" }[row.documentKind] || "workflow-document.json";
    try {
      records.push({ documentNo: row.documentNo, ...JSON.parse(await readFile(path.join(rootDir, row.folderPath, "data", fileName), "utf8")), documentKind: row.documentKind });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(row.documentNo, row.folderPath);
    }
  }
  return records;
}

const WORKFLOW_DOCUMENT_LIST_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const WORKFLOW_TRANSACTION_NO_PATTERN = /^TXN-\d{4}-(0[1-9]|1[0-2])-\d{4}$/;
const WORKFLOW_REFERENCE_ID_MAX_LENGTH = 200;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

// Validates every query parameter GET /api/workflow-documents accepts before
// any of it reaches the documents index. Each value is only ever handed to
// queryDocumentIndexRows as a bound parameter anyway; this makes an
// unrecognised value a Thai 400 instead of a silent empty list (and, for
// documentKind, stops a caller from pointing this lightweight-document route
// at expense_request/substitute_receipt rows, which have no
// workflow-document.json to read). "all" is the list page's "no status
// filter" option. Template/step ids are free-form (saveWorkflowTemplate takes
// any string), so they are only bounded, never pattern-matched.
function parseWorkflowDocumentListFilters(searchParams) {
  const read = (name) => String(searchParams?.get?.(name) ?? "");

  const documentKind = read("documentKind");
  if (documentKind && !LIGHTWEIGHT_DOCUMENT_KINDS.includes(documentKind)) {
    throw new Error("ประเภทเอกสารไม่ถูกต้อง");
  }

  const accountingMonth = read("accountingMonth");
  if (accountingMonth && !WORKFLOW_DOCUMENT_LIST_MONTH_PATTERN.test(accountingMonth)) {
    throw new Error("เดือนบัญชีไม่ถูกต้อง (ใช้รูปแบบ YYYY-MM)");
  }

  const requestedStatus = read("status");
  const status = requestedStatus === "all" ? "" : requestedStatus;
  if (status && !Object.prototype.hasOwnProperty.call(WORKFLOW_DOCUMENT_STATUS_LABELS, status)) {
    throw new Error("สถานะเอกสารไม่ถูกต้อง");
  }

  const transactionNo = read("transactionNo");
  if (transactionNo && !WORKFLOW_TRANSACTION_NO_PATTERN.test(transactionNo)) {
    throw new Error("เลขที่ธุรกรรมไม่ถูกต้อง");
  }

  const readReferenceId = (name, message) => {
    const value = read(name);
    if (value.length > WORKFLOW_REFERENCE_ID_MAX_LENGTH || CONTROL_CHARACTER_PATTERN.test(value)) {
      throw new Error(message);
    }
    return value;
  };

  return {
    documentKind,
    accountingMonth,
    status,
    transactionNo,
    workflowTemplateId: readReferenceId("workflowTemplateId", "รหัส Workflow Template ไม่ถูกต้อง"),
    workflowStepId: readReferenceId("workflowStepId", "รหัสขั้นตอน Workflow ไม่ถูกต้อง"),
  };
}

function omitAbsolutePathFromListedFile(file) {
  if (!file || typeof file !== "object") return file;
  const { absolutePath, ...rest } = file;
  return rest;
}

// One row per document for the /workflow-documents list page (GET
// /api/workflow-documents). On top of listWorkflowDocuments' record it
// surfaces the columns the page shows (date, payee, total, month) and the
// document's PDF/raw files -- every url built by buildWorkflowDocumentFileUrl,
// i.e. served only through the guarded getWorkflowDocumentFile route. The
// server's filesystem paths (the record's absoluteFolderPath and each file's
// absolutePath) are stripped here, before the response is ever built.
async function listWorkflowDocumentSummaries(rootDir, filters = {}) {
  const records = await listWorkflowDocuments(rootDir, filters);

  return Promise.all(records.map(async (record) => {
    const { absoluteFolderPath, ...rest } = record;
    const payload = record.payload || {};
    const [pdfFiles, rawFiles, driveSync] = await Promise.all([
      listWorkflowDocumentPdfFiles(rootDir, record.folderPath, record.documentKind, record.documentNo),
      listWorkflowDocumentRawFiles(rootDir, record.folderPath, record.documentKind, record.documentNo),
      readDriveSyncMetadataForListing(rootDir, record),
    ]);

    return {
      ...rest,
      documentKindLabel: payload.documentKindLabel || record.documentKind,
      accountingMonth: payload.accountingMonth || "",
      documentDate: payload.documentDate || "",
      requesterName: payload.requesterName || "",
      payeeName: payload.payeeName || "",
      totalAmount: payload.totals?.grossAmount || "",
      pdfFiles: pdfFiles.map(omitAbsolutePathFromListedFile),
      rawFiles: rawFiles.map(omitAbsolutePathFromListedFile),
      // The document's own Drive sync state (data/drive-sync.json, written by
      // syncWorkflowDocumentToDrive), for the row's status badge and button.
      // syncError is the Thai reason, so a failure is still explained after
      // the page is reloaded.
      syncStatus: driveSync?.syncStatus || "not_synced",
      driveFolderUrl: driveSync?.driveFolderUrl || "",
      drivePath: driveSync?.drivePath || "",
      syncedAt: driveSync?.syncedAt || "",
      syncError: driveSync?.syncStatus === "sync_failed" ? describeDriveSyncError(driveSync.error) : "",
    };
  }));
}

// One unreadable (hand-edited, truncated) drive-sync.json must not take the
// whole list page down with it: it degrades to "not synced" for that one row
// and is logged, the same "degrade, don't crash" contract
// readExpenseRequestChildDocument uses.
async function readDriveSyncMetadataForListing(rootDir, record) {
  try {
    return await readDriveSyncMetadata(rootDir, record.folderPath);
  } catch (error) {
    console.error(`ไม่สามารถอ่านสถานะซิงก์ Google Drive ของ ${record.documentNo} ได้: ${error.message}`);
    return null;
  }
}

async function getWorkflowDocument(rootDir, documentKind, documentNo) {
  if (!documentKind || !documentNo) return null;

  const row = withDocumentIndexDatabase(rootDir, (db) => getDocumentIndexRowByNumber(db, documentKind, documentNo));
  if (row) {
    try {
      return await buildWorkflowDocumentRecord(rootDir, row.folderPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(documentNo, row.folderPath);
    }
  }

  for (const folderPath of await walkDocumentsForFolderPaths(rootDir, "workflow-document.json")) {
    try {
      const candidate = await buildWorkflowDocumentRecord(rootDir, folderPath);
      if (candidate.documentKind === documentKind && candidate.documentNo === documentNo) return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  return null;
}

async function getWorkflowDocumentFiles(rootDir, documentKind, documentNo) {
  const record = await getWorkflowDocument(rootDir, documentKind, documentNo);
  if (!record) return null;
  const [pdfFiles, rawFiles] = await Promise.all([
    listWorkflowDocumentPdfFiles(rootDir, record.folderPath, documentKind, documentNo),
    listWorkflowDocumentRawFiles(rootDir, record.folderPath, documentKind, documentNo),
  ]);
  return { pdfFiles, rawFiles };
}

// Defense-in-depth path containment: resolves targetPath and refuses it unless
// it is baseDir itself or strictly inside it. Exported so this guard can be
// unit-tested directly, independent of whatever upstream sanitization
// currently prevents a hostile path from reaching it in practice — the whole
// point of "defense in depth" is that it must still hold if that sanitization
// ever regresses.
function assertPathWithinDirectory(baseDir, targetPath, message) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new Error(message);
  }
  return resolvedTarget;
}

// Thrown by saveWorkflowDocument's assertNotCompletedOnDisk guard below. Kept
// as a shared constant so saveWorkflowDocument can recognize *this specific*
// refusal (as opposed to, say, a PDF-generation failure) when deciding whether
// a failed attempt needs to clean up raw files it just wrote.
const WORKFLOW_DOCUMENT_COMPLETED_GUARD_MESSAGE = "ไม่สามารถแก้ไขเอกสารที่เสร็จสิ้นแล้วได้";
const WORKFLOW_DOCUMENT_STALE_GUARD_MESSAGE = "เอกสารถูกเปลี่ยนสถานะแล้ว กรุณาลองใหม่";

function stockCostVoucherSignatureContext(payload) {
  return canonicalHash([
    payload.documentNo, payload.accountingMonth, payload.documentDate, payload.paymentDate,
    payload.company, payload.title, payload.businessPurpose, payload.requesterName,
    payload.payeeName, payload.vendorSnapshot?.taxId, payload.vendorSnapshot?.address,
    payload.lines, payload.totals,
  ]);
}

async function assertStockCostEvidenceAvailable(rootDir, payload) {
  const rawDir = path.join(rootDir, payload.folderPath, "raw");
  for (const [key, label] of Object.entries(STOCK_COST_EVIDENCE)) {
    const file = payload.evidenceFiles[key].findLast((entry) => entry.storedName && entry.size > 0);
    const filePath = assertPathWithinDirectory(rawDir, path.join(rawDir, file.storedName), "ชื่อไฟล์แนบไม่ถูกต้อง");
    const info = await stat(filePath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!info?.isFile() || info.size !== file.size) throw new Error(`เปิดไฟล์${label}ไม่ได้ กรุณาแนบใหม่`);
  }
}

async function saveWorkflowDocumentUnlocked({ rootDir, payload, uploads = [], removedEvidenceFiles = [], existingPayload = null, vendorResolver, signing }) {
  if (!LIGHTWEIGHT_DOCUMENT_KINDS.includes(payload.documentKind)) {
    throw new Error(`Invalid workflow document kind: ${payload.documentKind}`);
  }

  // Re-reads the stored status from disk and refuses if it has become
  // "completed". Called twice: once up front, before any raw evidence file is
  // written (so a save that is already doomed never leaves an orphaned file
  // behind, and the common case fails fast and cheaply); and again as the
  // beforeCommit hook passed to writeWorkflowDocumentFiles, immediately before
  // the actual JSON commit write, to close the TOCTOU window a concurrent
  // .../complete request could otherwise land in during the mkdir calls that
  // precede that commit. The route's own early check (in local-server.mjs)
  // stays too, for a fast, clear error before this function is even called.
  const sourceStatus = payload.status || "draft";
  await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
  const assertCurrentStatusOnDisk = async () => {
    if (!payload.documentNo) return;
    const currentOnDisk = await getWorkflowDocument(rootDir, payload.documentKind, payload.documentNo);
    if (currentOnDisk?.status === "completed") {
      throw new Error(WORKFLOW_DOCUMENT_COMPLETED_GUARD_MESSAGE);
    }
    if (currentOnDisk && (currentOnDisk.payload.status || "draft") !== sourceStatus) {
      throw new Error(WORKFLOW_DOCUMENT_STALE_GUARD_MESSAGE);
    }
  };

  await assertCurrentStatusOnDisk();

  const { evidenceFiles: existingEvidenceFiles, removedEvidence } = removeSavedEvidence({ stored: existingPayload || {}, evidenceFiles: payload.evidenceFiles ?? {}, names: removedEvidenceFiles, status: sourceStatus });
  // Count against the same sanitized slug buildWorkflowDocumentRawFileName uses
  // to name the stored file, so raw evidenceKeys that collapse onto the same
  // slug (e.g. "a.b" and "ab" both sanitize to "ab") share one counter instead
  // of each starting at 0 and clobbering the same path — see prepareUploadRecords.
  const preparedUploads = prepareUploadRecords(uploads, evidenceWithRemoved(existingEvidenceFiles, removedEvidence), buildWorkflowDocumentRawFileName, sanitizeEvidenceKey);
  const evidenceFiles = mergeEvidenceFiles(existingEvidenceFiles, preparedUploads.evidenceFiles);
  const rawFiles = flattenEvidenceFiles(evidenceFiles).map((file) => file.storedName);

  const vendorPayload = await prepareDocumentVendorPayload(rootDir, payload, existingPayload || {}, { vendorResolver });
  const finalPayload = {
    ...vendorPayload,
    ...(payload.stockCostSettlement ? {
      vendorSnapshot: {
        ...vendorPayload.vendorSnapshot,
        taxId: payload.vendorSnapshot.taxId,
        address: payload.vendorSnapshot.address,
      },
    } : {}),
    evidenceFiles,
    rawFiles: rawFiles.length || removedEvidence.length ? rawFiles : payload.rawFiles ?? [],
  };
  setRemovedEvidence(finalPayload, removedEvidence);
  setSignerNames(finalPayload, { strict: false });
  const warnings = existingPayload && sourceStatus === "pending_approval"
    ? await stampSubmission({ rootDir, payload: finalPayload, before: existingPayload, documentKind: finalPayload.documentKind, now: new Date().toISOString(), signing }) : [];

  // Defense in depth: folderPath is meant to be server-derived (fresh for a new
  // document, carried forward from the stored record for an edit — see
  // handleWorkflowDocumentSubmission), but a future bug in either path must not
  // turn into a write primitive outside rootDir. Re-resolve and contain it here,
  // the same way the read side already contains file lookups.
  const absoluteFolderPath = assertPathWithinDirectory(
    rootDir,
    path.join(rootDir, finalPayload.folderPath || ""),
    "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง",
  );

  if (finalPayload.stockCostSettlement) {
    const signedUpload = preparedUploads.evidenceFiles.signedVoucher?.some((file) => file.size > 0);
    const context = stockCostVoucherSignatureContext(finalPayload);
    if (signedUpload && (existingPayload?.status !== "approved" || !existingPayload.paymentDate
      || stockCostVoucherSignatureContext(existingPayload) !== context)) {
      throw new Error("บันทึกใบสำคัญจ่ายที่อนุมัติแล้วพร้อมวันที่โอนก่อนอัปโหลดฉบับลงชื่อ");
    }
    finalPayload.stockCostSignedContext = signedUpload ? context : (existingPayload?.stockCostSignedContext || "");
  }

  const rawDir = path.join(absoluteFolderPath, "raw");
  await mkdir(rawDir, { recursive: true });

  const writtenRawPaths = [];
  for (const write of preparedUploads.writes) {
    const targetPath = assertPathWithinDirectory(
      rawDir,
      path.join(rawDir, write.fileRecord.storedName),
      "ชื่อไฟล์แนบไม่ถูกต้อง",
    );
    await writeFile(targetPath, write.buffer);
    writtenRawPaths.push(targetPath);
  }

  let pdfFiles;
  try {
    ({ pdfFiles } = await withWorkflowMutationGate(rootDir, finalPayload.transactionNo, async () => {
      await assertWorkflowMutationAllowed(rootDir, finalPayload.transactionNo);
      const written = await writeWorkflowDocumentFiles(rootDir, finalPayload, { beforeCommit: assertCurrentStatusOnDisk });
      await deleteRemovedEvidence(rawDir, removedEvidence);
      return written;
    }));
  } catch (error) {
    // Only the completed-guard refusal (not, say, a PDF-generation failure —
    // which happens *after* the JSON commit succeeds, so the raw files it
    // references are no longer orphans) means this attempt's raw files were
    // never committed to anything. Clean those up so a refused save — including
    // a naive client retry — never leaves an unreferenced file behind.
    if ([WORKFLOW_DOCUMENT_COMPLETED_GUARD_MESSAGE, WORKFLOW_DOCUMENT_STALE_GUARD_MESSAGE].includes(error.message) && writtenRawPaths.length) {
      await Promise.all(writtenRawPaths.map((targetPath) => rm(targetPath, { force: true }).catch(() => {})));
    }
    throw error;
  }

  return {
    payload: finalPayload,
    documentKind: finalPayload.documentKind,
    documentNo: finalPayload.documentNo,
    status: finalPayload.status,
    folderPath: finalPayload.folderPath,
    absoluteFolderPath,
    pdfFiles,
    rawFiles,
    ...(warnings.length && { warnings }),
  };
}

async function saveWorkflowDocument({ rootDir, payload, uploads = [], removedEvidenceFiles = [], vendorResolver, signing }) {
  // Existing records share the same local-process queue as lifecycle actions.
  // New records have no server document number until their allocator-backed save.
  if (!payload.documentNo) return saveWorkflowDocumentUnlocked({ rootDir, payload, uploads, removedEvidenceFiles, vendorResolver });
  return withWorkflowDocumentMutation(rootDir, payload.documentKind, payload.documentNo, async () => {
    const record = await getWorkflowDocument(rootDir, payload.documentKind, payload.documentNo);
    if (!record) return saveWorkflowDocumentUnlocked({ rootDir, payload, uploads, removedEvidenceFiles, vendorResolver });
    const stored = record.payload || {};
    const storedStatus = stored.status || "draft";
    if (storedStatus === "completed") throw new Error(WORKFLOW_DOCUMENT_COMPLETED_GUARD_MESSAGE);
    if ((payload.status || "draft") !== storedStatus) throw new Error(WORKFLOW_DOCUMENT_STALE_GUARD_MESSAGE);
    if (stored.stockCostSettlement && !payload.stockCostSettlement) {
      throw new Error("ใบสำคัญจ่ายนี้ใช้การชำระค่าสต๊อกเดิมแล้ว กรุณาเปิดเอกสารใหม่ก่อนบันทึก");
    }
    // Reload these server-owned fields only after acquiring the queue. In
    // particular, evidenceFiles must come from the preceding queued save so
    // simultaneous uploads allocate distinct suffixes instead of clobbering.
    const authoritativePayload = {
      ...payload,
      documentKind: record.documentKind,
      documentNo: record.documentNo,
      folderPath: record.folderPath,
      ...(stockCostCompanyIsLocked(stored) ? { company: stored.company } : {}),
      status: storedStatus,
      statusLabel: stored.statusLabel || WORKFLOW_DOCUMENT_STATUS_LABELS[storedStatus],
      statusHistory: stored.statusHistory ?? [],
      submittedAt: stored.submittedAt ?? "",
      submittedBy: stored.submittedBy ?? "",
      approvedAt: stored.approvedAt ?? "",
      approvedBy: stored.approvedBy ?? "",
      approverSnapshot: stored.approverSnapshot,
      ...(stored.signers && { signers: stored.signers }),
      // The name that was typed for this document is part of what was approved.
      ...(!["draft", "pending_approval"].includes(storedStatus) && { signerNames: stored.signerNames }),
      ...(stored.setRef && { setRef: stored.setRef }),
      ...(stored.payeeAccount && { payeeAccount: stored.payeeAccount }),
      completedAt: stored.completedAt ?? "",
      completedBy: stored.completedBy ?? "",
      createdAt: stored.createdAt ?? "",
      evidenceFiles: stored.evidenceFiles ?? {},
      rawFiles: stored.rawFiles ?? [],
      transactionNo: stored.transactionNo ?? "",
      workflowTemplateId: stored.workflowTemplateId ?? "",
      workflowStepId: stored.workflowStepId ?? "",
      ownerUserId: stored.ownerUserId ?? "",
      vendorId: Object.prototype.hasOwnProperty.call(payload, "vendorId") ? payload.vendorId : (stored.vendorId ?? ""),
      vendorSnapshot: Object.prototype.hasOwnProperty.call(payload, "vendorSnapshot") ? payload.vendorSnapshot : (stored.vendorSnapshot ?? {}),
    };
    return saveWorkflowDocumentUnlocked({ rootDir, payload: authoritativePayload, uploads, removedEvidenceFiles, existingPayload: stored, vendorResolver, signing });
  });
}

// True when completing this goods receipt adds stock. Throws rather than answer
// "no" on doubt: closing it without adding the goods would lose them silently.
async function goodsReceiptReceivesStock(rootDir, payload) {
  if (payload.documentKind !== "goods_receipt" || !payload.transactionNo) return false;
  const transaction = await getWorkflowTransaction(rootDir, payload.transactionNo);
  if (!transaction) throw new Error("ไม่พบธุรกรรมของใบรับของ กรุณาเปิดจากหน้า Workflow แล้วลองใหม่");
  const step = stockReceivingStep(transaction);
  if (!step) return false;
  if (payload.workflowStepId !== step.stepId) {
    throw new Error("ใบรับของนี้ไม่ได้ผูกกับขั้นตอนรับสินค้าของ Workflow กรุณาเปิดจากหน้า Workflow");
  }
  return true;
}

// The caller holds the workflow mutation gate, so a cancellation or another
// goods receipt of the same workflow cannot run between these checks and the
// stock posting.
async function receiveGoodsReceiptStock({ rootDir, payload, inventoryCloudRepository = null }) {
  const { documentNo, transactionNo, workflowStepId, receivedDate } = payload;
  const listMovements = async (referenceNo) => (inventoryCloudRepository
    ? await inventoryCloudRepository.listStockMovementsByReference("goods_receipt", referenceNo)
    : listStockMovementsByReference(rootDir, "goods_receipt", referenceNo))
    .filter((movement) => movement.movementType === "purchase_in");

  const siblings = (await findWorkflowChildDocuments(rootDir, transactionNo))
    .filter((child) => child.documentKind === "goods_receipt" && child.documentNo !== documentNo);
  for (const sibling of siblings) {
    if (sibling.status === "completed" || (await listMovements(sibling.documentNo)).length) {
      throw new Error(`Workflow นี้รับสินค้าเข้าคลังด้วยใบรับของ ${sibling.documentNo} แล้ว`);
    }
  }

  const lines = goodsReceiptStockLines(payload).map((line) => ({ ...line, movementDate: receivedDate }));
  const signature = (items) => JSON.stringify(items.map((item) => [
    Number(item.stockSkuId), Number(item.quantity), Math.round(Number(item.unitCost) * 100), item.movementDate,
  ].join("|")).sort());
  // An earlier attempt can have added the stock and then failed to save the
  // document. Adopt those movements only when they are exactly these goods.
  let movements = await listMovements(documentNo);
  if (!movements.length) {
    movements = inventoryCloudRepository
      ? await inventoryCloudRepository.applyStockMovements(lines.map((line, index) => ({
        ...line,
        movementType: "purchase_in",
        referenceType: "goods_receipt",
        referenceNo: documentNo,
        // Keyed by the workflow step, not the document, so that two instances
        // completing two goods receipts of one step cannot both add stock.
        idempotencyKey: `goods_receipt:${transactionNo}:${workflowStepId}:${index}`,
      })))
      : createPurchaseInMovementsForReference(rootDir, { referenceType: "goods_receipt", referenceNo: documentNo, lines });
  }
  if (signature(movements) !== signature(lines)) {
    throw new Error("สต๊อกที่เคยรับด้วยใบรับของนี้ไม่ตรงกับรายการปัจจุบัน ระบบยังไม่ปิดเอกสารและไม่เพิ่มสต๊อกซ้ำ กรุณาแก้รายการให้ตรงกับที่รับไว้ หรือยกเลิก Workflow");
  }
  return movements;
}

async function transitionWorkflowDocument({ stockPayment, rootDir, documentKind, documentNo, targetStatus, stampAt, stampBy, actor = "", historyNote, reason = "", audit = {}, now, inventoryCloudRepository = null, approverSnapshot = null, signing }) {
  return withWorkflowDocumentMutation(rootDir, documentKind, documentNo, async () => {
    const record = await getWorkflowDocument(rootDir, documentKind, documentNo);
    if (!record) throw new Error("ไม่พบเอกสาร");
    const payload = { ...record.payload, folderPath: record.folderPath };
    await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
    const sourceStatus = payload.status || "draft";
    if (sourceStatus === targetStatus) {
      return workflowDocumentTransitionResult(payload, await listWorkflowDocumentPdfFiles(rootDir, payload.folderPath, payload.documentKind, payload.documentNo));
    }
    assertDocumentTransition(documentKind, sourceStatus, targetStatus);
    if (targetStatus === "completed") {
      if(stockPayment && documentKind==="payment_voucher") Object.assign(payload,stockPayment);
      assertPayerNamed({ ...payload, documentKind });
      // The voucher of a monthly set is closed by its transfer slip, never by hand.
      if (documentKind === "payment_voucher" && payload.setRef && !payload.transferProof)
        throw createStateError("TRANSFER_SLIP_REQUIRED", "ใบสำคัญจ่ายของชุดหลายบิลต้องปิดด้วยสลิปโอนเงินผ่าน MCP รายจ่าย", 409);
      const errors = validateStockCostCompletion(payload);
      if (errors.length) throw new Error(errors.join("\n"));
      if (payload.stockCostSettlement) {
        if (payload.stockCostSignedContext !== stockCostVoucherSignatureContext(payload)) {
          throw new Error("ข้อมูลใบสำคัญจ่ายเปลี่ยนหลังแนบหลักฐาน กรุณาแนบใบสำคัญจ่ายฉบับลงชื่อใหม่");
        }
        await assertStockCostEvidenceAvailable(rootDir, payload);
      }
    }
    const receivesStock = targetStatus !== "draft" && await goodsReceiptReceivesStock(rootDir, payload);
    if (receivesStock) {
      const errors = validateGoodsReceiptStock(payload);
      if (errors.length) throw new Error(errors.join("\n"));
    }
    const changedAt = now();
    payload.status = targetStatus;
    payload.statusLabel = WORKFLOW_DOCUMENT_STATUS_LABELS[targetStatus];
    payload[stampAt] = changedAt;
    payload[stampBy] = actor || "";
    if (targetStatus === "approved") payload.approverSnapshot = approverSnapshot || undefined;
    const warnings = targetStatus === "pending_approval" ? await stampSubmission({ rootDir, payload, documentKind, now: changedAt, signing }) : [];
    if (targetStatus === "draft") {
      payload.rejectedAt = changedAt;
      payload.rejectedBy = actor || "";
      payload.rejectionReason = reason;
      clearSubmission(payload);
    }
    payload.statusHistory = [...(Array.isArray(payload.statusHistory) ? payload.statusHistory : []), {
      ...audit, fromStatus: sourceStatus, toStatus: targetStatus, changedAt, note: historyNote, actor: actor || "",
      ...(reason ? { reason } : {}),
    }];
    payload.updatedAt = changedAt;
    const beforeCommit = async () => {
      await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
      const current = await getWorkflowDocument(rootDir, documentKind, documentNo);
      if (!current || (current.payload.status || "draft") !== sourceStatus) throw new Error(WORKFLOW_DOCUMENT_STALE_GUARD_MESSAGE);
    };
    let stockMovements;
    const { pdfFiles } = await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
      await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
      if (receivesStock && targetStatus === "completed") {
        await beforeCommit();
        stockMovements = await receiveGoodsReceiptStock({ rootDir, payload, inventoryCloudRepository });
        payload.stockReceipt = {
          receivedAt: changedAt,
          receivedDate: payload.receivedDate,
          receivedBy: actor || "",
          movementIds: stockMovements.map((movement) => movement.id),
        };
      }
      return writeWorkflowDocumentFiles(rootDir, payload, { beforeCommit });
    });
    return { ...workflowDocumentTransitionResult(payload, pdfFiles), ...(stockMovements ? { stockMovements } : {}), ...(warnings.length && { warnings }) };
  });
}

function workflowDocumentTransitionResult(payload, pdfFiles) {
  return {
    documentKind: payload.documentKind, documentNo: payload.documentNo, status: payload.status,
    statusLabel: payload.statusLabel || WORKFLOW_DOCUMENT_STATUS_LABELS[payload.status],
    submittedAt: payload.submittedAt || "", submittedBy: payload.submittedBy || "",
    approvedAt: payload.approvedAt || "", approvedBy: payload.approvedBy || "",
    rejectedAt: payload.rejectedAt || "", rejectedBy: payload.rejectedBy || "", rejectionReason: payload.rejectionReason || "",
    completedAt: payload.completedAt || "", completedBy: payload.completedBy || "",
    vendorId: payload.vendorId || "",
    vendorSnapshot: payload.vendorSnapshot || {},
    ...(payload.stockReceipt ? { stockReceipt: payload.stockReceipt } : {}),
    folderPath: payload.folderPath, pdfFiles,
  };
}

async function submitWorkflowDocument({ rootDir, documentKind, documentNo, submittedBy = "", signing, now = () => new Date().toISOString() }) {
  return transitionWorkflowDocument({ rootDir, documentKind, documentNo, targetStatus: "pending_approval", stampAt: "submittedAt", stampBy: "submittedBy", actor: submittedBy, historyNote: "submitted", signing, now });
}

async function approveWorkflowDocument({ rootDir, documentKind, documentNo, approvedBy = "", approverSnapshot = null, audit = {}, now = () => new Date().toISOString() }) {
  return transitionWorkflowDocument({ rootDir, documentKind, documentNo, targetStatus: "approved", stampAt: "approvedAt", stampBy: "approvedBy", actor: approvedBy, historyNote: "approved", audit, approverSnapshot, now });
}

async function rejectWorkflowDocument({ rootDir, documentKind, documentNo, rejectedBy = "", reason = "", audit = {}, now = () => new Date().toISOString() }) {
  const rejectionReason = String(reason || "").trim();
  if (!rejectionReason) throw new Error("ระบุเหตุผลที่ไม่อนุมัติ");
  return transitionWorkflowDocument({
    rootDir, documentKind, documentNo, targetStatus: "draft", stampAt: "rejectedAt", stampBy: "rejectedBy",
    actor: rejectedBy, historyNote: "rejected", reason: rejectionReason, audit, now,
  });
}

async function completeWorkflowDocument({ stockPayment, rootDir, documentKind, documentNo, completedBy = "", inventoryCloudRepository = null, now = () => new Date().toISOString() }) {
  return transitionWorkflowDocument({ stockPayment, rootDir, documentKind, documentNo, targetStatus: "completed", stampAt: "completedAt", stampBy: "completedBy", actor: completedBy, historyNote: "completed", inventoryCloudRepository, now });
}

// Takes a sent or approved document of a monthly set back to a draft. What it was stays in
// versions/NNN of its folder, and its number and its history go on.
async function returnDocumentToDraft({ rootDir, documentKind, documentNo, actor = "", reason, note, audit = {}, now = () => new Date().toISOString() }) {
  const expense = documentKind === "expense_request";
  const receipt = documentKind === "substitute_receipt";
  const record = expense ? await getSubmittedExpenseRequest(rootDir, documentNo) : receipt ? await getSubmittedSubstituteReceipt(rootDir, documentNo) : await getWorkflowDocument(rootDir, documentKind, documentNo);
  if (!record) throw createStateError("DOCUMENT_NOT_FOUND", "ไม่พบเอกสาร", 404);
  const payload = { ...record.payload, folderPath: record.folderPath };
  if (!payload.setRef && !payload.expenseSet && (payload.status || "draft") !== "draft") throw createStateError("DOCUMENT_NOT_IN_SET", "ดึงกลับได้เฉพาะเอกสารของชุดรายเดือน", 409);
  await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
  const fromStatus = payload.status || "draft";
  const changedAt = now();
  let version;
  if (fromStatus !== "draft") {
    const versions = path.join(rootDir, record.folderPath, "versions");
    const taken = await readdir(versions).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
    version = String(Math.max(0, ...taken.map(Number).filter(Number.isFinite)) + 1).padStart(3, "0");
    const target = path.join(versions, version);
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "document.json"), `${JSON.stringify(record.payload, null, 2)}\n`, "utf8");
    const pdfDir = path.join(rootDir, record.folderPath, "pdf");
    for (const name of await readdir(pdfDir)) if (/\.pdf$/i.test(name)) await storedFiles.shareFile(path.join(pdfDir, name), path.join(target, name));
  }
  for (const field of ["approvedAt", "approvedBy", "approverSnapshot", "completedAt", "completedBy", "rejectedAt", "rejectedBy", "rejectionReason"]) delete payload[field];
  payload.status = "draft";
  payload.statusLabel = (expense ? EXPENSE_NUMBERED_STATUS_LABELS : receipt ? SUBSTITUTE_RECEIPT_STATUS_LABELS : WORKFLOW_DOCUMENT_STATUS_LABELS).draft;
  payload.updatedAt = changedAt;
  clearSubmission(payload);
  payload.statusHistory = [...(Array.isArray(payload.statusHistory) ? payload.statusHistory : []), { ...audit, fromStatus, toStatus: "draft", changedAt, note, actor, reason, ...(version && { version }) }];
  await withWorkflowMutationGate(rootDir, payload.transactionNo, async () => {
    await assertWorkflowMutationAllowed(rootDir, payload.transactionNo);
    await (expense ? writeSubmittedExpenseRequestFiles : receipt ? writeSubmittedSubstituteReceiptFiles : writeWorkflowDocumentFiles)(rootDir, payload);
  });
  return { documentKind, documentNo, status: "draft", folderPath: payload.folderPath, version };
}

async function getWorkflowDocumentFile({ rootDir, documentKind, documentNo, section, fileName }) {
  if (!documentNo) throw new Error("ไม่มีเลขที่เอกสาร");
  if (!["pdf", "raw"].includes(section)) throw new Error("ส่วนไฟล์ไม่ถูกต้อง");
  if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
    throw new Error("ชื่อไฟล์ไม่ถูกต้อง");
  }

  const record = await getWorkflowDocument(rootDir, documentKind, documentNo);
  if (!record) throw new Error("ไม่พบเอกสาร");

  const baseDir = path.resolve(rootDir, record.folderPath, section);
  const absolutePath = path.resolve(baseDir, fileName);
  if (!absolutePath.startsWith(`${baseDir}${path.sep}`)) {
    throw new Error("ชื่อไฟล์ไม่ถูกต้อง");
  }

  return { absolutePath, fileName, section };
}

async function getExpenseRequestFile({ rootDir, requestNo, section, fileName }) {
  if (!requestNo) throw new Error("Missing expense request number");
  if (!["pdf", "raw"].includes(section)) throw new Error("Invalid file section");
  if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
    throw new Error("Invalid file name");
  }

  const request = await getSubmittedExpenseRequestRecord(rootDir, requestNo);
  if (!request) throw new Error("Expense request not found");

  const baseDir = path.resolve(rootDir, request.folderPath, section);
  const absolutePath = path.resolve(baseDir, fileName);
  if (!absolutePath.startsWith(`${baseDir}${path.sep}`)) {
    throw new Error("Invalid file name");
  }

  return {
    absolutePath,
    fileName,
    section,
  };
}

async function getLegacyDraftFile({ rootDir, draftId, kind, fileName }) {
  const pattern = kind === "substitute_receipt" ? LEGACY_SR_DRAFT_ID_PATTERN : LEGACY_DRAFT_ID_PATTERN;
  if (!pattern.test(String(draftId || ""))) throw new Error("ไม่พบแบบร่างเก่า");
  if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") throw new Error("ชื่อไฟล์ไม่ถูกต้อง");
  const draft = kind === "substitute_receipt" ? await getSubstituteReceiptDraft(rootDir, draftId) : await getExpenseDraft(rootDir, draftId);
  const allowed = new Set((draft.rawFiles || []).map((file) => file.storedName || file.name));
  if (!allowed.has(fileName)) throw new Error("ไม่พบไฟล์แนบ");
  const { rawDir: baseDir } = await assertLegacyDraftRecordContained(rootDir, draft, kind);
  if (!baseDir) throw new Error("ไม่พบไฟล์แนบ");
  const absolutePath = path.resolve(baseDir, fileName);
  if (!absolutePath.startsWith(`${baseDir}${path.sep}`)) throw new Error("ชื่อไฟล์ไม่ถูกต้อง");
  const fileReal = await realpath(absolutePath);
  assertPathWithinDirectory(baseDir, fileReal, "ที่อยู่ไฟล์ไม่ถูกต้อง");
  const info = await stat(fileReal);
  if (!info.isFile()) throw new Error("ไม่พบไฟล์แนบ");
  return { absolutePath: fileReal, fileName, section: "raw" };
}

async function getLegacyExpenseDraftFile(options) {
  return getLegacyDraftFile({ ...options, kind: "expense_request" });
}

async function getLegacySubstituteReceiptDraftFile(options) {
  return getLegacyDraftFile({ ...options, kind: "substitute_receipt" });
}

function listWorkflowDocumentTypes() {
  return Object.values(DOCUMENT_TYPE_DEFINITIONS);
}

function getWorkflowTemplatesFilePath(rootDir) {
  return path.join(rootDir, "data", "workflow-templates.json");
}

async function listWorkflowTemplates(rootDir) {
  const filePath = getWorkflowTemplatesFilePath(rootDir);
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return getDefaultWorkflowTemplates();
  }
}

async function saveWorkflowTemplate({ rootDir, template }) {
  const errors = validateWorkflowTemplate(template);
  if (errors.length) {
    throw new Error(errors.join(", "));
  }

  const templates = await listWorkflowTemplates(rootDir);
  const existing = templates.find((item) => item.templateId === template.templateId);
  const normalized = normalizeWorkflowTemplate({
    ...template,
    createdAt: template.createdAt || existing?.createdAt,
  });

  const nextTemplates = existing
    ? templates.map((item) => (item.templateId === normalized.templateId ? normalized : item))
    : [...templates, normalized];

  const dataDir = path.join(rootDir, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    getWorkflowTemplatesFilePath(rootDir),
    `${JSON.stringify(nextTemplates, null, 2)}\n`,
    "utf8",
  );

  return normalized;
}

async function getWorkflowTemplate(rootDir, templateId) {
  const templates = await listWorkflowTemplates(rootDir);
  return templates.find((template) => template.templateId === templateId) || null;
}

function workflowCancellationError(code, message, statusCode = 409, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  error.details = details;
  error.safeCancellationError = true;
  return error;
}

function assertCancellationActor(value) {
  const actor = String(value ?? "").trim();
  if (actor.length > 120 || CONTROL_CHARACTER_PATTERN.test(actor)) {
    throw workflowCancellationError("INVALID_CANCELLATION_REQUEST", "ข้อมูลผู้ยกเลิกไม่ถูกต้อง", 400);
  }
  return actor;
}

function cancellationSidecarPath(transaction) {
  return path.join(transaction.folderPath, "data", "workflow-cancellation.json");
}

async function assertWorkflowCancellationSidecarPath(rootDir, transaction, { create = false } = {}) {
  if (!WORKFLOW_TRANSACTION_NUMBER_PATTERN.test(String(transaction?.transactionNo || ""))) {
    throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูล Workflow สำหรับยกเลิกไม่ถูกต้อง");
  }
  const rootReal = await realpath(rootDir);
  const folder = assertPathWithinDirectory(rootDir, path.join(rootDir, transaction.folderPath || ""), "ข้อมูล Workflow สำหรับยกเลิกไม่ถูกต้อง");
  const folderInfo = await lstat(folder);
  if (folderInfo.isSymbolicLink() || !folderInfo.isDirectory()) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูล Workflow สำหรับยกเลิกไม่ถูกต้อง");
  const folderReal = await realpath(folder);
  assertPathWithinDirectory(rootReal, folderReal, "ข้อมูล Workflow สำหรับยกเลิกไม่ถูกต้อง");
  const dataDir = path.join(folderReal, "data");
  if (create) await mkdir(dataDir, { recursive: true });
  const dataInfo = await lstat(dataDir);
  if (dataInfo.isSymbolicLink() || !dataInfo.isDirectory()) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูล Workflow สำหรับยกเลิกไม่ถูกต้อง");
  const dataReal = await realpath(dataDir);
  assertPathWithinDirectory(rootReal, dataReal, "ข้อมูล Workflow สำหรับยกเลิกไม่ถูกต้อง");
  const sidecar = path.join(dataReal, "workflow-cancellation.json");
  try {
    const sidecarInfo = await lstat(sidecar);
    if (sidecarInfo.isSymbolicLink() || !sidecarInfo.isFile()) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูล Workflow สำหรับยกเลิกไม่ถูกต้อง");
    assertPathWithinDirectory(rootReal, await realpath(sidecar), "ข้อมูล Workflow สำหรับยกเลิกไม่ถูกต้อง");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return sidecar;
}

function normalizeCancellationSidecar(value, transactionNo) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value.schemaVersion !== WORKFLOW_CANCELLATION_SCHEMA_VERSION
    || value.transactionNo !== transactionNo
    || !["cancellation_pending", "cancelled"].includes(value.status)
    || !/^\d{4}-\d{2}-\d{2}T/.test(String(value.requestedAt || ""))
    || !/^\d{4}-\d{2}-\d{2}$/.test(String(value.cancellationDate || ""))
    || !["in_progress", "completed"].includes(value.baseStatus)
    || typeof value.planHash !== "string" || !/^[a-f0-9]{64}$/.test(value.planHash)
    || !Array.isArray(value.children) || !Array.isArray(value.stockEffects) || !Array.isArray(value.sheetEffects)) {
    throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูลการยกเลิก Workflow ไม่ถูกต้อง");
  }
  const safeCode = (code) => code === undefined || code === "" || (typeof code === "string" && /^[A-Z0-9_]{1,80}$/.test(code));
  const safeLocations = (locations) => Array.isArray(locations) && locations.every((location) => (
    location && typeof location === "object" && !Array.isArray(location)
    && typeof location.spreadsheetId === "string" && /^[A-Za-z0-9_-]+$/.test(location.spreadsheetId)
    && typeof location.sheetName === "string" && location.sheetName.length > 0 && location.sheetName.length <= 200
  ));
  const safeChildNo = (kind, no) => typeof no === "string" && cancellationChildNumberPattern(kind).test(no);
  const children = value.children.map((effect) => {
    if (!effect || typeof effect !== "object" || !["expense_request", "substitute_receipt", ...LIGHTWEIGHT_DOCUMENT_KINDS].includes(effect.documentKind)
      || !safeChildNo(effect.documentKind, effect.documentNo) || typeof effect.workflowStepId !== "string" || !effect.workflowStepId
      || !["draft", "pending_approval", "approved", "received", "completed", "cancelled", "voided"].includes(effect.originalStatus)
      || !["cancel", "void", "retain_completed", "already_satisfied"].includes(effect.target)
      || !["pending", "completed"].includes(effect.status) || !safeCode(effect.errorCode)) {
      throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูลการยกเลิก Workflow ไม่ถูกต้อง");
    }
    return { documentKind: effect.documentKind, documentNo: effect.documentNo, workflowStepId: effect.workflowStepId, originalStatus: effect.originalStatus, target: effect.target, status: effect.status, errorCode: effect.errorCode || "" };
  });
  const stockEffects = value.stockEffects.map((effect) => {
    if (!effect || typeof effect !== "object" || ![undefined, "goods_receipt"].includes(effect.referenceType)
      || !cancellationChildNumberPattern(cancellationStockReference(effect)).test(String(effect.receiptNo || ""))
      || !Array.isArray(effect.expectedOriginalMovementIds) || effect.expectedOriginalMovementIds.some((id) => !Number.isInteger(id) || id <= 0)
      || !["pending", "completed"].includes(effect.status) || !safeCode(effect.errorCode)
      || (effect.reversals !== undefined && (!Array.isArray(effect.reversals) || effect.reversals.some((item) => !item || !Number.isInteger(item.originalMovementId) || !Number.isInteger(item.reversalMovementId)))) ) {
      throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูลการยกเลิก Workflow ไม่ถูกต้อง");
    }
    return { ...cancellationStockEffectPlan(effect), expectedOriginalMovementIds: [...new Set(effect.expectedOriginalMovementIds)], status: effect.status, errorCode: effect.errorCode || "", ...(effect.reversals ? { reversals: effect.reversals.map(({ originalMovementId, reversalMovementId, movementNo, movementDate, stockSkuId, quantity }) => ({ originalMovementId, reversalMovementId, movementNo, movementDate, stockSkuId, quantity })) } : {}) };
  });
  const sheetEffects = value.sheetEffects.map((effect) => {
    if (!effect || typeof effect !== "object" || typeof effect.sourceKey !== "string"
      || !/^(workflow_transaction|expense_request|substitute_receipt):(?:TXN|REQ|SR)-\d{4}-(?:0[1-9]|1[0-2])-\d{4}$/.test(effect.sourceKey)
      || !safeLocations(effect.knownLocations) || !["pending", "completed"].includes(effect.status) || !safeCode(effect.errorCode)) {
      throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูลการยกเลิก Workflow ไม่ถูกต้อง");
    }
    return { sourceKey: effect.sourceKey, knownLocations: effect.knownLocations.map(({ spreadsheetId, sheetName }) => ({ spreadsheetId, sheetName })), status: effect.status, errorCode: effect.errorCode || "" };
  });
  if (typeof value.accountingMonth !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value.accountingMonth)
    || typeof value.requestedBy !== "string" || value.requestedBy.length > 120 || CONTROL_CHARACTER_PATTERN.test(value.requestedBy)
    || (value.cancelledAt !== "" && typeof value.cancelledAt !== "string")) {
    throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูลการยกเลิก Workflow ไม่ถูกต้อง");
  }
  return { ...value, children, stockEffects, sheetEffects, attempts: Array.isArray(value.attempts) ? value.attempts.slice(-20) : [] };
}

async function readWorkflowCancellationSidecar(rootDir, transaction) {
  const target = await assertWorkflowCancellationSidecarPath(rootDir, transaction);
  try {
    return normalizeCancellationSidecar(JSON.parse(await readFile(target, "utf8")), transaction.transactionNo);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error.safeCancellationError) throw error;
    throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูลการยกเลิก Workflow ไม่ถูกต้อง");
  }
}

async function writeWorkflowCancellationSidecar(rootDir, transaction, sidecar) {
  const target = await assertWorkflowCancellationSidecarPath(rootDir, transaction, { create: true });
  const safe = normalizeCancellationSidecar(sidecar, transaction.transactionNo);
  const temporary = path.join(path.dirname(target), `.workflow-cancellation-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(safe, null, 2)}\n`, "utf8");
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
  return safe;
}

function cancellationAudit(transactionNo, cancelledAt, cancelledBy) {
  return { transactionNo, cancelledAt, cancelledBy: cancelledBy || "" };
}

function canonicalCancellationChildNo(kind, payload) {
  return kind === "expense_request" ? payload.requestNo
    : kind === "substitute_receipt" ? payload.receiptNo
      : payload.documentNo;
}

function cancellationChildFileName(kind) {
  return kind === "expense_request" ? "submission.json"
    : kind === "substitute_receipt" ? "substitute-receipt.json"
      : "workflow-document.json";
}

async function cancellationLstat(target) {
  try { return await lstat(target); }
  catch { throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "เอกสารย่อยของ Workflow ไม่ถูกต้อง"); }
}

function cancellationChildNumberPattern(kind) {
  return kind === "expense_request" ? EXPENSE_NUMBER_PATTERN
    : kind === "substitute_receipt" ? SUBSTITUTE_RECEIPT_NUMBER_PATTERN
      : new RegExp(`^${WORKFLOW_DOCUMENT_PREFIXES[kind]}-\\d{4}-(0[1-9]|1[0-2])-\\d{4}$`);
}

async function readCancellationChildStrict(rootDir, row, transaction, expectedSteps) {
  const kind = row.documentKind;
  if (!DOCUMENT_TYPE_DEFINITIONS[kind] || !cancellationChildNumberPattern(kind).test(row.documentNo)
    || row.transactionNo !== transaction.transactionNo) {
    throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  }
  const rootReal = await realpath(rootDir);
  const folder = assertPathWithinDirectory(rootDir, path.join(rootDir, row.folderPath || ""), "เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  const folderInfo = await cancellationLstat(folder);
  if (folderInfo.isSymbolicLink() || !folderInfo.isDirectory()) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  const folderReal = await realpath(folder);
  assertPathWithinDirectory(rootReal, folderReal, "เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  const dataDirPath = path.join(folderReal, "data");
  const dataInfo = await cancellationLstat(dataDirPath);
  if (dataInfo.isSymbolicLink() || !dataInfo.isDirectory()) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  const dataDir = await realpath(dataDirPath);
  assertPathWithinDirectory(rootReal, dataDir, "เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  const filePathBeforeRealpath = path.join(dataDir, cancellationChildFileName(kind));
  const fileInfoBeforeRealpath = await cancellationLstat(filePathBeforeRealpath);
  if (fileInfoBeforeRealpath.isSymbolicLink() || !fileInfoBeforeRealpath.isFile()) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  const filePath = await realpath(filePathBeforeRealpath);
  const fileInfo = await cancellationLstat(filePath);
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  assertPathWithinDirectory(rootReal, filePath, "เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  let payload;
  try { payload = JSON.parse(await readFile(filePath, "utf8")); } catch { throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "เอกสารย่อยของ Workflow ไม่ถูกต้อง"); }
  const no = canonicalCancellationChildNo(kind, payload);
  if (no !== row.documentNo || payload.transactionNo !== transaction.transactionNo) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  const step = expectedSteps.find((candidate) => candidate.stepId === payload.workflowStepId);
  if (!step || step.documentKind !== kind || row.workflowStepId !== payload.workflowStepId) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ความสัมพันธ์เอกสารย่อยของ Workflow ไม่ถูกต้อง");
  return { ...payload, documentKind: kind, documentNo: no, folderPath: row.folderPath, workflowStepId: payload.workflowStepId, _indexRow: row };
}

async function collectCancellationChildrenStrict(rootDir, transaction) {
  const expectedSteps = transaction.templateSnapshot?.documentSteps || transaction.steps || [];
  const rows = withDocumentIndexDatabase(rootDir, (db) => queryDocumentIndexRows(db, {
    documentKinds: Object.keys(DOCUMENT_TYPE_DEFINITIONS), transactionNo: transaction.transactionNo,
  }));
  const seen = new Set();
  const children = [];
  for (const row of rows) {
    const key = `${row.documentKind}:${row.documentNo}`;
    if (seen.has(key)) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "พบเอกสารย่อยซ้ำใน Workflow");
    seen.add(key);
    children.push(await readCancellationChildStrict(rootDir, row, transaction, expectedSteps));
  }
  const byStep = new Map();
  for (const child of children) {
    if (byStep.has(child.workflowStepId)) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "พบเอกสารย่อยซ้ำในขั้นตอน Workflow");
    byStep.set(child.workflowStepId, child);
  }
  for (const step of expectedSteps) {
    const state = (transaction.steps || []).find((candidate) => candidate.stepId === step.stepId);
    if (state && ["in_progress", "completed"].includes(state.workflowStatus) && !byStep.has(step.stepId)) {
      throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ไม่พบเอกสารย่อยของขั้นตอน Workflow");
    }
  }
  return children.sort((a, b) => String(a.workflowStepId).localeCompare(String(b.workflowStepId)));
}

function cancellationNativeStatus(kind, payload) {
  if (kind === "expense_request") return normalizeExpenseRequestStatus(payload.status || "pending_approval");
  if (kind === "substitute_receipt") return normalizeSubstituteReceiptStatus(payload.status || "pending_approval");
  return payload.status || "draft";
}

function cancellationTargetForChild(child) {
  const status = cancellationNativeStatus(child.documentKind, child);
  if (status === "completed") return "retain_completed";
  if (child.documentKind === "substitute_receipt" && status === "received") return "void";
  if (["draft", "pending_approval", "approved"].includes(status)) return "cancel";
  if (["cancelled", "voided"].includes(status)) {
    const matches = (Array.isArray(child.statusHistory) ? child.statusHistory : [])
      .some((entry) => entry?.parentCancellation?.transactionNo === child.transactionNo);
    if (!matches) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "เอกสารย่อยถูกยกเลิกโดยไม่ตรงกับ Workflow นี้");
    return "already_satisfied";
  }
  throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "สถานะเอกสารย่อยของ Workflow ไม่รองรับการยกเลิก");
}

function cancellationKnownLocations(payload) {
  const location = payload?.sheetSync;
  if (!location || typeof location !== "object") return [];
  if (typeof location.spreadsheetId !== "string" || !/^[A-Za-z0-9_-]+$/.test(location.spreadsheetId)
    || typeof location.sheetName !== "string" || !location.sheetName || location.sheetName.length > 200) return [];
  return [{ spreadsheetId: location.spreadsheetId, sheetName: location.sheetName }];
}

function cancellationPlanHash(plan) {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

// An effect without referenceType is a substitute receipt: sidecars written
// before goods receipts could add stock have none, and new ones keep that shape
// so that their plan hash stays the same.
function cancellationStockReference(effect) {
  return effect.referenceType || "substitute_receipt";
}

function cancellationStockEffectPlan({ referenceType, receiptNo, expectedOriginalMovementIds }) {
  return { ...(referenceType ? { referenceType } : {}), receiptNo, expectedOriginalMovementIds };
}

async function listCancellationStockMovements(rootDir, effect, inventoryCloudRepository) {
  return inventoryCloudRepository
    ? inventoryCloudRepository.listStockMovementsByReference(cancellationStockReference(effect), effect.receiptNo)
    : listStockMovementsByReference(rootDir, cancellationStockReference(effect), effect.receiptNo);
}

async function cancellationStockEffects(children, transaction, inventoryCloudRepository = null) {
  const effects = [];
  const receivingStep = stockReceivingStep(transaction);
  for (const child of children.filter((item) => ["substitute_receipt", "goods_receipt"].includes(item.documentKind))) {
      const isGoodsReceipt = child.documentKind === "goods_receipt";
      const reference = { ...(isGoodsReceipt ? { referenceType: "goods_receipt" } : {}), receiptNo: child.documentNo };
      const persistedMovements = await listCancellationStockMovements(child._rootDir, reference, inventoryCloudRepository);
      const movements = persistedMovements.filter((movement) => movement.movementType === "purchase_in");
      const persisted = child.stockReceipt?.movementIds;
      const stockStatus = cancellationNativeStatus(child.documentKind, child);
      const stockEvidenceRequired = isGoodsReceipt
        ? child.workflowStepId === receivingStep?.stepId && stockStatus === "completed"
        : !receivingStep && child.receiptType === "stock_purchase" && ["received", "completed"].includes(stockStatus);
      if (stockEvidenceRequired && (!movements.length || !Array.isArray(persisted) || !persisted.length)) {
        throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "หลักฐานการรับสินค้าในเอกสารย่อยไม่ครบถ้วน");
      }
      // Stock can have been added just before saving the goods receipt failed.
      // It must still be reversible, although the document has no record of it.
      const unrecordedReceipt = isGoodsReceipt && stockStatus !== "completed" && !persisted;
      if (!unrecordedReceipt && (movements.length || persisted) && (!Array.isArray(persisted) || persisted.length !== movements.length
        || new Set(persisted).size !== persisted.length
        || persisted.some((id) => !movements.some((movement) => movement.id === id)))) {
        throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "หลักฐานการรับสินค้าในเอกสารย่อยไม่ถูกต้อง");
      }
      if (movements.length) effects.push({
        ...reference,
        expectedOriginalMovementIds: movements.map((movement) => movement.id),
        status: "pending",
        reversals: [],
      });
  }
  return effects;
}

async function assertCancellationStockPreflight(rootDir, stockEffects, inventoryCloudRepository = null) {
  const required = new Map();
  for (const effect of stockEffects) {
    const persistedMovements = await listCancellationStockMovements(rootDir, effect, inventoryCloudRepository);
    const movements = persistedMovements
      .filter((movement) => effect.expectedOriginalMovementIds.includes(movement.id));
    for (const movement of movements) required.set(movement.stockSkuId, (required.get(movement.stockSkuId) || 0) + movement.quantity);
  }
  if (!required.size) return;
  const currentBalances = inventoryCloudRepository
    ? await inventoryCloudRepository.listInventoryBalances()
    : listInventoryBalances(rootDir);
  const balances = new Map(currentBalances.map((item) => [item.id, item]));
  const insufficient = [];
  for (const [stockSkuId, requiredQuantity] of required) {
    const availableQuantity = Number(balances.get(stockSkuId)?.quantityOnHand || 0);
    if (availableQuantity < requiredQuantity) insufficient.push({ sku: balances.get(stockSkuId)?.sku || `SKU-${stockSkuId}`, availableQuantity, requiredQuantity });
  }
  if (insufficient.length) throw workflowCancellationError("INSUFFICIENT_STOCK_FOR_CANCELLATION", "สต๊อกไม่เพียงพอสำหรับการยกเลิก", 409, { items: insufficient });
}

function buildCancellationSummary(sidecar) {
  return {
    requestedAt: sidecar.requestedAt,
    cancellationDate: sidecar.cancellationDate,
    cancelledAt: sidecar.cancelledAt || "",
    requestedBy: sidecar.requestedBy || "",
    pendingEffects: [
      ...sidecar.stockEffects.filter((effect) => effect.status !== "completed").map((effect) => ({ type: "stock", documentNo: effect.receiptNo, code: effect.errorCode || "" })),
      ...sidecar.children.filter((effect) => effect.status !== "completed").map((effect) => ({ type: "child", documentNo: effect.documentNo, code: effect.errorCode || "" })),
      ...sidecar.sheetEffects.filter((effect) => effect.status !== "completed").map((effect) => ({ type: "sheet", sourceKey: effect.sourceKey, code: effect.errorCode || "" })),
    ],
  };
}

async function assertWorkflowCancellationBarrier(rootDir, transaction) {
  // The transaction row records the cancellation too; it still counts when the plan file is not here.
  const { status } = await readWorkflowCancellationSidecar(rootDir, transaction) || (transaction.cancellation ? transaction : {});
  if (!["cancellation_pending", "cancelled"].includes(status)) return;
  if (status === "cancelled") throw workflowCancellationError("WORKFLOW_CANCELLED", "Workflow นี้ถูกยกเลิกแล้ว");
  throw workflowCancellationError("WORKFLOW_CANCELLATION_IN_PROGRESS", "Workflow นี้อยู่ระหว่างการยกเลิก");
}

async function assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo) {
  if (!transactionNo) return;
  const transaction = await getWorkflowTransaction(rootDir, transactionNo);
  if (transaction) await assertWorkflowCancellationBarrier(rootDir, transaction);
}

async function assertWorkflowMutationAllowed(rootDir, transactionNo) {
  if (!transactionNo) return;
  if (workflowCancellationIntents.has(cancellationIntentKey(rootDir, transactionNo))) {
    throw workflowCancellationError("WORKFLOW_CANCELLATION_IN_PROGRESS", "Workflow นี้อยู่ระหว่างการยกเลิก");
  }
  const transaction = await getWorkflowTransaction(rootDir, transactionNo);
  if(transaction?.templateSnapshot?.stockRef && !require("./stock-purchase.logic.js").scope.getStore())
    throw createStateError("STOCK_MCP_ONLY","ชุดซื้อสต๊อกนี้แก้ไขและอนุมัติผ่าน MCP เท่านั้น",409);
  if (transaction) await assertWorkflowCancellationBarrier(rootDir, transaction);
}

async function validateFrozenCancellationPlan(rootDir, transaction, sidecar, inventoryCloudRepository = null) {
  if ((transaction.completedAt || "") !== (sidecar.baseCompletedAt || "")) {
    throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูล Workflow เปลี่ยนแปลงหลังเริ่มการยกเลิก");
  }
  const children = await collectCancellationChildrenStrict(rootDir, transaction);
  const childByKey = new Map(children.map((child) => [`${child.documentKind}:${child.documentNo}`, child]));
  const currentKeys = new Set(children.map((child) => `${child.documentKind}:${child.documentNo}`));
  const frozenKeys = new Set(sidecar.children.map((effect) => `${effect.documentKind}:${effect.documentNo}`));
  if (currentKeys.size !== frozenKeys.size || [...currentKeys].some((key) => !frozenKeys.has(key))) {
    throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ชุดเอกสารย่อยของ Workflow เปลี่ยนแปลงหลังเริ่มการยกเลิก");
  }
  const hasParentAudit = (child) => (Array.isArray(child.statusHistory) ? child.statusHistory : []).some((entry) => (
    entry?.parentCancellation?.transactionNo === sidecar.transactionNo
    && entry.parentCancellation.cancelledAt === sidecar.requestedAt
  ));
  const hasAnyParentAudit = (child) => (Array.isArray(child.statusHistory) ? child.statusHistory : []).some((entry) => entry?.parentCancellation);
  for (const effect of sidecar.children) {
    const child = childByKey.get(`${effect.documentKind}:${effect.documentNo}`);
    if (!child || child.workflowStepId !== effect.workflowStepId) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ความสัมพันธ์เอกสารย่อยของ Workflow เปลี่ยนแปลงหลังเริ่มการยกเลิก");
    const currentStatus = cancellationNativeStatus(child.documentKind, child);
    const targetStatus = effect.target === "void" ? "voided" : effect.target === "cancel" ? "cancelled" : effect.target === "already_satisfied" ? (effect.originalStatus === "voided" ? "voided" : "cancelled") : "completed";
    const alreadyApplied = currentStatus === targetStatus && hasParentAudit(child);
    // The plan can be ahead of the document: its change was made on a server but
    // never reached the cloud. Untouched since the plan was frozen, it is redone.
    if (effect.status === "completed" && !alreadyApplied && currentStatus === effect.originalStatus && !hasAnyParentAudit(child)) {
      effect.status = "pending";
      sidecar.status = "cancellation_pending";
      sidecar.cancelledAt = "";
    }
    if (effect.status === "completed" && !alreadyApplied) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "สถานะเอกสารย่อยของ Workflow เปลี่ยนแปลงหลังเริ่มการยกเลิก");
    if (effect.status === "pending" && currentStatus !== effect.originalStatus && !alreadyApplied) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "สถานะเอกสารย่อยของ Workflow เปลี่ยนแปลงหลังเริ่มการยกเลิก");
    if (effect.target === "already_satisfied" && !hasParentAudit(child)) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ประวัติการยกเลิกเอกสารย่อยของ Workflow ไม่ถูกต้อง");
  }
  for (const effect of sidecar.stockEffects) {
    const persistedMovements = await listCancellationStockMovements(rootDir, effect, inventoryCloudRepository);
    const movements = persistedMovements
      .filter((movement) => movement.movementType === "purchase_in").map((movement) => movement.id).sort((a, b) => a - b);
    const expected = [...effect.expectedOriginalMovementIds].sort((a, b) => a - b);
    if (JSON.stringify(movements) !== JSON.stringify(expected)) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "หลักฐานการรับสินค้าเปลี่ยนแปลงหลังเริ่มการยกเลิก");
  }
  const currentSheetKeys = new Set([
    `workflow_transaction:${transaction.transactionNo}`,
    ...children.filter((child) => ["expense_request", "substitute_receipt"].includes(child.documentKind)).map((child) => `${child.documentKind}:${child.documentNo}`),
  ]);
  const frozenSheetKeys = new Set(sidecar.sheetEffects.map((effect) => effect.sourceKey));
  if (currentSheetKeys.size !== frozenSheetKeys.size || [...currentSheetKeys].some((key) => !frozenSheetKeys.has(key))) {
    throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ชุดแถว Google Sheets ของ Workflow เปลี่ยนแปลงหลังเริ่มการยกเลิก");
  }
  const parentSheetSync = await readWorkflowSheetSyncMetadata(rootDir, transaction);
  const currentSheetLocations = new Map([
    [`workflow_transaction:${transaction.transactionNo}`, parentSheetSync ? cancellationKnownLocations({ sheetSync: parentSheetSync }) : []],
    ...children.filter((child) => ["expense_request", "substitute_receipt"].includes(child.documentKind)).map((child) => [`${child.documentKind}:${child.documentNo}`, cancellationKnownLocations(child)]),
  ]);
  for (const effect of sidecar.sheetEffects) {
    const actual = currentSheetLocations.get(effect.sourceKey);
    if (!actual || JSON.stringify(actual) !== JSON.stringify(effect.knownLocations)) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ข้อมูล Google Sheets ของ Workflow เปลี่ยนแปลงหลังเริ่มการยกเลิก");
  }
  const plan = {
    transactionNo: sidecar.transactionNo,
    baseStatus: sidecar.baseStatus,
    baseCompletedAt: sidecar.baseCompletedAt,
    children: sidecar.children.map(({ documentKind, documentNo, workflowStepId, originalStatus, target }) => ({ documentKind, documentNo, workflowStepId, originalStatus, target })),
    stockEffects: sidecar.stockEffects.map(cancellationStockEffectPlan),
    sheetEffects: sidecar.sheetEffects.map(({ sourceKey, knownLocations }) => ({ sourceKey, knownLocations })),
  };
  if (cancellationPlanHash(plan) !== sidecar.planHash) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "แผนการยกเลิก Workflow ไม่ตรงกับข้อมูลที่บันทึกไว้");
  return children;
}

async function persistCancellationIndex(rootDir, transaction, sidecar) {
  try {
    indexDocument(rootDir, {
      documentKind: "workflow_transaction", documentNo: transaction.transactionNo,
      accountingMonth: transaction.accountingMonth, status: sidecar.status,
      folderPath: transaction.folderPath, transactionNo: "", workflowTemplateId: transaction.workflowTemplateId,
      workflowStepId: "", createdAt: transaction.createdAt, updatedAt: sidecar.cancelledAt || sidecar.requestedAt,
    });
    return true;
  } catch {
    return false;
  }
}

async function cancellationSnapshot(rootDir, transaction, sidecar) {
  const children = await findWorkflowChildDocuments(rootDir, transaction.transactionNo);
  return {
    ...transaction,
    status: sidecar.status,
    baseStatus: sidecar.baseStatus,
    completedAt: sidecar.baseCompletedAt || transaction.completedAt || "",
    cancellation: buildCancellationSummary(sidecar),
    childDocuments: children.map(formatWorkflowChildDocumentForResponse),
    pdfFiles: await listWorkflowTransactionPdfFiles(rootDir, transaction.folderPath, transaction.transactionNo),
  };
}

async function appendParentCancellationAudit(rootDir, child, sidecar) {
  const audit = cancellationAudit(sidecar.transactionNo, sidecar.requestedAt, sidecar.requestedBy);
  const current = child.documentKind === "expense_request"
    ? await getSubmittedExpenseRequest(rootDir, child.requestNo)
    : child.documentKind === "substitute_receipt"
      ? await getSubmittedSubstituteReceipt(rootDir, child.receiptNo)
      : await getWorkflowDocument(rootDir, child.documentKind, child.documentNo);
  if (!current) throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "ไม่พบเอกสารย่อยของ Workflow");
  const payload = { ...(current.payload || current), folderPath: current.folderPath };
  const existing = Array.isArray(payload.statusHistory) ? payload.statusHistory : [];
  if (existing.some((entry) => entry?.parentCancellation?.transactionNo === sidecar.transactionNo)) return payload;
  payload.statusHistory = [...existing, { parentCancellation: audit, changedAt: sidecar.requestedAt, note: "parent cancellation", actor: sidecar.requestedBy || "" }];
  payload.updatedAt = sidecar.requestedAt;
  return writeCancellationChild(rootDir, child.documentKind, payload);
}

async function writeCancellationChild(rootDir, documentKind, payload) {
  if (documentKind === "expense_request") {
    await writeSubmittedExpenseRequestFiles(rootDir, payload);
    return normalizeExpensePayloadForWrite(payload);
  }
  if (documentKind === "substitute_receipt") {
    await writeSubmittedSubstituteReceiptFiles(rootDir, payload);
    return normalizeSubstituteReceiptPayloadForWrite(payload);
  }
  await writeWorkflowDocumentFiles(rootDir, payload);
  return payload;
}

// Returns the document as it now stands, so the caller can store exactly that.
async function executeCancellationChild(rootDir, childEffect, sidecar) {
  const child = childEffect.child;
  const current = child.documentKind === "expense_request"
    ? (await getSubmittedExpenseRequest(rootDir, child.documentNo)).payload
    : child.documentKind === "substitute_receipt"
      ? (await getSubmittedSubstituteReceipt(rootDir, child.documentNo)).payload
      : (await getWorkflowDocument(rootDir, child.documentKind, child.documentNo)).payload;
  const currentStatus = cancellationNativeStatus(child.documentKind, current);
  if (current.transactionNo !== sidecar.transactionNo || canonicalCancellationChildNo(child.documentKind, current) !== child.documentNo) {
    throw workflowCancellationError("CANCELLATION_SOURCE_INVALID", "เอกสารย่อยของ Workflow เปลี่ยนแปลงแล้ว");
  }
  if (childEffect.target === "retain_completed") {
    return appendParentCancellationAudit(rootDir, { ...child, ...current }, sidecar);
  }
  if (childEffect.target === "void" && currentStatus !== "voided") {
    const payload = { ...current, folderPath: child.folderPath };
    appendSubstituteReceiptStatus(payload, "voided", "parent cancellation", sidecar.requestedBy, () => sidecar.requestedAt);
    payload.statusHistory[payload.statusHistory.length - 1].parentCancellation = cancellationAudit(sidecar.transactionNo, sidecar.requestedAt, sidecar.requestedBy);
    return writeCancellationChild(rootDir, child.documentKind, payload);
  }
  if (childEffect.target === "cancel" && currentStatus !== "cancelled") {
    const payload = { ...current, folderPath: child.folderPath };
    if (child.documentKind === "expense_request") appendExpenseRequestStatus(payload, "cancelled", "parent cancellation", sidecar.requestedBy, () => sidecar.requestedAt);
    else if (child.documentKind === "substitute_receipt") appendSubstituteReceiptStatus(payload, "cancelled", "parent cancellation", sidecar.requestedBy, () => sidecar.requestedAt);
    else {
      assertDocumentTransition(child.documentKind, currentStatus, "cancelled");
      payload.status = "cancelled";
      payload.statusLabel = WORKFLOW_DOCUMENT_STATUS_LABELS.cancelled;
      payload.updatedAt = sidecar.requestedAt;
      payload.statusHistory = [...(Array.isArray(payload.statusHistory) ? payload.statusHistory : []), { fromStatus: currentStatus, toStatus: "cancelled", changedAt: sidecar.requestedAt, note: "parent cancellation", actor: sidecar.requestedBy || "" }];
    }
    payload.statusHistory[payload.statusHistory.length - 1].parentCancellation = cancellationAudit(sidecar.transactionNo, sidecar.requestedAt, sidecar.requestedBy);
    return writeCancellationChild(rootDir, child.documentKind, payload);
  }
  return { ...current, folderPath: child.folderPath };
}

async function createCancellationSidecarIfAbsent(rootDir, transaction, actor, requestedAt, inventoryCloudRepository = null) {
  return withWorkflowMutationGate(rootDir, transaction.transactionNo, async () => {
    const latest = await getWorkflowTransaction(rootDir, transaction.transactionNo);
    if (!latest) throw workflowCancellationError("WORKFLOW_NOT_FOUND", "ไม่พบธุรกรรม", 404);
    // A sync that has already crossed the barrier may still be inside a
    // Google call.  Do not publish the sidecar (and therefore do not start
    // cleanup) until that in-flight lease has released.
    await awaitWorkflowMutationLease(rootDir, latest.transactionNo);
    const existing = await readWorkflowCancellationSidecar(rootDir, latest);
    if (existing) return { transaction: latest, sidecar: existing };
    const children = await collectCancellationChildrenStrict(rootDir, latest);
    const childEffects = children.map((child) => ({ documentKind: child.documentKind, documentNo: child.documentNo, workflowStepId: child.workflowStepId, originalStatus: cancellationNativeStatus(child.documentKind, child), target: cancellationTargetForChild(child), status: "pending", errorCode: "" }));
    const stockInput = children.map((child) => ({ ...child, _rootDir: rootDir }));
    const stockEffects = await cancellationStockEffects(stockInput, latest, inventoryCloudRepository);
    // A pending cancellation whose plan was lost is planned again as the same
    // request: its stock may already be reversed under the original date.
    const resumed = latest.status === "cancellation_pending" && latest.cancellation;
    if (!resumed) await assertCancellationStockPreflight(rootDir, stockEffects, inventoryCloudRepository);
    const parentSheetSync = await readWorkflowSheetSyncMetadata(rootDir, latest);
    const sheetEffects = [
      { sourceKey: `workflow_transaction:${latest.transactionNo}`, knownLocations: parentSheetSync ? cancellationKnownLocations({ sheetSync: parentSheetSync }) : [], status: "pending", errorCode: "" },
      ...children.filter((child) => ["expense_request", "substitute_receipt"].includes(child.documentKind)).map((child) => ({
        sourceKey: `${child.documentKind}:${child.documentNo}`, knownLocations: cancellationKnownLocations(child), status: "pending", errorCode: "",
      })),
    ];
    const eventTime = resumed?.requestedAt || (typeof requestedAt === "function" ? requestedAt() : requestedAt);
    if (typeof eventTime !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(eventTime)) throw workflowCancellationError("INVALID_CANCELLATION_REQUEST", "วันที่ยกเลิกไม่ถูกต้อง", 400);
    // The stock reversal refuses a second date, so a resumed cancellation keeps
    // the first one. Cancellations without a stored date were planned in UTC.
    const cancellationDate = resumed?.requestedAt
      ? resumed.cancellationDate || eventTime.slice(0, 10)
      : bangkokDate(eventTime);
    const plan = { transactionNo: latest.transactionNo, baseStatus: latest.completedAt ? "completed" : "in_progress", baseCompletedAt: latest.completedAt || "", children: childEffects.map(({ documentKind, documentNo, workflowStepId, originalStatus, target }) => ({ documentKind, documentNo, workflowStepId, originalStatus, target })), stockEffects: stockEffects.map(cancellationStockEffectPlan), sheetEffects: sheetEffects.map(({ sourceKey, knownLocations }) => ({ sourceKey, knownLocations })) };
    const sidecar = {
      schemaVersion: WORKFLOW_CANCELLATION_SCHEMA_VERSION, transactionNo: latest.transactionNo, accountingMonth: latest.accountingMonth,
      status: "cancellation_pending", requestedAt: eventTime, requestedBy: resumed?.requestedAt ? resumed.requestedBy || "" : actor, cancellationDate,
      baseStatus: plan.baseStatus, baseCompletedAt: plan.baseCompletedAt, planHash: cancellationPlanHash(plan),
      children: childEffects.map((effect) => ({ ...effect })), stockEffects, sheetEffects, attempts: [], cancelledAt: "",
    };
    await writeWorkflowCancellationSidecar(rootDir, latest, sidecar);
    const indexPending = !(await persistCancellationIndex(rootDir, latest, sidecar));
    return { transaction: latest, sidecar: await readWorkflowCancellationSidecar(rootDir, latest), indexPending };
  });
}

// Cloud Run passes two hooks. publishState stores the plan before anything is
// changed, and persistChild stores each document before its effect counts as
// done, so another server (or this one after a restart) can continue safely.
async function cancelWorkflowTransaction({ rootDir, transactionNo, confirmed = false, cancelledBy = "", requestedAt = () => new Date().toISOString(), sheetDeleter = deleteMonthlyExpenseRowsBySourceKey, inventoryCloudRepository = null, publishState = null, persistChild = null }) {
  if (confirmed !== true) throw workflowCancellationError("CANCELLATION_CONFIRMATION_REQUIRED", "ต้องยืนยันการยกเลิก Workflow", 400);
  if (!WORKFLOW_TRANSACTION_NUMBER_PATTERN.test(String(transactionNo || ""))) throw workflowCancellationError("INVALID_DOCUMENT_NUMBER", "เลขที่ธุรกรรมไม่ถูกต้อง", 400);
  const actor = assertCancellationActor(cancelledBy);
  const key = `${path.resolve(rootDir)}\u0000${transactionNo}`;
  const previous = workflowCancellationQueues.get(key) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    let intentActive = true;
    try {
      let transaction;
      // Admission close and transaction lookup are one short local state
      // transition.  Once this completes, new remote work cannot register a
      // lease until the cancellation either publishes its sidecar or clears
      // the intent on a pre-sidecar validation failure.
      await withWorkflowMutationGate(rootDir, transactionNo, async () => {
        transaction = await getWorkflowTransaction(rootDir, transactionNo);
        if (!transaction) throw workflowCancellationError("WORKFLOW_NOT_FOUND", "ไม่พบธุรกรรม", 404);
        workflowCancellationIntents.set(key, true);
      });
      await awaitWorkflowMutationLease(rootDir, transactionNo);
      let sidecar = await readWorkflowCancellationSidecar(rootDir, transaction);
      const existingSidecar = Boolean(sidecar);
      if (!sidecar && transaction.status === "cancelled" && transaction.cancellation) {
        await clearWorkflowCancellationIntent(rootDir, transactionNo);
        intentActive = false;
        return getWorkflowTransactionDetail(rootDir, transactionNo);
      }
      let indexPending = false;
      if (!sidecar) {
        ({ transaction, sidecar, indexPending } = await createCancellationSidecarIfAbsent(rootDir, transaction, actor, requestedAt, inventoryCloudRepository));
      }
      // The durable sidecar now owns the barrier.  Release the in-memory
      // admission intent before any external compensation work begins.
      await clearWorkflowCancellationIntent(rootDir, transactionNo);
      intentActive = false;
      if (indexPending) return { ...(await cancellationSnapshot(rootDir, transaction, sidecar)), httpStatus: 202, code: "WORKFLOW_CANCELLATION_PENDING" };
      if (existingSidecar && !(await persistCancellationIndex(rootDir, transaction, sidecar))) {
        return { ...(await cancellationSnapshot(rootDir, transaction, sidecar)), httpStatus: 202, code: "WORKFLOW_CANCELLATION_PENDING" };
      }

      const planChildren = await validateFrozenCancellationPlan(rootDir, transaction, sidecar, inventoryCloudRepository);
      if (publishState && !(existingSidecar && transaction.cancellation)) {
        try {
          await publishState(await cancellationSnapshot(rootDir, transaction, sidecar));
        } catch (error) {
          // Nothing was changed yet, so an unpublished plan must not keep blocking this server.
          if (!existingSidecar) await rm(await assertWorkflowCancellationSidecarPath(rootDir, transaction), { force: true });
          throw error;
        }
      }
    const childLookup = new Map(planChildren.map((child) => [`${child.documentKind}:${child.documentNo}`, child]));
    for (const effect of sidecar.stockEffects) {
      if (effect.status === "completed") continue;
      try {
        const reversalRequest = { referenceType: cancellationStockReference(effect), referenceNo: effect.receiptNo, expectedOriginalMovementIds: effect.expectedOriginalMovementIds, reversalDate: sidecar.cancellationDate, cancellationReference: `workflow_transaction:${transactionNo}`, now: () => sidecar.requestedAt };
        const reversed = await withWorkflowMutationGate(rootDir, transactionNo, async () => inventoryCloudRepository
          ? inventoryCloudRepository.reversePurchaseInMovementsByReference(reversalRequest)
          : reversePurchaseInMovementsByReference({ rootDir, ...reversalRequest }));
        effect.reversals = reversed.reversals.map((item) => ({ originalMovementId: item.originalMovementId, reversalMovementId: item.reversalMovementId, movementNo: item.movementNo, movementDate: item.movementDate, stockSkuId: item.stockSkuId, quantity: item.quantity }));
        effect.status = "completed"; effect.errorCode = "";
      } catch (error) { effect.errorCode = error.code || "STOCK_REVERSAL_FAILED"; await writeWorkflowCancellationSidecar(rootDir, transaction, sidecar); await persistCancellationIndex(rootDir, transaction, sidecar); return { ...(await cancellationSnapshot(rootDir, transaction, sidecar)), httpStatus: 202, code: "WORKFLOW_CANCELLATION_PENDING" }; }
      await writeWorkflowCancellationSidecar(rootDir, transaction, sidecar); await persistCancellationIndex(rootDir, transaction, sidecar);
    }
    for (const effect of sidecar.children) {
      if (effect.status === "completed") continue;
      try {
        await withWorkflowMutationGate(rootDir, transactionNo, async () => {
          const payload = await executeCancellationChild(rootDir, { ...effect, child: childLookup.get(`${effect.documentKind}:${effect.documentNo}`) }, sidecar);
          await persistChild?.({ documentKind: effect.documentKind, documentNo: effect.documentNo, payload });
        });
        effect.status = "completed"; effect.errorCode = "";
      }
      catch (error) { effect.errorCode = error.code || "CANCELLATION_SOURCE_INVALID"; await writeWorkflowCancellationSidecar(rootDir, transaction, sidecar); await persistCancellationIndex(rootDir, transaction, sidecar); return { ...(await cancellationSnapshot(rootDir, transaction, sidecar)), httpStatus: 202, code: "WORKFLOW_CANCELLATION_PENDING" }; }
      await writeWorkflowCancellationSidecar(rootDir, transaction, sidecar); await persistCancellationIndex(rootDir, transaction, sidecar);
    }
    for (const effect of sidecar.sheetEffects) {
      if (effect.status === "completed") continue;
      try { const result = await sheetDeleter({ rootDir, accountingMonth: transaction.accountingMonth, sourceKey: effect.sourceKey, knownLocations: effect.knownLocations }); if (!result || !["deleted", "not_found"].includes(result.status)) throw workflowCancellationError("MONTHLY_EXPENSE_DELETE_FAILED", "ลบแถว Google Sheets ไม่สำเร็จ"); effect.status = "completed"; effect.errorCode = ""; }
      catch (error) { effect.errorCode = error.code || "MONTHLY_EXPENSE_DELETE_FAILED"; await writeWorkflowCancellationSidecar(rootDir, transaction, sidecar); await persistCancellationIndex(rootDir, transaction, sidecar); return { ...(await cancellationSnapshot(rootDir, transaction, sidecar)), httpStatus: 202, code: "WORKFLOW_CANCELLATION_PENDING" }; }
      await writeWorkflowCancellationSidecar(rootDir, transaction, sidecar); await persistCancellationIndex(rootDir, transaction, sidecar);
    }
    sidecar.status = "cancelled"; sidecar.cancelledAt = sidecar.requestedAt;
    await writeWorkflowCancellationSidecar(rootDir, transaction, sidecar);
    if (!(await persistCancellationIndex(rootDir, transaction, sidecar))) {
      sidecar.status = "cancellation_pending";
      sidecar.cancelledAt = "";
      await writeWorkflowCancellationSidecar(rootDir, transaction, sidecar);
      return { ...(await cancellationSnapshot(rootDir, transaction, sidecar)), httpStatus: 202, code: "WORKFLOW_CANCELLATION_PENDING" };
    }
      return cancellationSnapshot(rootDir, transaction, sidecar);
    } catch (error) {
      if (intentActive) {
        await clearWorkflowCancellationIntent(rootDir, transactionNo).catch(() => {});
      }
      throw error;
    }
  });
  workflowCancellationQueues.set(key, operation);
  try { return await operation; } finally { if (workflowCancellationQueues.get(key) === operation) workflowCancellationQueues.delete(key); }
}

async function persistWorkflowTransaction(rootDir, transaction, childDocuments = [], { beforeCommit } = {}) {
  if (!transaction.folderPath) {
    throw new Error("ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง");
  }
  const absoluteFolderPath = assertPathWithinDirectory(
    rootDir,
    path.join(rootDir, transaction.folderPath),
    "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง",
  );
  const dataDir = path.join(absoluteFolderPath, "data");
  const workingMdDir = path.join(absoluteFolderPath, "working-md");
  const pdfDir = path.join(absoluteFolderPath, "pdf");

  await mkdir(dataDir, { recursive: true });
  await mkdir(workingMdDir, { recursive: true });
  await mkdir(pdfDir, { recursive: true });

  // Last chance to refuse (or redirect the caller) immediately before the
  // commit write below, mirroring the beforeCommit hook writeWorkflowDocumentFiles
  // uses for the same reason: the three mkdir calls above are each an awaited
  // event-loop yield a concurrent call can land in, so a guard that only ran
  // before this function was called would leave that window open.
  if (beforeCommit) {
    await beforeCommit();
  }

  // In one step: the page refreshes the job while its packet is being opened.
  await storedFiles.replaceWith(
    path.join(dataDir, "workflow-transaction.json"),
    (temporary) => writeFile(temporary, `${JSON.stringify(transaction, null, 2)}\n`, "utf8"),
  );
  // Single write-through choke point for transactions: startWorkflowTransaction,
  // refreshWorkflowTransaction and completeWorkflowTransaction all funnel their
  // commit through this function.
  indexDocument(rootDir, {
    documentKind: "workflow_transaction",
    documentNo: transaction.transactionNo,
    accountingMonth: transaction.accountingMonth,
    status: transaction.status,
    folderPath: transaction.folderPath,
    transactionNo: "",
    workflowTemplateId: transaction.workflowTemplateId,
    workflowStepId: "",
    createdAt: transaction.createdAt,
    updatedAt: transaction.updatedAt,
  });
  await writeFile(
    path.join(workingMdDir, "workflow-summary.md"),
    formatWorkflowSummaryMarkdown(transaction, childDocuments),
    "utf8",
  );

  return absoluteFolderPath;
}

async function startWorkflowTransaction({
  rootDir,
  templateSnapshot = null,
  templateId,
  accountingMonth,
  title,
  ownerUserId = "",
  allocation = null,
  now = () => new Date().toISOString(),
}) {
  const template = templateSnapshot || await getWorkflowTemplate(rootDir, templateId);
  if (!template) {
    throw new Error("ไม่พบ template ที่ระบุ");
  }

  // Transaction numbers used to be allocated by scanning existing folder
  // names for the highest sequence used so far
  // (getNextWorkflowTransactionInfo, still used verbatim by the read-only
  // "/next" preview route — see the comment above
  // allocateExpenseRequestNumber), which is not itself a reservation: two
  // concurrent calls could both scan before either had written anything and
  // both land on the same "next" number. That was patched with a mkdir-EEXIST
  // reservation dance (bare-number folder, then rename into the title-suffixed
  // shape) — a hand-rolled substitute for the uniqueness guarantee a database
  // gives for free.
  //
  // allocateWorkflowTransactionNumber (backed by the document_number_allocations
  // table's UNIQUE(document_kind, accounting_month, sequence) constraint) now
  // makes a duplicate transactionNo impossible rather than merely unlikely, so
  // the folderPath derived from it (which embeds the now-guaranteed-unique
  // transactionNo) can never collide with a concurrent call's folderPath
  // either — a plain recursive mkdir is enough, and the bare-reservation/rename
  // dance no longer earns its keep.
  const selectedAllocation = allocation || await allocateWorkflowTransactionNumber(rootDir, accountingMonth);
  const { sequence, transactionNo } = selectedAllocation;
  const transaction = buildWorkflowTransactionPayload(
    { accountingMonth, title, sequence, ownerUserId, template },
    { now },
  );
  if (transactionNo && transaction.transactionNo !== transactionNo) {
    throw new Error("เลขที่ธุรกรรมจากฐานข้อมูลไม่ตรงกับเดือนบัญชี");
  }

  const absoluteFolderPath = path.join(rootDir, transaction.folderPath);
  await mkdir(absoluteFolderPath, { recursive: true });

  await persistWorkflowTransaction(rootDir, transaction, []);

  return transaction;
}

async function buildWorkflowTransactionRecord(rootDir, folderPath) {
  const absolutePath = path.join(rootDir, folderPath, "data", "workflow-transaction.json");
  const transaction = JSON.parse(await readFile(absolutePath, "utf8"));
  return { ...transaction, folderPath: transaction.folderPath || folderPath };
}

// The Sheets sync is a write-capable boundary, so it deliberately does not
// use the general transaction lookup above: that lookup is allowed to follow
// an indexed path while repairing index drift.  Prove every component is a
// real descendant before reading even one byte of its JSON.
async function getWorkflowTransactionForSheetsStrict(rootDir, transactionNo) {
  const row = withDocumentIndexDatabase(rootDir, (db) => getDocumentIndexRowByNumber(db, "workflow_transaction", transactionNo));
  if (!row) return null;
  try {
    const rootReal = await realpath(rootDir);
    const folder = assertPathWithinDirectory(rootDir, path.join(rootDir, row.folderPath || ""), "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง");
    const folderReal = await realpath(folder);
    assertPathWithinDirectory(rootReal, folderReal, "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง");
    const dataDir = await realpath(path.join(folderReal, "data"));
    assertPathWithinDirectory(rootReal, dataDir, "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง");
    const sourceFile = await realpath(path.join(dataDir, "workflow-transaction.json"));
    assertPathWithinDirectory(rootReal, sourceFile, "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง");
    const transaction = JSON.parse(await readFile(sourceFile, "utf8"));
    if (!transaction || Array.isArray(transaction) || typeof transaction !== "object") throw new Error("invalid");
    return { ...transaction, folderPath: transaction.folderPath || row.folderPath };
  } catch (error) {
    if (error.message === "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง") throw error;
    throw new Error("ไม่สามารถอ่านข้อมูลธุรกรรมสำหรับซิงก์ Google Sheets ได้");
  }
}

// See findSubmittedExpenseRequests above for why this reads the documents
// index (rows where document_kind='workflow_transaction') instead of
// walking documents/ recursively.
async function findAllWorkflowTransactions(rootDir) {
  const rows = withDocumentIndexDatabase(rootDir, (db) => queryDocumentIndexRows(db, { documentKind: "workflow_transaction" }));
  const records = [];

  for (const row of rows) {
    try {
      const record = await buildWorkflowTransactionRecord(rootDir, row.folderPath);
      const sidecar = await readWorkflowCancellationSidecar(rootDir, record);
      if (sidecar) {
        if (row.status !== sidecar.status) { try { await persistCancellationIndex(rootDir, record, sidecar); } catch { /* sidecar remains authoritative */ } }
        records.push({ ...record, status: sidecar.status, baseStatus: sidecar.baseStatus, completedAt: sidecar.baseCompletedAt || record.completedAt || "", cancellation: buildCancellationSummary(sidecar) });
      } else records.push(record);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(row.documentNo, row.folderPath);
    }
  }

  return records.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

async function listWorkflowTransactions(rootDir) {
  return findAllWorkflowTransactions(rootDir);
}

// Point lookup: one indexed SQL row plus one targeted file read, instead of
// listing every workflow transaction on disk to find one of them -- this is
// the choke point every step of a transaction page load goes through
// (getWorkflowTransactionDetail, refresh, complete, prefill, the file route,
// and the completed-guard checks inside completeWorkflowTransaction), so
// converting it here alone removes one of the four full recursive walks a
// single transaction page load used to trigger. Falls back to a full disk
// search on an index miss/drift, same contract as
// getSubmittedExpenseRequestRecord above.
async function getWorkflowTransaction(rootDir, transactionNo) {
  if (!transactionNo) return null;

  const row = withDocumentIndexDatabase(rootDir, (db) => getDocumentIndexRowByNumber(db, "workflow_transaction", transactionNo));
  if (row) {
    try {
      return await buildWorkflowTransactionRecord(rootDir, row.folderPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(transactionNo, row.folderPath);
    }
  }

  for (const folderPath of await walkDocumentsForFolderPaths(rootDir, "workflow-transaction.json")) {
    try {
      const candidate = await buildWorkflowTransactionRecord(rootDir, folderPath);
      if (candidate.transactionNo === transactionNo) return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  return null;
}

// MVP child-document scan: every document type a workflow template can
// reference lives in one of three places on disk. Expense requests and
// substitute receipts do not carry a documentKind field on their own record,
// so it is injected here before the record reaches normalizeDocumentWorkflowStatus
// (in workflow.logic.js). Every kind must reach native "completed" before its
// workflow step unlocks the next step.
// The files a document says it has. The folder alone cannot tell that one is missing.
function rawFileNames(payload) {
  return (Array.isArray(payload?.rawFiles) ? payload.rawFiles : [])
    .map((file) => (typeof file === "string" ? file : file?.storedName || file?.name))
    .filter(Boolean);
}

async function findLightweightWorkflowDocuments(rootDir, transactionNo) {
  if (!transactionNo) return [];
  const records = await listWorkflowDocuments(rootDir, { transactionNo });

  return Promise.all(records.map(async (record) => ({
    // The full stored payload (title, payeeName, businessPurpose, lines,
    // requesterName, ...) is spread first so cross-document prefill (Task 6)
    // has real field values to read; the explicit keys below are listed
    // afterwards purely to override the payload's own copies with the
    // authoritative ones this scan already resolved (folderPath, freshly
    // listed pdf/raw files), never to hide anything.
    ...record.payload,
    documentKind: record.documentKind,
    documentNo: record.documentNo,
    status: record.status,
    statusLabel: record.statusLabel,
    folderPath: record.folderPath,
    pdfFiles: await listWorkflowDocumentPdfFiles(rootDir, record.folderPath, record.documentKind, record.documentNo),
    rawFiles: await listWorkflowDocumentRawFiles(rootDir, record.folderPath, record.documentKind, record.documentNo),
    expectedRawFiles: rawFileNames(record.payload),
    workflowStepId: record.workflowStepId,
    completedAt: record.payload?.completedAt || "",
    completedBy: record.payload?.completedBy || "",
  })));
}

// Re-reads one already-listed expense request's full submission.json using
// the folderPath findSubmittedExpenseRequests (called once, at the top of
// findWorkflowChildDocuments) already resolved. This used to go through
// getSubmittedExpenseRequest, which re-walks the *entire* documents/ tree via
// its own internal findSubmittedExpenseRequests call just to look up the one
// folderPath this caller already has — making findWorkflowChildDocuments
// O(matching requests x tree size) on a path hit on every transaction page
// load. Reading the known path directly drops that back to one walk total.
//
// Never lets a single unreadable record take the whole scan down with it: a
// request can be deleted (or its submission.json corrupted) between the
// listing scan above and this per-record re-read — a real race, not a
// hypothetical one, since nothing serializes "list workflow child documents"
// against "delete/edit an expense request" — so a failure here is logged to
// stderr and degrades to dropping that one document, the same "degrade,
// don't crash" contract generatePacketPdfSafely already uses for the packet
// PDF below. The caller (the Promise.all in findWorkflowChildDocuments) must
// never see this rejection, or one bad record would take out refresh,
// prefill, and the page itself along with it.
async function readExpenseRequestChildDocument(rootDir, record) {
  try {
    const payload = JSON.parse(
      await readFile(path.join(rootDir, record.folderPath, "data", "submission.json"), "utf8"),
    );
    // Mirrors getSubmittedExpenseRequest's own payload-override set exactly
    // (requestNo/folderPath/accountingMonth/requestType/requestTitle), so the
    // shape handed to callers (progress derivation, prefill adapters, the
    // page, the packet PDF) is byte-identical to before this change.
    return {
      ...payload,
      requestNo: payload.requestNo || record.requestNo,
      folderPath: record.folderPath,
      accountingMonth: getAccountingMonthFromRequestNo(payload.requestNo || record.requestNo),
      requestType: payload.requestType || "reimbursement",
      requestTitle: payload.requestTitle || record.requestTitle,
      // pdfFiles/rawFiles come from `record` (already resolved by the
      // listing scan via listPdfFiles/listRawFiles), never from the raw
      // payload, the same way substituteReceiptDocs does below.
      pdfFiles: record.pdfFiles,
      rawFiles: record.rawFiles,
      expectedRawFiles: rawFileNames(payload),
      documentKind: "expense_request",
    };
  } catch (error) {
    console.error(
      `ไม่สามารถอ่านใบเบิกจ่าย ${record.requestNo} สำหรับธุรกรรม workflow ได้: ${error.message}`,
    );
    return null;
  }
}

// Targeted counterparts of findSubmittedExpenseRequests/
// findSubmittedSubstituteReceipts, scoped to one transaction via the
// transaction_no column instead of listing every expense request/substitute
// receipt on disk and filtering in JS afterwards -- these are two of the
// four full recursive walks a single workflow-transaction page load used to
// trigger (the other two were the transaction lookup itself and the
// lightweight-document listing, both already converted above).
async function findExpenseRequestRecordsByTransaction(rootDir, transactionNo) {
  const rows = withDocumentIndexDatabase(rootDir, (db) => queryDocumentIndexRows(db, { documentKind: "expense_request", transactionNo }));
  const records = [];
  for (const row of rows) {
    try {
      records.push(await buildSubmittedExpenseRequestRecord(rootDir, row.folderPath));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(row.documentNo, row.folderPath);
    }
  }
  return records;
}

async function findSubstituteReceiptRecordsByTransaction(rootDir, transactionNo) {
  const rows = withDocumentIndexDatabase(rootDir, (db) => queryDocumentIndexRows(db, { documentKind: "substitute_receipt", transactionNo }));
  const records = [];
  for (const row of rows) {
    try {
      records.push(await buildSubmittedSubstituteReceiptRecord(rootDir, row.folderPath));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      logIndexDriftWarning(row.documentNo, row.folderPath);
    }
  }
  return records;
}

async function findWorkflowChildDocuments(rootDir, transactionNo) {
  if (!transactionNo) return [];

  const [matchingExpenseRequests, matchingSubstituteReceipts, lightweightDocuments] = await Promise.all([
    findExpenseRequestRecordsByTransaction(rootDir, transactionNo),
    findSubstituteReceiptRecordsByTransaction(rootDir, transactionNo),
    findLightweightWorkflowDocuments(rootDir, transactionNo),
  ]);

  // findSubmittedExpenseRequests only returns a curated listing-page summary
  // (requestTitle is even reconstructed from the folder name, not the raw
  // payload text) — it has no businessPurpose, paymentTargetName/BankName/
  // AccountNo, requesterRole, or expenseLines at all. Cross-document prefill
  // (Task 6) needs the real stored fields, so the full submission.json is
  // re-read per matching request here, the same way substitute receipts
  // already carry their full payload via `record.payload` below.
  const expenseRequestDocs = (
    await Promise.all(matchingExpenseRequests.map((record) => readExpenseRequestChildDocument(rootDir, record)))
  ).filter(Boolean);

  const substituteReceiptDocs = matchingSubstituteReceipts.map((record) => ({
    ...record.payload,
    folderPath: record.folderPath,
    pdfFiles: record.pdfFiles,
    rawFiles: record.rawFiles,
    expectedRawFiles: rawFileNames(record.payload),
    documentKind: "substitute_receipt",
  }));

  return [...expenseRequestDocs, ...substituteReceiptDocs, ...lightweightDocuments];
}

// Shapes one raw child document (whichever of the three storage families it
// came from — see findWorkflowChildDocuments) into the flat view the
// workflow-transaction detail/refresh responses hand to the progress page:
// its own document number (documentNo/requestNo/receiptNo/... normalized via
// normalizeDocumentWorkflowStatus), its native status/label (distinct from
// the workflow step's own workflowStatus), which step it belongs to, and its
// pdfFiles/rawFiles with working download URLs (already resolved by
// findWorkflowChildDocuments/findLightweightWorkflowDocuments).
function formatWorkflowChildDocumentForResponse(doc) {
  const normalized = normalizeDocumentWorkflowStatus(doc);
  return {
    documentKind: doc.documentKind,
    documentNo: normalized.documentNo,
    status: doc.status,
    statusLabel: doc.statusLabel || normalized.nativeStatusLabel || doc.status,
    workflowStepId: doc.workflowStepId,
    pdfFiles: doc.pdfFiles || [],
    rawFiles: doc.rawFiles || [],
  };
}

// The single source of truth for "this transaction plus every document
// produced under it" — used by the GET detail route. Resolves child
// documents live on every call (rather than reading back whatever was last
// persisted by refresh) because documents change outside this page's
// knowledge whenever the user completes one elsewhere, and a plain GET must
// not hand back stale files. It does not persist anything, unlike refresh:
// deriving and persisting progress is refreshWorkflowTransaction's job alone.
async function getWorkflowTransactionDetail(rootDir, transactionNo) {
  const transaction = await getWorkflowTransaction(rootDir, transactionNo);
  if (!transaction) return null;

  const cancellation = await readWorkflowCancellationSidecar(rootDir, transaction);
  if (cancellation) {
    const row = withDocumentIndexDatabase(rootDir, (db) => getDocumentIndexRowByNumber(db, "workflow_transaction", transactionNo));
    if (!row || row.status !== cancellation.status) { try { await persistCancellationIndex(rootDir, transaction, cancellation); } catch { /* sidecar remains authoritative */ } }
  }
  const transactionView = cancellation
    ? { ...transaction, status: cancellation.status, baseStatus: cancellation.baseStatus, completedAt: cancellation.baseCompletedAt || transaction.completedAt || "", cancellation: buildCancellationSummary(cancellation) }
    : transaction;

  const childDocuments = await findWorkflowChildDocuments(rootDir, transactionNo);

  // The transaction's own pdfFiles (currently just the packet, if one has
  // been generated by a prior refresh) are distinct from each child
  // document's pdfFiles above — those belong to the individual documents
  // (e.g. PO-2026-09-0001's own PDF) and are already attached per-document
  // by formatWorkflowChildDocumentForResponse. Read here (not regenerated —
  // that only happens on refresh) so a plain GET stays read-only, matching
  // the rest of this function.
  const pdfFiles = await listWorkflowTransactionPdfFiles(rootDir, transaction.folderPath, transaction.transactionNo);

  const sheetSync = await readWorkflowSheetSyncMetadata(rootDir, transaction);
  const responseTransaction = { ...transactionView };
  // sheetSync is exposed only through the validated sidecar/payload reader
  // above. Do not leak an unvalidated copy that happened to be embedded in
  // the raw transaction when the sidecar is malformed.
  delete responseTransaction.sheetSync;
  return {
    ...responseTransaction,
    ...(sheetSync ? { sheetSync } : {}),
    childDocuments: childDocuments.map(formatWorkflowChildDocumentForResponse),
    pdfFiles,
  };
}

function expectedFinancialDocumentKinds(transaction) {
  return new Set([
    ...(transaction.steps || []),
    ...(transaction.templateSnapshot?.documentSteps || []),
  ].map((step) => step?.documentKind).filter((kind) => kind === "expense_request" || kind === "substitute_receipt"));
}

async function collectWorkflowFinancialChildrenStrict(rootDir, transaction) {
  const rows = withDocumentIndexDatabase(rootDir, (db) => queryDocumentIndexRows(db, {
    documentKinds: ["expense_request", "substitute_receipt"], transactionNo: transaction.transactionNo,
  }));
  const expected = expectedFinancialDocumentKinds(transaction);
  const foundKinds = new Set(rows.map((row) => row.documentKind));
  if (expected.has("expense_request") && !foundKinds.has("expense_request")) throw new Error("ไม่พบหรือไม่สามารถอ่านเอกสาร REQ ที่คาดไว้สำหรับ workflow");
  if (expected.has("substitute_receipt") && !foundKinds.has("substitute_receipt")) throw new Error("ไม่พบหรือไม่สามารถอ่านเอกสาร SR ที่คาดไว้สำหรับ workflow");
  const children = [];
  for (const row of rows) {
    let sourceFile;
    try {
      const rootReal = await realpath(rootDir);
      const folder = await realpath(assertPathWithinDirectory(rootDir, path.join(rootDir, row.folderPath || ""), "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง"));
      assertPathWithinDirectory(rootReal, folder, "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง");
      const fileName = row.documentKind === "expense_request" ? "submission.json" : "substitute-receipt.json";
      const dataDir = await realpath(path.join(folder, "data"));
      assertPathWithinDirectory(rootReal, dataDir, "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง");
      sourceFile = await realpath(path.join(dataDir, fileName));
      assertPathWithinDirectory(rootReal, sourceFile, "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง");
    } catch { throw new Error("ไม่สามารถอ่านเอกสารค่าใช้จ่ายสำหรับซิงก์ Google Sheets ได้"); }
    let payload;
    try { payload = JSON.parse(await readFile(sourceFile, "utf8")); }
    catch { throw new Error("ไม่สามารถอ่านเอกสารค่าใช้จ่ายสำหรับซิงก์ Google Sheets ได้"); }
    if (!payload || Array.isArray(payload) || typeof payload !== "object") throw new Error("ไม่สามารถอ่านเอกสารค่าใช้จ่ายสำหรับซิงก์ Google Sheets ได้");
    const nativeNo = row.documentKind === "expense_request" ? payload.requestNo : payload.receiptNo;
    if (payload.transactionNo !== transaction.transactionNo || nativeNo !== row.documentNo) {
      throw new Error("ข้อมูลเอกสารค่าใช้จ่ายไม่ตรงกับ workflow transaction");
    }
    children.push({ ...payload, folderPath: row.folderPath, documentKind: row.documentKind });
  }
  return children;
}

async function workflowSheetSyncPath(rootDir, transaction, { createDataDirectory = false } = {}) {
  // Do this before any remote preflight/recording.  A lexical path check is
  // insufficient: an indexed transaction folder or its data directory can be
  // a symlink to an arbitrary location.
  const rootReal = await realpath(rootDir);
  const folder = assertPathWithinDirectory(rootDir, path.join(rootDir, transaction.folderPath || ""), "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง");
  const folderReal = await realpath(folder);
  assertPathWithinDirectory(rootReal, folderReal, "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง");
  const dataDir = path.join(folderReal, "data");
  try {
    assertPathWithinDirectory(rootReal, await realpath(dataDir), "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง");
  } catch (error) {
    if (!createDataDirectory || error.code !== "ENOENT") throw error;
    // The real parent was checked above, before mkdir.  Re-resolve after it
    // exists so a symlink introduced at the data component cannot redirect a
    // sidecar write.
    await mkdir(dataDir, { recursive: true });
    assertPathWithinDirectory(rootReal, await realpath(dataDir), "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง");
  }
  const target = path.join(dataDir, "sheet-sync.json");
  // A pre-existing sidecar must not be followed outside root while reading
  // prior retry metadata.  Check it now as well, before preflight can make a
  // remote request; ENOENT is the normal first-sync case.
  try { assertPathWithinDirectory(rootReal, await realpath(target), "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return target;
}

function isSafeWorkflowSheetText(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 300 && !/[\u0000-\u001f\u007f]/.test(value);
}

function isSafeWorkflowSheetId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value);
}

function isSafeWorkflowSpreadsheetUrl(value, spreadsheetId) {
  if (!isSafeWorkflowSheetId(spreadsheetId) || typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "docs.google.com" && !url.username && !url.password
      && (url.pathname === `/spreadsheets/d/${spreadsheetId}` || url.pathname === `/spreadsheets/d/${spreadsheetId}/edit`);
  } catch { return false; }
}

function normalizeWorkflowSheetSyncMetadata(value) {
  if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("ข้อมูลการซิงก์ Google Sheets ไม่ถูกต้อง");
  const status = value.syncStatus;
  if (!["synced", "sync_failed", "blocked_child_rows"].includes(status)) throw new Error("ข้อมูลการซิงก์ Google Sheets ไม่ถูกต้อง");
  const normalized = { syncStatus: status };
  const copyText = (key, required = false) => {
    if (value[key] === undefined && !required) return;
    if (value[key] === "" && !required) return;
    if (!isSafeWorkflowSheetText(value[key])) throw new Error("ข้อมูลการซิงก์ Google Sheets ไม่ถูกต้อง");
    normalized[key] = value[key];
  };
  const copyEmptyTimestamp = () => {
    if (value.syncedAt !== "" && !isSafeWorkflowSheetText(value.syncedAt)) throw new Error("ข้อมูลการซิงก์ Google Sheets ไม่ถูกต้อง");
    normalized.syncedAt = value.syncedAt;
  };
  if (status === "synced") {
    copyText("sourceKey", true); copyText("sourceDocumentKind", true); copyText("sourceDocumentNo", true);
    copyText("sourceWorkflowStepId"); copyText("spreadsheetId", true); copyText("sheetName", true);
    copyText("syncedAt", true); copyText("updatedAt", true);
    if (!isSafeWorkflowSheetId(normalized.spreadsheetId) || !isSafeWorkflowSpreadsheetUrl(value.spreadsheetUrl, normalized.spreadsheetId)
      || !Number.isInteger(value.rowNumber) || value.rowNumber < 1) throw new Error("ข้อมูลการซิงก์ Google Sheets ไม่ถูกต้อง");
    normalized.spreadsheetUrl = value.spreadsheetUrl; normalized.rowNumber = value.rowNumber;
    if (value.billSheetName !== undefined) {
      copyText("billSheetName", true);
      if (!Number.isInteger(value.billRowCount) || value.billRowCount < 1) throw new Error("ข้อมูลการซิงก์ Google Sheets ไม่ถูกต้อง");
      normalized.billRowCount = value.billRowCount;
    }
  } else if (status === "blocked_child_rows") {
    copyText("code", true); copyText("error", true); copyEmptyTimestamp(); copyText("updatedAt", true);
    if (normalized.code !== "workflow_child_sheet_rows_exist" || !Array.isArray(value.conflicts)) throw new Error("ข้อมูลการซิงก์ Google Sheets ไม่ถูกต้อง");
    normalized.conflicts = value.conflicts.map((item) => {
      if (!item || typeof item !== "object" || !isSafeWorkflowSheetText(item.sourceKey)
        || !isSafeWorkflowSheetId(item.spreadsheetId) || !isSafeWorkflowSheetText(item.sheetName)
        || !Number.isInteger(item.rowNumber) || item.rowNumber < 1) throw new Error("ข้อมูลการซิงก์ Google Sheets ไม่ถูกต้อง");
      return { sourceKey: item.sourceKey, spreadsheetId: item.spreadsheetId, sheetName: item.sheetName, rowNumber: item.rowNumber };
    });
  } else {
    copyText("code", true); copyText("error", true); copyEmptyTimestamp(); copyText("updatedAt", true);
    if (!["workflow_sheet_preflight_failed", "workflow_sheet_sync_failed", "workflow_sheet_bills_mismatch"].includes(normalized.code)) throw new Error("ข้อมูลการซิงก์ Google Sheets ไม่ถูกต้อง");
    const priorFields = ["sourceKey", "sourceDocumentKind", "sourceDocumentNo", "spreadsheetId", "spreadsheetUrl", "sheetName", "rowNumber"];
    if (priorFields.some((key) => value[key] !== undefined)) {
      copyText("sourceKey", true); copyText("sourceDocumentKind", true); copyText("sourceDocumentNo", true);
      copyText("sourceWorkflowStepId"); copyText("spreadsheetId", true); copyText("sheetName", true);
      if (!isSafeWorkflowSheetId(normalized.spreadsheetId) || !isSafeWorkflowSpreadsheetUrl(value.spreadsheetUrl, normalized.spreadsheetId)
        || !Number.isInteger(value.rowNumber) || value.rowNumber < 1) throw new Error("ข้อมูลการซิงก์ Google Sheets ไม่ถูกต้อง");
      normalized.spreadsheetUrl = value.spreadsheetUrl; normalized.rowNumber = value.rowNumber;
    }
  }
  return normalized;
}

async function readWorkflowSheetSyncMetadata(rootDir, transaction) {
  let sidecar;
  try { sidecar = await readFile(await workflowSheetSyncPath(rootDir, transaction), "utf8"); }
  catch (error) {
    // Keep the result on the transaction payload too. The sidecar is retained
    // for compatibility with existing local records, while the payload is
    // what the document repository persists to Supabase. A malformed sidecar
    // remains a hard ignore, matching the existing safe-read contract.
    if (error?.code === "ENOENT") {
      try { return normalizeWorkflowSheetSyncMetadata(transaction?.sheetSync); } catch { return null; }
    }
    return null;
  }
  try { return normalizeWorkflowSheetSyncMetadata(JSON.parse(sidecar)); }
  // A detail read must never echo malformed attacker-controlled JSON. The
  // sync path separately proves containment before it makes external calls.
  catch { return null; }
}

async function writeWorkflowSheetSyncMetadata(rootDir, transaction, metadata) {
  const target = await workflowSheetSyncPath(rootDir, transaction, { createDataDirectory: true });
  const dataDir = path.dirname(target);
  const safeMetadata = normalizeWorkflowSheetSyncMetadata(metadata);
  const temporary = path.join(dataDir, `.sheet-sync-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(safeMetadata, null, 2)}\n`, "utf8");
    await rename(temporary, target);
    const current = await getWorkflowTransaction(rootDir, transaction.transactionNo);
    if (current) {
      const transactionFile = assertPathWithinDirectory(rootDir, path.join(rootDir, current.folderPath, "data", "workflow-transaction.json"), "ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง");
      const transactionTemporary = `${transactionFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      try {
        await writeFile(transactionTemporary, `${JSON.stringify({ ...current, sheetSync: safeMetadata }, null, 2)}\n`, "utf8");
        await rename(transactionTemporary, transactionFile);
      } finally { await rm(transactionTemporary, { force: true }).catch(() => {}); }
    }
  }
  finally { await rm(temporary, { force: true }).catch(() => {}); }
}

const workflowTransactionSheetsSyncsInFlight = new Map();
async function syncWorkflowTransactionToSheets({ rootDir, transactionNo, conflictChecker = findMonthlyExpenseSourceKeyConflicts, expenseRecorder = recordMonthlyExpense, now = () => new Date().toISOString() }) {
  const key = `${path.resolve(rootDir)}\n${transactionNo}`;
  if (workflowTransactionSheetsSyncsInFlight.has(key)) return workflowTransactionSheetsSyncsInFlight.get(key);
  const run = (async () => {
    const transaction = await getWorkflowTransactionForSheetsStrict(rootDir, transactionNo);
    if (!transaction) throw new Error("ไม่พบธุรกรรม");
    if (transaction.transactionNo !== transactionNo) throw new Error("ข้อมูลธุรกรรมไม่ตรงกับเลขที่ที่ร้องขอ");
    await assertWorkflowCancellationBarrier(rootDir, transaction);
    await workflowSheetSyncPath(rootDir, transaction, { createDataDirectory: true });
    if (typeof transaction.completedAt !== "string" || !transaction.completedAt.trim()) throw new Error("ต้องปิดงาน Workflow ให้เสร็จสิ้นก่อนจึงจะซิงก์ Google Sheets ได้");
    const children = await collectWorkflowFinancialChildrenStrict(rootDir, transaction);
    const source = resolveWorkflowSheetExpenseSource(transaction, children);
    if (source.workflowStepId !== undefined && source.workflowStepId !== "" && !isSafeWorkflowSheetText(source.workflowStepId)) {
      throw new Error("ข้อมูลเอกสารค่าใช้จ่ายไม่ถูกต้องสำหรับซิงก์ Google Sheets");
    }
    const entry = buildWorkflowTransactionSheetEntry(transaction, source);
    const sourceKeys = children.map((child) => `${child.documentKind === "expense_request" ? "expense_request" : "substitute_receipt"}:${child.documentKind === "expense_request" ? child.requestNo : child.receiptNo}`);
    const knownLocations = children.map((child) => ({ spreadsheetId: child.sheetSync?.spreadsheetId || "", sheetName: child.sheetSync?.sheetName || "" }));
    let preflight;
    try {
      preflight = await withWorkflowMutationLease(rootDir, transactionNo, async () => {
        try {
          await assertWorkflowCancellationBarrier(rootDir, transaction);
          const checked = await conflictChecker({ rootDir, accountingMonth: transaction.accountingMonth, sourceKeys, knownLocations });
          await assertWorkflowCancellationBarrier(rootDir, transaction);
          if (checked.conflicts?.length) {
            const conflicts = checked.conflicts.filter((item) => item && sourceKeys.includes(item.sourceKey)
              && isSafeWorkflowSheetText(item.sourceKey) && isSafeWorkflowSheetId(item.spreadsheetId)
              && isSafeWorkflowSheetText(item.sheetName) && Number.isInteger(item.rowNumber) && item.rowNumber > 0)
              .map((item) => ({ sourceKey: item.sourceKey, spreadsheetId: item.spreadsheetId, sheetName: item.sheetName, rowNumber: item.rowNumber }));
            const documentNos = [...new Set(conflicts.map((item) => item.sourceKey.split(":")[1]).filter(Boolean))].join(", ");
            const result = { syncStatus: "blocked_child_rows", code: "workflow_child_sheet_rows_exist", error: `พบแถวเอกสารย่อยใน Google Sheets (${documentNos}) จึงไม่สามารถซิงก์ workflow ได้`, conflicts, syncedAt: "", updatedAt: now() };
            await withWorkflowMutationGate(rootDir, transactionNo, async () => {
              await assertWorkflowCancellationBarrier(rootDir, transaction);
              await writeWorkflowSheetSyncMetadata(rootDir, transaction, result);
            });
            return { kind: "blocked", result };
          }
          return { kind: "clear", value: checked };
        } catch (error) {
          if (error?.safeCancellationError) throw error;
          await withWorkflowMutationGate(rootDir, transactionNo, async () => {
            await assertWorkflowCancellationBarrier(rootDir, transaction);
            const prior = await readWorkflowSheetSyncMetadata(rootDir, transaction);
            await writeWorkflowSheetSyncMetadata(rootDir, transaction, { ...(prior || {}), syncStatus: "sync_failed", code: "workflow_sheet_preflight_failed", error: "ไม่สามารถตรวจสอบ Google Sheets ก่อนซิงก์ได้", syncedAt: "", updatedAt: now() });
          });
          throw new Error("ไม่สามารถตรวจสอบ Google Sheets ก่อนซิงก์ได้");
        }
      });
    } catch (error) {
      if (error?.safeCancellationError) throw error;
      throw new Error("ไม่สามารถตรวจสอบ Google Sheets ก่อนซิงก์ได้");
    }
    if (preflight.kind === "blocked") return preflight.result;
    try {
      return await withWorkflowMutationLease(rootDir, transactionNo, async () => {
        try {
          await assertWorkflowCancellationBarrier(rootDir, transaction);
          const recorded = await expenseRecorder({ rootDir, entry, now });
          await assertWorkflowCancellationBarrier(rootDir, transaction);
          const stamp = now();
          if (!recorded || recorded.syncStatus !== "synced" || !isSafeWorkflowSheetId(recorded.spreadsheetId)
            || !isSafeWorkflowSpreadsheetUrl(recorded.spreadsheetUrl, recorded.spreadsheetId)
            || !isSafeWorkflowSheetText(recorded.sheetName) || recorded.sheetName !== transaction.accountingMonth
            || !Number.isInteger(recorded.rowNumber) || recorded.rowNumber < 1) throw new Error("invalid recorder result");
          const result = { syncStatus: "synced", sourceKey: entry.sourceKey, sourceDocumentKind: source.documentKind, sourceDocumentNo: source.documentKind === "expense_request" ? source.requestNo : source.receiptNo, sourceWorkflowStepId: source.workflowStepId || "", spreadsheetId: recorded.spreadsheetId || "", spreadsheetUrl: recorded.spreadsheetUrl || "", sheetName: recorded.sheetName || "", rowNumber: recorded.rowNumber || 0, ...(recorded.billSheetName && { billSheetName: recorded.billSheetName, billRowCount: recorded.billRowCount }), syncedAt: stamp, updatedAt: stamp };
          await withWorkflowMutationGate(rootDir, transactionNo, async () => {
            await assertWorkflowCancellationBarrier(rootDir, transaction);
            await writeWorkflowSheetSyncMetadata(rootDir, transaction, result);
          });
          return result;
        } catch (error) {
          if (error?.safeCancellationError) throw error;
          // Amounts that do not match are ours to explain. Anything else stays on the server.
          const mismatch = error?.code === "BILL_ROWS_MISMATCH";
          const reason = mismatch ? error.message : "ไม่สามารถซิงก์ Google Sheets ได้";
          await withWorkflowMutationGate(rootDir, transactionNo, async () => {
            await assertWorkflowCancellationBarrier(rootDir, transaction);
            const prior = await readWorkflowSheetSyncMetadata(rootDir, transaction);
            await writeWorkflowSheetSyncMetadata(rootDir, transaction, { ...(prior || {}), syncStatus: "sync_failed", code: mismatch ? "workflow_sheet_bills_mismatch" : "workflow_sheet_sync_failed", error: reason, syncedAt: "", updatedAt: now() });
          });
          throw Object.assign(new Error(reason), mismatch && { code: error.code });
        }
      });
    } catch (error) {
      if (error?.safeCancellationError || error?.code === "BILL_ROWS_MISMATCH") throw error;
      throw new Error("ไม่สามารถซิงก์ Google Sheets ได้");
    }
  })();
  workflowTransactionSheetsSyncsInFlight.set(key, run);
  try { return await run; } finally { workflowTransactionSheetsSyncsInFlight.delete(key); }
}

// The packet PDF is only ever a convenience download link over the
// transaction and its child documents — never the source of truth for
// anything derived (progress, strict order, completion), which are all
// already computed and persisted before this runs. A failure to generate it
// (missing Python runtime, a ReportLab import error, a locked output file,
// ...) must therefore degrade to "no packet link yet", not take down
// refresh/complete and, through them, every "เปิดเอกสาร" start-document call
// across the whole transaction page. Never swallowed silently: logged to
// stderr so the failure is still visible to whoever runs the server.
// `packetGenerator` defaults to the real generateWorkflowPacketPdf and is
// only ever overridden by tests, the same DI pattern already used for
// expenseRecorder/driveUploader elsewhere in this file.
async function generatePacketPdfSafely(packetGenerator, { rootDir, transaction, childDocuments, outputPath, companySettingsResolver }) {
  try {
    const company = await resolveWorkflowPacketCompany({ rootDir, transaction, childDocuments, companySettingsResolver });
    const annexes = new Map();
    for (const doc of childDocuments) {
      annexes.set(doc, await readyAnnexes(rootDir, doc, [...(doc.expectedRawFiles || []), ...(doc.rawFiles || []).map((file) => file.name)]));
      for (const { name, absolutePath } of doc.pdfFiles || []) if (!/audit-packet\.pdf$/i.test(name)) await storedFiles.fetchBack(absolutePath);
    }
    const made = await packetGenerator({
      transaction: { ...transaction, company },
      childDocuments: childDocuments.map((doc) => ({
        ...formatWorkflowChildDocumentForResponse(doc),
        annexes: annexes.get(doc),
        evidence: doc.evidence,
        evidenceFiles: doc.evidenceFiles,
        company,
      })),
      // The packet of a monthly set starts with its first document.
      summaryPage: !transaction.templateSnapshot?.stockRef && !childDocuments.some((doc) => doc.expenseSet || doc.setRef),
      outputPath,
    });
    const problemFiles = Array.isArray(made?.problemFiles) ? made.problemFiles : [];
    if(transaction.templateSnapshot?.stockRef && !problemFiles.length){
      const {sha256}=await storedFiles.fileDigest(outputPath);
      return {ok:true,problemFiles,sha256};
    }
    return { ok: true, problemFiles };
  } catch (error) {
    console.error(
      `ไม่สามารถสร้าง PDF ชุดรวมเอกสารของ workflow transaction ${transaction.transactionNo} ได้: ${error.message}`,
    );
    return { ok: false, error: error.message, problemFiles: [] };
  }
}

// Kept with the transaction, so whoever reads it later is told that the packet
// is not complete and which file is the reason, not only the one who made it.
function recordPacketState(rootDir, transactionNo, childDocuments, { ok, problemFiles, sha256 }, now) {
  return withWorkflowMutationGate(rootDir, transactionNo, async () => {
    const latest = await getWorkflowTransaction(rootDir, transactionNo);
    if (!latest) throw new Error("ไม่พบธุรกรรม");
    await assertWorkflowCancellationBarrier(rootDir, latest);
    const packet = { ...(sha256 && {sha256}), complete: ok && !problemFiles.length, generated: ok, problemFiles, checkedAt: now() };
    await persistWorkflowTransaction(rootDir, { ...latest, packet }, childDocuments);
    return packet;
  });
}

// The cover must name the same company as the documents behind it, so it uses
// the one the latest step's document was drawn with. Company settings apply only
// when no document carries a usable company yet.
async function resolveWorkflowPacketCompany({ rootDir, transaction, childDocuments, companySettingsResolver }) {
  for (const { stepId } of [...(transaction.steps || [])].reverse()) {
    const company = childDocuments.find((doc) => doc.workflowStepId === stepId)?.company;
    if (company?.legalName && company?.taxId) return normalizeWorkflowCompanySettings(company);
  }
  return normalizeWorkflowCompanySettings(
    typeof companySettingsResolver === "function" ? await companySettingsResolver() : await getCompanySettings(rootDir),
  );
}

// The packet repeats each child's own audit PDF, so a child still drawn by an
// older renderer is redrawn first, with the company it already carries.
async function refreshOutdatedChildPdfs(rootDir, childDocuments) {
  for (const { documentKind, documentNo, pdfVersion, company } of childDocuments) {
    if (!LIGHTWEIGHT_DOCUMENT_KINDS.includes(documentKind) || pdfVersion === WORKFLOW_DOCUMENT_PDF_VERSION) continue;
    try {
      await refreshWorkflowDocumentCompanySettings({ rootDir, documentKind, documentNo, companySettingsResolver: async () => company });
    } catch (error) {
      console.error(`ไม่สามารถสร้าง PDF ของ ${documentNo} ใหม่ได้: ${error.message}`);
    }
  }
}

// regeneratePacket defaults to true so every existing direct caller (tests,
// and any future caller that doesn't pass it) keeps today's behavior
// unchanged: refresh derives+persists progress *and* regenerates the packet.
// It exists so the two cheap, universally-needed jobs (resolve child
// documents, derive+persist progress) can be pulled apart from the one
// expensive, only-sometimes-needed job (spawn Python to regenerate the
// packet PDF) at the call sites that don't want it — the transaction page's
// self-refresh on load, and start-document's self-refresh before its order
// check (local-server.mjs) both now pass regeneratePacket:false, so neither
// a page load nor a "เปิดเอกสาร" click spawns a subprocess the user may never
// download. Freshness is guaranteed at the two moments the packet is
// actually meaningful to hand someone: the explicit "รีเฟรชสถานะ" button
// (still calls this with the default) and completeWorkflowTransaction (which
// always regenerates, below) — the trade-off is that a packet downloaded
// without ever pressing refresh or completing can be stale relative to
// changes made elsewhere, exactly as it always could be even before this
// split (a plain GET never regenerated it either).
async function refreshWorkflowTransaction({
  rootDir,
  transactionNo,
  now = () => new Date().toISOString(),
  packetGenerator = generateWorkflowPacketPdf,
  companySettingsResolver,
  regeneratePacket = true,
}) {
  const transaction = await getWorkflowTransaction(rootDir, transactionNo);
  if (!transaction) {
    throw new Error("ไม่พบธุรกรรม");
  }
  // Cancellation state is stored in the transaction snapshot when running on
  // Cloud Run. Its local sidecar may not exist on a fresh instance, so a
  // normal progress refresh must not derive and overwrite that durable state.
  if (["cancellation_pending", "cancelled"].includes(transaction.status) && transaction.cancellation) {
    return getWorkflowTransactionDetail(rootDir, transactionNo);
  }
  await assertWorkflowCancellationBarrier(rootDir, transaction);

  const childDocuments = await findWorkflowChildDocuments(rootDir, transactionNo);
  const updated = await withWorkflowMutationGate(rootDir, transactionNo, async () => {
    const latest = await getWorkflowTransaction(rootDir, transactionNo);
    if (!latest) throw new Error("ไม่พบธุรกรรม");
    await assertWorkflowCancellationBarrier(rootDir, latest);
    const refreshed = { ...deriveWorkflowProgress(latest, childDocuments), updatedAt: now() };
    await persistWorkflowTransaction(rootDir, refreshed, childDocuments);
    return refreshed;
  });

  // childDocuments is derived, not persisted state (see persistWorkflowTransaction
  // above, which only ever writes `updated`) — attached here, after persisting,
  // so the caller gets the same shape getWorkflowTransactionDetail returns
  // without a second, redundant findWorkflowChildDocuments scan.
  const formattedChildDocuments = childDocuments.map(formatWorkflowChildDocumentForResponse);

  // The packet PDF is a summary/index over the transaction and its child
  // documents as they stand right now — when regenerated (after the
  // transaction record above has already been persisted, so a packet
  // failure never leaves derived progress half-written) it always overwrites
  // the same fixed file name, so there is only ever one packet per
  // transaction to serve or link to. When regeneratePacket is false, the
  // Python subprocess is never spawned at all — whatever packet (if any) was
  // last generated stays on disk untouched and is still reported below via
  // pdfFiles.
  let packetResult = { ok: true };
  if (regeneratePacket) {
    await refreshOutdatedChildPdfs(rootDir, childDocuments);
    const absoluteFolderPath = path.join(rootDir, updated.folderPath);
    packetResult = await generatePacketPdfSafely(packetGenerator, {
      rootDir,
      transaction: updated,
      childDocuments,
      companySettingsResolver,
      outputPath: path.join(absoluteFolderPath, "pdf", WORKFLOW_PACKET_PDF_FILE_NAME),
    });
    updated.packet = await recordPacketState(rootDir, transactionNo, childDocuments, packetResult, now);
  }

  const pdfFiles = await listWorkflowTransactionPdfFiles(rootDir, updated.folderPath, updated.transactionNo);

  return {
    ...updated,
    childDocuments: formattedChildDocuments,
    pdfFiles,
    // Present only on failure — a successful (or skipped) generation never
    // adds this key — so the page/caller can tell "no packet yet" from
    // "packet generation just failed" without inferring it from a missing
    // pdfFiles entry.
    ...(packetResult.ok ? {} : { packetError: packetResult.error }),
  };
}

const WORKFLOW_TRANSACTION_INCOMPLETE_MESSAGE = "ยังไม่เสร็จสิ้นทุกขั้นตอนของ Workflow";

// Thrown by completeWorkflowTransaction's beforeCommit guard below, caught by
// that same function (never let to escape it), to recognize *this specific*
// outcome — a concurrent completion call already won — as opposed to any
// other rejection persistWorkflowTransaction's write might raise.
const WORKFLOW_TRANSACTION_ALREADY_COMPLETED_RACE = "__workflow_transaction_already_completed_race__";

function isWorkflowTransactionFullyCompleted(steps = []) {
  return steps.length > 0 && steps.every((step) => step.workflowStatus === "completed");
}

// Shared by completeWorkflowTransaction's own idempotent-repeat path and its
// beforeCommit race-lost path: both mean "someone (possibly this exact call,
// on a retry) already finished completing this transaction — hand back its
// real state instead of doing anything more."
async function buildCompletedWorkflowTransactionSnapshot(rootDir, transaction) {
  const childDocuments = await findWorkflowChildDocuments(rootDir, transaction.transactionNo);
  const pdfFiles = await listWorkflowTransactionPdfFiles(rootDir, transaction.folderPath, transaction.transactionNo);
  return {
    ...transaction,
    childDocuments: childDocuments.map(formatWorkflowChildDocumentForResponse),
    pdfFiles,
    driveSync: transaction.driveSync || { syncStatus: "not_required" },
  };
}

// Closes the workflow: refuses unless every step is completed, stamps the
// audit trail, regenerates the markdown/packet, and — governed by the
// syncGoogleDrive toggle snapshotted onto the transaction at start time, not
// a live template lookup — runs Drive sync automatically. There is no
// workflow-level Sheets sync here or anywhere in this file (decision D6):
// child documents (expense request, substitute receipt) already write their
// own Sheets rows for the real amounts, and one transaction bundles several
// of those documents covering the *same* money, so a workflow-level row
// would double- or triple-count it in the monthly sheet.
async function completeWorkflowTransaction({
  rootDir,
  transactionNo,
  completedBy = "",
  now = () => new Date().toISOString(),
  driveUploader = uploadFilesToGoogleDrive,
  packetGenerator = generateWorkflowPacketPdf,
  companySettingsResolver,
  // false leaves Drive untouched even when the template asks for it: the
  // assistant syncs only after the owner answers, as its own command.
  autoSyncDrive = true,
}) {
  const transaction = await getWorkflowTransaction(rootDir, transactionNo);
  if (!transaction) throw new Error("ไม่พบธุรกรรม");
  await assertWorkflowCancellationBarrier(rootDir, transaction);

  // A repeat completion call (retry, double-click, replayed request) is a
  // true no-op: completedAt/completedBy are the audit record of who closed
  // the transaction and when, so they must not be overwritten, and no
  // duplicate history entry is added. This is checked on completedAt, not on
  // transaction.status — deriveWorkflowProgress (used by refresh) already
  // reports status "completed" once every step is done, *before* anyone has
  // actually called this function, so status alone cannot distinguish "ready
  // to complete" from "already completed".
  if (transaction.completedAt) {
    return buildCompletedWorkflowTransactionSnapshot(rootDir, transaction);
  }

  const childDocuments = await findWorkflowChildDocuments(rootDir, transactionNo);
  const derived = deriveWorkflowProgress(transaction, childDocuments);
  if (!isWorkflowTransactionFullyCompleted(derived.steps)) {
    throw new Error(WORKFLOW_TRANSACTION_INCOMPLETE_MESSAGE);
  }

  const completedAt = now();
  const updated = {
    ...derived,
    status: "completed",
    completedAt,
    completedBy: completedBy || "",
    statusHistory: [
      ...(Array.isArray(transaction.statusHistory) ? transaction.statusHistory : []),
      {
        fromStatus: transaction.status,
        toStatus: "completed",
        changedAt: completedAt,
        note: "completed",
        actor: completedBy || "",
      },
    ],
    updatedAt: completedAt,
    // Set here (rather than left undefined) when the toggle is off, so the
    // page can tell "not needed" apart from "not yet synced" even before any
    // Drive call is attempted below.
    driveSync: derived.templateSnapshot?.syncGoogleDrive ? undefined : { syncStatus: "not_required" },
  };

  // The steps above (loading the transaction, scanning child documents,
  // deriving progress) are all awaited I/O a concurrent .../complete request
  // can land in. Re-verified immediately before the actual commit write
  // (persistWorkflowTransaction's beforeCommit, called after its own mkdir
  // calls) rather than only here, so a call that loses this race yields to
  // the winner instead of overwriting its audit stamp or double-appending
  // history.
  let lostRace = false;
  try {
    await withWorkflowMutationGate(rootDir, transactionNo, async () => {
      await assertWorkflowMutationAllowed(rootDir, transactionNo);
      await persistWorkflowTransaction(rootDir, updated, childDocuments, {
        beforeCommit: async () => {
          await assertWorkflowMutationAllowed(rootDir, transactionNo);
          const latest = await getWorkflowTransaction(rootDir, transactionNo);
          if (latest?.completedAt) {
            lostRace = true;
            throw new Error(WORKFLOW_TRANSACTION_ALREADY_COMPLETED_RACE);
          }
        },
      });
    });
  } catch (error) {
    if (lostRace) {
      const latest = await getWorkflowTransaction(rootDir, transactionNo);
      return buildCompletedWorkflowTransactionSnapshot(rootDir, latest);
    }
    throw error;
  }

  const formattedChildDocuments = childDocuments.map(formatWorkflowChildDocumentForResponse);
  const absoluteFolderPath = path.join(rootDir, updated.folderPath);
  await refreshOutdatedChildPdfs(rootDir, childDocuments);
  const packetResult = await generatePacketPdfSafely(packetGenerator, {
    rootDir,
    transaction: updated,
    childDocuments,
    companySettingsResolver,
    outputPath: path.join(absoluteFolderPath, "pdf", WORKFLOW_PACKET_PDF_FILE_NAME),
  });
  updated.packet = await recordPacketState(rootDir, transactionNo, childDocuments, packetResult, now);

  if (autoSyncDrive && updated.templateSnapshot?.syncGoogleDrive) {
    // syncWorkflowTransactionToDrive never throws past itself (a failed
    // upload becomes a sync_failed status, not a rejected completion) — see
    // its own definition below — so a missing/expired Drive connection never
    // turns a legitimate completion into a 400.
    updated.driveSync = await syncWorkflowTransactionToDrive({ rootDir, transactionNo, driveUploader, now });
  }

  const pdfFiles = await listWorkflowTransactionPdfFiles(rootDir, updated.folderPath, updated.transactionNo);

  return {
    ...updated,
    childDocuments: formattedChildDocuments,
    pdfFiles,
    ...(packetResult.ok ? {} : { packetError: packetResult.error }),
  };
}

// A document never sources prefill data from its own step (the
// siblingDocuments filter below) — mainly relevant if a step is ever
// re-opened after already having a child document. The HTTP route for this
// (GET /api/workflow-transactions/:transactionNo/prefill) is wired in a later
// task, the same way Task 5's storage functions waited for their route.
// The evidence files the documents of a workflow say they have but that are not stored.
async function missingWorkflowFiles(rootDir, transactionNo) {
  return (await findWorkflowChildDocuments(rootDir, transactionNo)).flatMap((doc) => {
    const stored = new Set((doc.rawFiles || []).map((file) => file.name));
    return (doc.expectedRawFiles || []).filter((name) => !stored.has(name));
  });
}

async function getWorkflowTransactionPrefill({ rootDir, transactionNo, documentKind, stepId }) {
  const transaction = await getWorkflowTransaction(rootDir, transactionNo);
  if (!transaction) throw new Error("ไม่พบ Workflow transaction");

  const step = transaction.steps.find((item) => item.stepId === stepId);
  if (!step) throw new Error("ไม่พบขั้นตอนนี้ใน Workflow");
  if (documentKind && documentKind !== step.documentKind) {
    throw new Error("ประเภทเอกสารไม่ตรงกับขั้นตอนนี้");
  }

  const childDocuments = await findWorkflowChildDocuments(rootDir, transactionNo);
  const siblingDocuments = childDocuments.filter((doc) => doc.workflowStepId !== stepId);
  const { context, sources, receiptDate } = buildWorkflowPrefillContext(siblingDocuments, step.documentKind);
  const availableGroups = (RECEIVABLE_PREFILL_GROUPS[step.documentKind] || [])
    .filter((group) => Object.prototype.hasOwnProperty.call(sources, group));

  return { context, sources, availableGroups, ...(receiptDate ? { receiptDate } : {}) };
}

async function getWorkflowTransactionFile({ rootDir, transactionNo, section, fileName }) {
  if (!transactionNo) throw new Error("ไม่มีเลขที่ธุรกรรม");
  if (!["pdf"].includes(section)) throw new Error("ส่วนไฟล์ไม่ถูกต้อง");
  if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
    throw new Error("ชื่อไฟล์ไม่ถูกต้อง");
  }

  const transaction = await getWorkflowTransaction(rootDir, transactionNo);
  if (!transaction) throw new Error("ไม่พบธุรกรรม");

  const baseDir = path.resolve(rootDir, transaction.folderPath, section);
  const absolutePath = assertPathWithinDirectory(baseDir, path.resolve(baseDir, fileName), "ชื่อไฟล์ไม่ถูกต้อง");

  return { absolutePath, fileName, section };
}

async function syncExpenseRequestToDrive({
  rootDir,
  requestNo,
  driveUploader = uploadFilesToGoogleDrive,
  now = () => new Date().toISOString(),
}) {
  if (!requestNo) throw new Error("Missing expense request number");

  const request = await getSubmittedExpenseRequestRecord(rootDir, requestNo);
  if (!request) throw new Error("Expense request not found");
  await assertWorkflowMutationAllowed(rootDir, request.payload?.transactionNo || request.transactionNo);

  const transactionNo = request.payload?.transactionNo || request.transactionNo;
  try {
    return await withWorkflowMutationLease(rootDir, transactionNo, async () => {
      try {
        await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
        const uploadResult = await uploadStandaloneDocumentToDrive({
          rootDir,
          documentKind: "expense_request",
          documentNo: requestNo,
          accountingMonth: request.accountingMonth || request.payload?.accountingMonth || getAccountingMonthFromRequestNo(requestNo),
          folderPath: request.folderPath,
          driveUploader,
          now,
        });
        await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
        const syncedAt = now();
        const metadata = {
          layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION, requestNo, syncStatus: "synced", driveFolderId: uploadResult.driveFolderId,
          driveFolderUrl: uploadResult.driveFolderUrl, drivePath: uploadResult.drivePath,
          uploadedFileCount: uploadResult.uploadedFileCount, syncedAt, updatedAt: syncedAt,
        };
        await withWorkflowMutationGate(rootDir, transactionNo, async () => {
          await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
          await writeDriveSyncMetadata(rootDir, request.folderPath, metadata);
        });
        return metadata;
      } catch (error) {
        const message = error.message || "Google Drive sync failed";
        const failedMetadata = { layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION, requestNo, syncStatus: "sync_failed", error: message, updatedAt: now() };
        await withWorkflowMutationGate(rootDir, transactionNo, async () => {
          await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
          await writeDriveSyncMetadata(rootDir, request.folderPath, failedMetadata);
        });
        throw new Error(message);
      }
    });
  } catch (error) {
    throw error;
  }
}

async function syncSubstituteReceiptToDrive({
  rootDir,
  receiptNo,
  driveUploader = uploadFilesToGoogleDrive,
  now = () => new Date().toISOString(),
}) {
  if (!receiptNo) throw new Error("Missing substitute receipt number");

  const receipt = await getSubmittedSubstituteReceipt(rootDir, receiptNo);
  await assertWorkflowMutationAllowed(rootDir, receipt.payload?.transactionNo);
  const transactionNo = receipt.payload?.transactionNo;
  return withWorkflowMutationLease(rootDir, transactionNo, async () => {
    try {
      await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
      const uploadResult = await uploadStandaloneDocumentToDrive({
        rootDir,
        documentKind: "substitute_receipt",
        documentNo: receiptNo,
        accountingMonth: receipt.accountingMonth || receipt.payload?.accountingMonth || getAccountingMonthFromReceiptNo(receiptNo),
        folderPath: receipt.folderPath,
        driveUploader,
        now,
      });
      await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
      const syncedAt = now();
      const metadata = {
        layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION, receiptNo, syncStatus: "synced", driveFolderId: uploadResult.driveFolderId,
        driveFolderUrl: uploadResult.driveFolderUrl, drivePath: uploadResult.drivePath,
        uploadedFileCount: uploadResult.uploadedFileCount, syncedAt, updatedAt: syncedAt,
      };
      await withWorkflowMutationGate(rootDir, transactionNo, async () => {
        await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
        await writeDriveSyncMetadata(rootDir, receipt.folderPath, metadata);
      });
      return metadata;
    } catch (error) {
      const failedMetadata = {
        layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION, receiptNo, syncStatus: "sync_failed", error: error.message || "Google Drive sync failed",
        syncedAt: "", updatedAt: now(),
      };
      await withWorkflowMutationGate(rootDir, transactionNo, async () => {
        await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
        await writeDriveSyncMetadata(rootDir, receipt.folderPath, failedMetadata);
      });
      throw error;
    }
  });
}

// Turns an uploader/Drive error into the Thai sentence a user reads. The two
// errors a user can fix themselves -- no Google Drive config, or never logged
// in (the state this app ships in: uploadFolderToGoogleDrive throws these
// before it makes any network call) -- get a Thai explanation with the way
// out; anything else is labelled as a Google Drive error. The original text
// is always kept so the failure can still be diagnosed. An error that is
// already Thai (this file's own validation messages) passes through as is.
const THAI_CHARACTER_PATTERN = /[\u0E00-\u0E7F]/;

function describeDriveSyncError(rawMessage) {
  const raw = String(rawMessage || "").trim();
  if (!raw) return "ซิงก์ Google Drive ไม่สำเร็จ";
  if (/invalid_grant/i.test(raw)) {
    return `การเข้าสู่ระบบ Google Drive หมดอายุหรือถูกเพิกถอน — ไปที่เมนู "ตั้งค่า Google Drive" แล้วกดเข้าสู่ระบบใหม่ (${raw})`;
  }
  if (/not configured/i.test(raw)) {
    return `ยังไม่ได้ตั้งค่า Google Drive — ไปที่เมนู "ตั้งค่า Google Drive" ใส่ Client ID/Secret แล้วเข้าสู่ระบบ (${raw})`;
  }
  if (/not authenticated/i.test(raw)) {
    return `ยังไม่ได้เข้าสู่ระบบ Google Drive — ไปที่เมนู "ตั้งค่า Google Drive" แล้วกดเข้าสู่ระบบ (${raw})`;
  }
  if (THAI_CHARACTER_PATTERN.test(raw)) return raw;
  return `เกิดข้อผิดพลาดจาก Google Drive: ${raw}`;
}

const WORKFLOW_DOCUMENT_DRIVE_SYNC_REQUIRES_COMPLETED_MESSAGE = "ต้องกดเสร็จสิ้นเอกสารก่อน จึงจะซิงก์ Google Drive ได้";

// The standalone Drive sync for the five lightweight kinds (purchase_order,
// payment_voucher, cash_spend_declaration, payee_acknowledgement,
// goods_receipt), in the same shape as syncExpenseRequestToDrive/
// syncSubstituteReceiptToDrive above: a stubbable driveUploader, the result
// written to the document's own data/drive-sync.json, and a failure recorded
// there as sync_failed *before* it is re-thrown -- the route turns that into a
// Thai 400 naming the document, and syncWorkflowTransactionToDrive turns it
// into that document's per-document entry.
//
// Only a completed document can sync. Completed is the one state
// saveWorkflowDocument refuses to edit, so what reaches Drive cannot go stale
// behind the user's back; a draft can still change, and re-uploading a changed
// one would put a second copy of every file in Drive (the uploader is not
// idempotent -- see syncWorkflowChildDocumentToDrive below).
async function syncWorkflowDocumentToDrive({
  rootDir,
  documentKind,
  documentNo,
  driveUploader = uploadFilesToGoogleDrive,
  now = () => new Date().toISOString(),
}) {
  if (!LIGHTWEIGHT_DOCUMENT_KINDS.includes(documentKind)) throw new Error("ประเภทเอกสารไม่ถูกต้อง");
  if (!documentNo) throw new Error("ไม่มีเลขที่เอกสาร");

  const record = await getWorkflowDocument(rootDir, documentKind, documentNo);
  if (!record) throw new Error("ไม่พบเอกสาร");
  await assertWorkflowMutationAllowed(rootDir, record.payload?.transactionNo || record.transactionNo);
  if (record.status !== "completed") throw new Error(WORKFLOW_DOCUMENT_DRIVE_SYNC_REQUIRES_COMPLETED_MESSAGE);

  // Defense in depth, as on every other path that turns a stored folderPath
  // into a filesystem location: the uploader reads rootDir/folderPath
  // recursively, so it must never be pointed outside rootDir.
  assertPathWithinDirectory(rootDir, path.join(rootDir, record.folderPath || ""), "ที่อยู่โฟลเดอร์เอกสารไม่ถูกต้อง");

  const transactionNo = record.payload?.transactionNo || record.transactionNo;
  return withWorkflowMutationLease(rootDir, transactionNo, async () => {
    try {
      await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
      const uploadResult = await uploadStandaloneDocumentToDrive({
        rootDir,
        documentKind,
        documentNo,
        accountingMonth: record.accountingMonth || record.payload?.accountingMonth,
        folderPath: record.folderPath,
        driveUploader,
        now,
      });
      await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
      const syncedAt = now();
      const metadata = {
        layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION, documentKind, documentNo, syncStatus: "synced", driveFolderId: uploadResult.driveFolderId,
        driveFolderUrl: uploadResult.driveFolderUrl, drivePath: uploadResult.drivePath,
        uploadedFileCount: uploadResult.uploadedFileCount, syncedAt, updatedAt: syncedAt,
      };
      await withWorkflowMutationGate(rootDir, transactionNo, async () => {
        await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
        await writeDriveSyncMetadata(rootDir, record.folderPath, metadata);
      });
      return metadata;
    } catch (error) {
      await withWorkflowMutationGate(rootDir, transactionNo, async () => {
        await assertWorkflowCancellationBarrierByNumber(rootDir, transactionNo);
        await writeDriveSyncMetadata(rootDir, record.folderPath, {
          layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION, documentKind, documentNo, syncStatus: "sync_failed", error: error.message || "Google Drive sync failed", syncedAt: "", updatedAt: now(),
        });
      });
      throw error;
    }
  });
}

// documentKind -> standalone Drive sync actions. These remain available for
// documents created outside a workflow. A workflow transaction deliberately
// uses one bundle upload below so its child PDFs and evidence never scatter
// into separate Drive folders.
const DOCUMENT_DRIVE_SYNC_ACTIONS = Object.freeze({
  expense_request: ({ documentNo, ...options }) => syncExpenseRequestToDrive({ ...options, requestNo: documentNo }),
  substitute_receipt: ({ documentNo, ...options }) => syncSubstituteReceiptToDrive({ ...options, receiptNo: documentNo }),
  ...Object.fromEntries(LIGHTWEIGHT_DOCUMENT_KINDS.map((documentKind) => [
    documentKind,
    (options) => syncWorkflowDocumentToDrive({ ...options, documentKind }),
  ])),
});

const WORKFLOW_TRANSACTION_FOLDER_WAITING_MESSAGE = "ยังไม่ได้ส่ง — จะส่งเมื่อเอกสารย่อยขึ้น Google Drive ครบทุกฉบับ";

function driveSyncDocumentName(documentKind, documentNo) {
  return `${getDocumentTypeDefinition(documentKind)?.label || documentKind} ${documentNo || ""}`.trim();
}

// The files of a workflow and where each goes. A monthly set also names its folders, so a
// bill has one even when all its evidence is shared, and asks for a check after the upload.
async function buildWorkflowDriveManifest(rootDir, transaction, orderedChildren) {
  const files = [];
  const request = orderedChildren.find((doc) => doc.expenseSet);
  const bills = request ? billFolders(request) : null;
  const problems = [];
  const numberOf = (documentKind) => orderedChildren.filter((doc) => doc.documentKind === documentKind).map((doc) => normalizeDocumentWorkflowStatus(doc).documentNo)[0];
  for (const doc of orderedChildren) {
    const { documentNo } = normalizeDocumentWorkflowStatus(doc);
    if (!documentNo) throw new Error(`ไม่พบเลขที่เอกสารในขั้นตอน ${doc.workflowStepId || ""}`);
    const [pdfFiles, rawFiles] = await Promise.all([
      listPdfFiles(rootDir, doc.folderPath),
      listRawFiles(rootDir, doc.folderPath),
    ]);
    if (bills) {
      const names = rawFiles.map((file) => file.name);
      problems.push(...(doc.expectedRawFiles || []).filter((name) => !names.includes(name)).map((name) => `${documentNo}: ไม่พบไฟล์ ${name}`),
        ...(doc === request ? bills.problems(names) : []));
    }
    for (const file of pdfFiles) {
      files.push({ absolutePath: file.absolutePath, relativePath: driveFileName(documentNo, file.name) });
    }
    for (const file of rawFiles) {
      // Named after the document that shows it.
      const shownAt = doc.expenseSet && numberOf(shownOn(doc, file.name)) || documentNo;
      const folder = ["raw", bills?.placeOfOwn(doc, file.name).folder].filter(Boolean).join("/");
      files.push({ absolutePath: file.absolutePath, relativePath: `${folder}/${driveFileName(shownAt, file.name)}` });
    }
  }
  if (problems.length) throw new Error(`หลักฐานของชุดไม่ครบหรือไม่ตรงกับบิล จึงยังไม่ส่งขึ้น Google Drive: ${problems.join(", ")}`);

  const [packetFiles, transactionRawFiles] = await Promise.all([
    listPdfFiles(rootDir, transaction.folderPath),
    listRawFiles(rootDir, transaction.folderPath),
  ]);
  for (const file of packetFiles) {
    files.push({ absolutePath: file.absolutePath, relativePath: sanitizeDriveName(file.name, WORKFLOW_PACKET_PDF_FILE_NAME) });
  }
  for (const file of transactionRawFiles) {
    files.push({ absolutePath: file.absolutePath, relativePath: `raw/${driveFileName(transaction.transactionNo, file.name)}` });
  }
  if (!files.length) throw new Error(`ไม่พบไฟล์สำหรับ workflow ${transaction.transactionNo}`);
  return { files, ...(bills && { folders: bills.folders.map((folder) => `raw/${folder}`), checkAfterwards: true }) };
}

// Upload a workflow as one Drive bundle. This is intentionally independent of
// standalone sync: a workflow has one root folder containing every child PDF,
// every evidence file under raw/, and the packet PDF. In a monthly set raw/ has a folder
// for every bill.
async function runWorkflowTransactionDriveSync({ rootDir, transactionNo, driveUploader, now }) {
  if (!transactionNo) throw new Error("ไม่มีเลขที่ธุรกรรม");

  const transaction = await getWorkflowTransaction(rootDir, transactionNo);
  if (!transaction) throw new Error("ไม่พบธุรกรรม");
  await assertWorkflowCancellationBarrier(rootDir, transaction);
  if (transaction.status !== "completed") {
    throw new Error("ต้องปิดงาน Workflow ให้เสร็จสิ้นก่อนจึงจะซิงก์ Google Drive ได้");
  }

  const childDocuments = await findWorkflowChildDocuments(rootDir, transactionNo);
  const stepOrder = new Map((transaction.steps || []).map((step, index) => [step.stepId, index]));
  const orderedChildren = [...childDocuments].sort((a, b) => (
    (stepOrder.get(a.workflowStepId) ?? Number.MAX_SAFE_INTEGER) - (stepOrder.get(b.workflowStepId) ?? Number.MAX_SAFE_INTEGER)
  ));

  const documentEntries = orderedChildren.map((doc) => {
    const { documentNo } = normalizeDocumentWorkflowStatus(doc);
    return { documentKind: doc.documentKind, documentNo: documentNo || "", workflowStepId: doc.workflowStepId || "" };
  });
  return withWorkflowMutationLease(rootDir, transactionNo, async () => {
    await assertWorkflowCancellationBarrier(rootDir, transaction);
    if (transaction.driveSync?.layoutVersion === GOOGLE_DRIVE_LAYOUT_VERSION
      && transaction.driveSync.syncStatus === "synced") return transaction.driveSync;

    let uploadResult;
    let errorInfo = null;
    try {
      const manifest = await buildWorkflowDriveManifest(rootDir, transaction, orderedChildren);
      uploadResult = await driveUploader({
        rootDir,
        drivePath: workflowDrivePath(transaction),
        ...manifest,
        layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION,
        now,
      });
    } catch (error) {
      const raw = error.message || "Google Drive sync failed";
      errorInfo = { error: raw, message: describeDriveSyncError(raw) };
    }

    const finishedAt = now();
    const synced = !errorInfo;
    const transactionFolder = synced
      ? {
        layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION,
        syncStatus: "synced",
        alreadySynced: false,
        driveFolderId: uploadResult.driveFolderId || "",
        driveFolderUrl: uploadResult.driveFolderUrl || "",
        drivePath: uploadResult.drivePath || "",
        uploadedFileCount: uploadResult.uploadedFileCount || 0,
        syncedAt: uploadResult.syncedAt || finishedAt,
      }
      : { layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION, syncStatus: "sync_failed", ...errorInfo };
    const documents = documentEntries.map((doc) => ({
      ...doc,
      layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION,
      syncStatus: synced ? "synced" : "sync_failed",
      driveFolderUrl: synced ? transactionFolder.driveFolderUrl : "",
      drivePath: synced ? transactionFolder.drivePath : "",
      ...(synced ? { syncedAt: transactionFolder.syncedAt } : { error: errorInfo.error, message: errorInfo.message }),
    }));
    const failureSummary = synced ? {} : {
      error: errorInfo.error,
      message: `สำเร็จ 0 จาก ${documents.length} เอกสาร ยังไม่สำเร็จ:\n${documents.map((doc) => `- ${driveSyncDocumentName(doc.documentKind, doc.documentNo)}: ${doc.message}`).join("\n")}\n- โฟลเดอร์ธุรกรรม ${transaction.transactionNo}: ${transactionFolder.message}`,
    };
    const metadata = {
      layoutVersion: GOOGLE_DRIVE_LAYOUT_VERSION,
      syncStatus: synced ? "synced" : "sync_failed",
      ...failureSummary,
      syncedDocumentCount: synced ? documents.length : 0,
      totalDocumentCount: documents.length,
      documents,
      transactionFolder,
      ...(synced ? {
        driveFolderId: transactionFolder.driveFolderId,
        driveFolderUrl: transactionFolder.driveFolderUrl,
        drivePath: transactionFolder.drivePath,
        uploadedFileCount: transactionFolder.uploadedFileCount,
      } : {}),
      syncedAt: synced ? finishedAt : "",
      updatedAt: finishedAt,
    };

    await withWorkflowMutationGate(rootDir, transactionNo, async () => {
      const latest = await getWorkflowTransaction(rootDir, transactionNo);
      if (!latest) throw new Error("ไม่พบธุรกรรม");
      await assertWorkflowCancellationBarrier(rootDir, latest);
      await persistWorkflowTransaction(
        rootDir,
        { ...latest, driveSync: metadata, updatedAt: finishedAt },
        childDocuments,
      );
    });

    return metadata;
  });
}

// One sync per transaction at a time. The uploader is not idempotent, so two
// overlapping runs for the same transaction (a double-click, the manual button
// racing completion's automatic sync, a replayed request) would each upload
// the same not-yet-synced documents and duplicate them in Drive. A call that
// arrives while one is already running gets that run's result instead.
const workflowTransactionDriveSyncsInFlight = new Map();

async function syncWorkflowTransactionToDrive({
  rootDir,
  transactionNo,
  driveUploader = uploadFilesToGoogleDrive,
  now = () => new Date().toISOString(),
}) {
  const key = `${path.resolve(rootDir)}\n${transactionNo}`;
  const running = workflowTransactionDriveSyncsInFlight.get(key);
  if (running) return running;

  const run = runWorkflowTransactionDriveSync({ rootDir, transactionNo, driveUploader, now });
  workflowTransactionDriveSyncsInFlight.set(key, run);
  try {
    return await run;
  } finally {
    workflowTransactionDriveSyncsInFlight.delete(key);
  }
}

module.exports = {
  getPythonExecutable,
  missingWorkflowFiles,
  returnDocumentToDraft,
  readRequestRef,
  withWorkflowMutationGate,
  assertWorkflowMutationAllowed,
  normalizeExpensePayloadForWrite,
  normalizeSubstituteReceiptPayloadForWrite,
  approveExpenseRequest,
  reviewExpenseRequest,
  approveSubstituteReceipt,
  approveWorkflowDocument,
  assertPathWithinDirectory,
  assertVendorSelection,
  buildVendorSnapshot,
  buildWorkflowTransactionSheetEntry,
  cancelWorkflowTransaction,
  describeDriveSyncError,
  DOCUMENT_DRIVE_SYNC_ACTIONS,
  completeExpenseRequest,
  completeSubstituteReceipt,
  completeWorkflowDocument,
  completeWorkflowTransaction,
  rejectExpenseRequest,
  rejectSubstituteReceipt,
  findLightweightWorkflowDocuments,
  findVendorMatches,
  findWorkflowChildDocuments,
  readExpenseRequestChildDocument,
  getExpenseDraft,
  getLegacyExpenseDraftFile,
  getExpenseRequestFile,
  getSubstituteReceiptFile,
  getSubmittedExpenseRequest,
  getNextExpenseRequestInfo,
  getNextSubstituteReceiptInfo,
  getNextWorkflowDocumentInfo,
  getNextWorkflowTransactionInfo,
  getSubstituteReceiptDraft,
  getLegacySubstituteReceiptDraftFile,
  getSubmittedSubstituteReceipt,
  getWorkflowDocument,
  getWorkflowDocumentFiles,
  getWorkflowDocumentFile,
  getWorkflowTemplate,
  getWorkflowTransaction,
  getWorkflowTransactionDetail,
  getWorkflowTransactionFile,
  WORKFLOW_PACKET_PDF_FILE_NAME,
  getWorkflowTransactionPrefill,
  getVendorById,
  groupUploadsByEvidence,
  listExpenseRequests,
  listExpenseDrafts,
  listSubstituteReceipts,
  listWorkflowDocumentTypes,
  listWorkflowDocumentSummaries,
  listWorkflowDocuments,
  listDocumentPayloads,
  listWorkflowTemplates,
  listWorkflowTransactions,
  listVendors,
  normalizeVendorInput,
  parseMultipartForm,
  parseWorkflowDocumentListFilters,
  persistWorkflowTransaction,
  receiveSubstituteReceiptStock,
  rejectWorkflowDocument,
  refreshWorkflowTransaction,
  resolveWorkflowSheetExpenseSource,
  saveExpenseDraft,
  saveExpenseSubmission,
  saveSubstituteReceiptDraft,
  saveSubstituteReceiptSubmission,
  saveWorkflowDocument,
  submitWorkflowDocument,
  updateVendor,
  vendorSnapshotFromRecord,
  createVendor,
  saveWorkflowTemplate,
  startWorkflowTransaction,
  syncExpenseRequestToDrive,
  syncSubstituteReceiptToDrive,
  syncWorkflowDocumentToDrive,
  syncWorkflowTransactionToDrive,
  syncWorkflowTransactionToSheets,
  refreshWorkflowDocumentCompanySettings,
  workflowDocumentPdfRefresh,
  writeWorkflowDocumentFiles,
};
