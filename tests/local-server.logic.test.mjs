import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import companySettingsLogic from "../forms/company-settings.logic.js";
import inventoryLogic from "../forms/inventory.logic.js";
import serverLogic from "../forms/local-server.logic.js";

const execFileAsync = promisify(execFile);
const { saveCompanySettings } = companySettingsLogic;
const {
  createProduct,
  createStockSku,
  getStockCard,
  listStockMovementsByReference,
} = inventoryLogic;
const {
  approveExpenseRequest,
  approveSubstituteReceipt,
  rejectExpenseRequest,
  rejectSubstituteReceipt,
  completeExpenseRequest,
  completeSubstituteReceipt,
  getExpenseDraft,
  getLegacyExpenseDraftFile,
  getExpenseRequestFile,
  getNextExpenseRequestInfo,
  getNextSubstituteReceiptInfo,
  getSubstituteReceiptDraft,
  getLegacySubstituteReceiptDraftFile,
  getSubmittedSubstituteReceipt,
  getSubmittedExpenseRequest,
  listExpenseRequests,
  listExpenseDrafts,
  listSubstituteReceipts,
  parseMultipartForm,
  receiveSubstituteReceiptStock,
  saveExpenseDraft,
  saveExpenseSubmission,
  saveSubstituteReceiptDraft,
  saveSubstituteReceiptSubmission,
  syncSubstituteReceiptToDrive,
  syncExpenseRequestToDrive,
  resolveWorkflowSheetExpenseSource,
  buildWorkflowTransactionSheetEntry,
  getWorkflowTransactionDetail,
  getWorkflowTransaction,
  listWorkflowTransactions,
  listWorkflowTemplates,
  saveWorkflowTemplate,
  startWorkflowTransaction,
  completeWorkflowTransaction,
  cancelWorkflowTransaction,
  syncWorkflowTransactionToSheets,
} = serverLogic;

test("syncWorkflowTransactionToSheets uses the completed REQ as one parent-keyed row", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-sheets-"));
  const transactionNo = "TXN-2026-09-0001";
  const transactionFolder = "documents/2026/09/workflow-transactions/TXN-2026-09-0001";
  const requestFolder = "documents/2026/09/expense-requests/REQ-2026-09-0001";
  try {
    await mkdir(join(rootDir, transactionFolder, "data"), { recursive: true });
    await mkdir(join(rootDir, requestFolder, "data"), { recursive: true });
    await writeFile(join(rootDir, transactionFolder, "data", "workflow-transaction.json"), JSON.stringify({
      transactionNo, accountingMonth: "2026-09", folderPath: transactionFolder, completedAt: "2026-09-10T00:00:00.000Z",
      steps: [{ stepId: "expense", documentKind: "expense_request" }],
    }));
    await writeFile(join(rootDir, requestFolder, "data", "submission.json"), JSON.stringify({
      requestNo: "REQ-2026-09-0001", accountingMonth: "2026-09", transactionNo, folderPath: requestFolder,
      requestTitle: "ค่าใช้จ่าย", paymentTargetName: "ร้านค้า", workflowStepId: "expense",
      totals: { amountBeforeVat: "100.00", vatAmount: "7.00", grossAmount: "107.00", withholdingTax: "0.00", netPayment: "107.00" },
    }));
    const indexLogic = await import("../forms/document-index.logic.js");
    indexLogic.default.indexDocument(rootDir, { documentKind: "workflow_transaction", documentNo: transactionNo, accountingMonth: "2026-09", folderPath: transactionFolder });
    indexLogic.default.indexDocument(rootDir, { documentKind: "expense_request", documentNo: "REQ-2026-09-0001", accountingMonth: "2026-09", folderPath: requestFolder, transactionNo });
    let preflightCalls = 0;
    let recorderCalls = 0;
    const options = {
      rootDir, transactionNo, now: () => "2026-09-11T00:00:00.000Z",
      conflictChecker: async ({ sourceKeys }) => { preflightCalls += 1; assert.deepEqual(sourceKeys, ["expense_request:REQ-2026-09-0001"]); return { conflicts: [], checkedLocations: [] }; },
      expenseRecorder: async ({ entry }) => { recorderCalls += 1; return { syncStatus: "synced", spreadsheetId: "sheet-id", spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-id", sheetName: "2026-09", rowNumber: 5, sourceKey: entry.sourceKey }; },
    };
    const [result, duplicate] = await Promise.all([syncWorkflowTransactionToSheets(options), syncWorkflowTransactionToSheets(options)]);
    assert.deepEqual(duplicate, result);
    assert.equal(preflightCalls, 1);
    assert.equal(recorderCalls, 1);
    assert.deepEqual(result, {
      syncStatus: "synced", sourceKey: "workflow_transaction:TXN-2026-09-0001", sourceDocumentKind: "expense_request", sourceDocumentNo: "REQ-2026-09-0001", sourceWorkflowStepId: "expense",
      spreadsheetId: "sheet-id", spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-id", sheetName: "2026-09", rowNumber: 5, syncedAt: "2026-09-11T00:00:00.000Z", updatedAt: "2026-09-11T00:00:00.000Z",
    });
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("syncWorkflowTransactionToSheets refuses an uncompleted transaction before external calls", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-sheets-guard-"));
  const transactionNo = "TXN-2026-09-0099";
  const folderPath = "documents/2026/09/workflow-transactions/TXN-2026-09-0099";
  try {
    await mkdir(join(rootDir, folderPath, "data"), { recursive: true });
    await writeFile(join(rootDir, folderPath, "data", "workflow-transaction.json"), JSON.stringify({ transactionNo, accountingMonth: "2026-09", folderPath, status: "completed" }));
    const indexLogic = await import("../forms/document-index.logic.js");
    indexLogic.default.indexDocument(rootDir, { documentKind: "workflow_transaction", documentNo: transactionNo, accountingMonth: "2026-09", folderPath });
    let calls = 0;
    await assert.rejects(() => syncWorkflowTransactionToSheets({ rootDir, transactionNo, conflictChecker: async () => { calls += 1; }, expenseRecorder: async () => { calls += 1; } }), /ต้องปิดงาน Workflow/);
    assert.equal(calls, 0);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

async function seedWorkflowSheetsFixture(rootDir, { includeSr = false } = {}) {
  const transactionNo = "TXN-2026-09-0042";
  const transactionFolder = "documents/2026/09/workflow-transactions/TXN-2026-09-0042";
  const requestFolder = "documents/2026/09/expense-requests/REQ-2026-09-0042";
  const receiptFolder = "documents/2026/09/substitute-receipts/SR-2026-09-0042";
  await mkdir(join(rootDir, transactionFolder, "data"), { recursive: true });
  await mkdir(join(rootDir, requestFolder, "data"), { recursive: true });
  if (includeSr) await mkdir(join(rootDir, receiptFolder, "data"), { recursive: true });
  const steps = [{ stepId: "req", documentKind: "expense_request" }, ...(includeSr ? [{ stepId: "sr", documentKind: "substitute_receipt", receiptType: "stock_purchase" }] : [])];
  await writeFile(join(rootDir, transactionFolder, "data", "workflow-transaction.json"), JSON.stringify({ transactionNo, accountingMonth: "2026-09", folderPath: transactionFolder, workflowTemplateId: "fixture-template", templateSnapshot: { templateId: "fixture-template", documentSteps: steps }, completedAt: "2026-09-10T00:00:00.000Z", steps }));
  await writeFile(join(rootDir, requestFolder, "data", "submission.json"), JSON.stringify({ requestNo: "REQ-2026-09-0042", accountingMonth: "2026-09", transactionNo, folderPath: requestFolder, requestTitle: "ค่าใช้จ่าย", paymentTargetName: "ร้านค้า", workflowStepId: "req", totals: { amountBeforeVat: "100.00", vatAmount: "7.00", grossAmount: "107.00", withholdingTax: "0.00", netPayment: "107.00" } }));
  if (includeSr) await writeFile(join(rootDir, receiptFolder, "data", "substitute-receipt.json"), JSON.stringify({ receiptNo: "SR-2026-09-0042", accountingMonth: "2026-09", transactionNo, folderPath: receiptFolder, receiptTitle: "ใบรับรอง", payeeName: "ร้านค้า", workflowStepId: "sr", totals: { totalAmount: "100.00" } }));
  const indexLogic = await import("../forms/document-index.logic.js");
  indexLogic.default.indexDocument(rootDir, { documentKind: "workflow_transaction", documentNo: transactionNo, accountingMonth: "2026-09", folderPath: transactionFolder });
  indexLogic.default.indexDocument(rootDir, { documentKind: "expense_request", documentNo: "REQ-2026-09-0042", accountingMonth: "2026-09", folderPath: requestFolder, transactionNo, workflowStepId: "req" });
  if (includeSr) indexLogic.default.indexDocument(rootDir, { documentKind: "substitute_receipt", documentNo: "SR-2026-09-0042", accountingMonth: "2026-09", folderPath: receiptFolder, transactionNo, workflowStepId: "sr" });
  return { transactionNo, transactionFolder, requestFolder, receiptFolder };
}

test("workflow Sheets sync rejects every child and transaction symlink component before external work", async () => {
  for (const target of ["child-folder", "child-data", "child-file", "transaction-folder", "transaction-data", "sidecar"]) {
    const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-sheets-symlink-"));
    const outside = await mkdtemp(join(tmpdir(), "sweet-house-sheets-outside-"));
    try {
      const fixture = await seedWorkflowSheetsFixture(rootDir);
      if (target === "child-folder") {
        const linked = join(rootDir, fixture.requestFolder);
        await rm(linked, { recursive: true, force: true });
        await mkdir(join(outside, "data"), { recursive: true });
        await writeFile(join(outside, "data", "submission.json"), JSON.stringify({}));
        await symlink(outside, linked);
      } else if (target === "child-data") {
        const data = join(rootDir, fixture.requestFolder, "data"); const payload = await readFile(join(data, "submission.json"));
        await rm(data, { recursive: true, force: true }); await mkdir(outside, { recursive: true }); await writeFile(join(outside, "submission.json"), payload); await symlink(outside, data);
      } else if (target === "child-file") {
        const source = join(rootDir, fixture.requestFolder, "data", "submission.json"); const payload = await readFile(source);
        const external = join(outside, "submission.json"); await writeFile(external, payload); await rm(source); await symlink(external, source);
      } else if (target === "transaction-folder") {
        const folder = join(rootDir, fixture.transactionFolder);
        await rm(folder, { recursive: true, force: true }); await mkdir(join(outside, "data"), { recursive: true }); await writeFile(join(outside, "data", "workflow-transaction.json"), "{ deliberately malformed external JSON"); await symlink(outside, folder);
      } else if (target === "transaction-data") {
        const data = join(rootDir, fixture.transactionFolder, "data");
        await rm(data, { recursive: true, force: true });
        await mkdir(outside, { recursive: true });
        await writeFile(join(outside, "workflow-transaction.json"), "{ deliberately malformed external JSON");
        await symlink(outside, data);
      } else {
        const external = join(outside, "sheet-sync.json"); await writeFile(external, JSON.stringify({ hostile: true }));
        await symlink(external, join(rootDir, fixture.transactionFolder, "data", "sheet-sync.json"));
      }
      let calls = 0;
      await assert.rejects(() => syncWorkflowTransactionToSheets({ rootDir, transactionNo: fixture.transactionNo, conflictChecker: async () => { calls += 1; }, expenseRecorder: async () => { calls += 1; } }), /โฟลเดอร์|อ่านเอกสาร/);
      assert.equal(calls, 0);
      assert.equal(existsSync(join(outside, "sheet-sync.json")), target === "sidecar", "must not write a sidecar outside the workspace");
      if (target === "sidecar") assert.equal(await readFile(join(outside, "sheet-sync.json"), "utf8"), JSON.stringify({ hostile: true }));
    } finally { await rm(rootDir, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
  }
});

test("workflow Sheets sync rejects corrupt transaction identity and every non-object child payload before preflight", async () => {
  for (const payload of ["null", "[]", "17"]) {
    const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-sheets-integrity-"));
    try {
      const fixture = await seedWorkflowSheetsFixture(rootDir);
      await writeFile(join(rootDir, fixture.requestFolder, "data", "submission.json"), payload);
      let calls = 0;
      await assert.rejects(() => syncWorkflowTransactionToSheets({ rootDir, transactionNo: fixture.transactionNo, conflictChecker: async () => { calls += 1; }, expenseRecorder: async () => { calls += 1; } }), /ไม่สามารถอ่านเอกสารค่าใช้จ่าย/);
      assert.equal(calls, 0);
    } finally { await rm(rootDir, { recursive: true, force: true }); }
  }
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-sheets-identity-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir);
    const indexLogic = await import("../forms/document-index.logic.js");
    indexLogic.default.indexDocument(rootDir, { documentKind: "workflow_transaction", documentNo: "TXN-2026-09-0099", accountingMonth: "2026-09", folderPath: fixture.transactionFolder });
    let calls = 0;
    await assert.rejects(() => syncWorkflowTransactionToSheets({ rootDir, transactionNo: "TXN-2026-09-0099", conflictChecker: async () => { calls += 1; }, expenseRecorder: async () => { calls += 1; } }), /ข้อมูลธุรกรรมไม่ตรง/);
    assert.equal(calls, 0);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("workflow Sheets strict collector fails closed for missing, unreadable, mismatched, and ambiguous financial children", async () => {
  const cases = ["missing-required-req", "missing-required-sr", "missing-folder", "missing-file", "syntax-json", "transaction-mismatch", "native-mismatch", "multiple-req"];
  for (const kind of cases) {
    const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-sheets-strict-"));
    try {
      const fixture = await seedWorkflowSheetsFixture(rootDir, { includeSr: kind === "missing-required-req" || kind === "missing-required-sr" || kind === "multiple-req" });
      const indexLogic = await import("../forms/document-index.logic.js");
      if (kind === "missing-required-req") indexLogic.default.withDocumentIndexDatabase(rootDir, (db) => db.prepare("DELETE FROM documents WHERE document_kind = ?").run("expense_request"));
      if (kind === "missing-required-sr") indexLogic.default.withDocumentIndexDatabase(rootDir, (db) => db.prepare("DELETE FROM documents WHERE document_kind = ?").run("substitute_receipt"));
      if (kind === "missing-folder") await rm(join(rootDir, fixture.requestFolder), { recursive: true, force: true });
      if (kind === "missing-file") await rm(join(rootDir, fixture.requestFolder, "data", "submission.json"));
      if (kind === "syntax-json") await writeFile(join(rootDir, fixture.requestFolder, "data", "submission.json"), "{ bad JSON");
      if (kind === "transaction-mismatch") {
        const payload = JSON.parse(await readFile(join(rootDir, fixture.requestFolder, "data", "submission.json"), "utf8")); payload.transactionNo = "TXN-OTHER";
        await writeFile(join(rootDir, fixture.requestFolder, "data", "submission.json"), JSON.stringify(payload));
      }
      if (kind === "native-mismatch") {
        const payload = JSON.parse(await readFile(join(rootDir, fixture.requestFolder, "data", "submission.json"), "utf8")); payload.requestNo = "REQ-OTHER";
        await writeFile(join(rootDir, fixture.requestFolder, "data", "submission.json"), JSON.stringify(payload));
      }
      if (kind === "multiple-req") {
        const secondFolder = "documents/2026/09/expense-requests/REQ-2026-09-0099"; await mkdir(join(rootDir, secondFolder, "data"), { recursive: true });
        const payload = JSON.parse(await readFile(join(rootDir, fixture.requestFolder, "data", "submission.json"), "utf8")); payload.requestNo = "REQ-2026-09-0099"; payload.folderPath = secondFolder;
        await writeFile(join(rootDir, secondFolder, "data", "submission.json"), JSON.stringify(payload)); indexLogic.default.indexDocument(rootDir, { documentKind: "expense_request", documentNo: payload.requestNo, accountingMonth: "2026-09", folderPath: secondFolder, transactionNo: fixture.transactionNo });
      }
      let calls = 0;
      await assert.rejects(() => syncWorkflowTransactionToSheets({ rootDir, transactionNo: fixture.transactionNo, conflictChecker: async () => { calls += 1; }, expenseRecorder: async () => { calls += 1; } }));
      assert.equal(calls, 0, kind);
    } finally { await rm(rootDir, { recursive: true, force: true }); }
  }
});

test("workflow Sheets sync never persists hostile recorder or sidecar metadata and names only conflicting SR", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-sheets-metadata-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir, { includeSr: true });
    for (const recorded of [
      { syncStatus: "failed", spreadsheetId: "sheet-id", spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-id", sheetName: "2026-09", rowNumber: 2 },
      { syncStatus: "synced", spreadsheetId: "sheet-id", sheetName: "2026-09", rowNumber: 2 },
      { syncStatus: "synced", spreadsheetId: {}, spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-id", sheetName: "2026-09", rowNumber: 2 },
      { syncStatus: "synced", spreadsheetId: "sheet-id", spreadsheetUrl: "https://evil.example/secret", sheetName: "2026-09", rowNumber: 2 },
      { syncStatus: "synced", spreadsheetId: "sheet-id", spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-id", sheetName: "2099-01", rowNumber: 2 },
      { syncStatus: "synced", spreadsheetId: "sheet-id", spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-id", sheetName: "2026-09", rowNumber: 0 },
    ]) {
      await assert.rejects(() => syncWorkflowTransactionToSheets({ rootDir, transactionNo: fixture.transactionNo, conflictChecker: async () => ({ conflicts: [] }), expenseRecorder: async () => recorded }), /ไม่สามารถซิงก์ Google Sheets/);
      const sidecar = JSON.parse(await readFile(join(rootDir, fixture.transactionFolder, "data", "sheet-sync.json"), "utf8"));
      assert.equal(sidecar.syncStatus, "sync_failed");
    }
    const sourcePayload = JSON.parse(await readFile(join(rootDir, fixture.requestFolder, "data", "submission.json"), "utf8"));
    sourcePayload.workflowStepId = { hostile: true };
    await writeFile(join(rootDir, fixture.requestFolder, "data", "submission.json"), JSON.stringify(sourcePayload));
    let sourceCalls = 0;
    await assert.rejects(() => syncWorkflowTransactionToSheets({ rootDir, transactionNo: fixture.transactionNo, conflictChecker: async () => { sourceCalls += 1; }, expenseRecorder: async () => { sourceCalls += 1; } }), /ข้อมูลเอกสารค่าใช้จ่าย/);
    assert.equal(sourceCalls, 0, "object source metadata must be refused before external work");
    sourcePayload.workflowStepId = "req";
    await writeFile(join(rootDir, fixture.requestFolder, "data", "submission.json"), JSON.stringify(sourcePayload));
    await writeFile(join(rootDir, fixture.transactionFolder, "data", "sheet-sync.json"), JSON.stringify({ syncStatus: "synced", spreadsheetId: "sheet-id", nested: { absolutePath: rootDir } }));
    const detail = await getWorkflowTransactionDetail(rootDir, fixture.transactionNo);
    assert.equal(detail.sheetSync, undefined, "malformed sidecar is ignored rather than merged");
    const blocked = await syncWorkflowTransactionToSheets({ rootDir, transactionNo: fixture.transactionNo, conflictChecker: async () => ({ conflicts: [{ sourceKey: "substitute_receipt:SR-2026-09-0042", spreadsheetId: "sheet-id", sheetName: "2026-09", rowNumber: 8 }] }), expenseRecorder: async () => { throw new Error("must not record"); } });
    assert.equal(blocked.syncStatus, "blocked_child_rows");
    assert.match(blocked.error, /SR-2026-09-0042/); assert.doesNotMatch(blocked.error, /REQ-2026-09-0042/);
    assert.deepEqual(blocked.conflicts.map((item) => item.sourceKey), ["substitute_receipt:SR-2026-09-0042"]);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("workflow Sheets sync retains validated prior success metadata on a later recorder failure", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-sheets-retry-metadata-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir);
    const ok = { syncStatus: "synced", spreadsheetId: "sheet-id", spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-id/edit?usp=drivesdk", sheetName: "2026-09", rowNumber: 2 };
    await syncWorkflowTransactionToSheets({ rootDir, transactionNo: fixture.transactionNo, conflictChecker: async () => ({ conflicts: [] }), expenseRecorder: async () => ok, now: () => "2026-09-11T00:00:00.000Z" });
    await assert.rejects(() => syncWorkflowTransactionToSheets({ rootDir, transactionNo: fixture.transactionNo, conflictChecker: async () => ({ conflicts: [] }), expenseRecorder: async () => { throw new Error("remote failed"); }, now: () => "2026-09-12T00:00:00.000Z" }), /ไม่สามารถซิงก์ Google Sheets/);
    const detail = await getWorkflowTransactionDetail(rootDir, fixture.transactionNo);
    assert.deepEqual({ sourceKey: detail.sheetSync.sourceKey, spreadsheetId: detail.sheetSync.spreadsheetId, spreadsheetUrl: detail.sheetSync.spreadsheetUrl, sheetName: detail.sheetSync.sheetName, rowNumber: detail.sheetSync.rowNumber }, { sourceKey: "workflow_transaction:TXN-2026-09-0042", spreadsheetId: "sheet-id", spreadsheetUrl: ok.spreadsheetUrl, sheetName: "2026-09", rowNumber: 2 });
    assert.equal(detail.sheetSync.syncStatus, "sync_failed");
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("workflow Sheets preflight failure persists only the stable retry-safe sidecar", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-sheets-preflight-failure-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir);
    await assert.rejects(() => syncWorkflowTransactionToSheets({ rootDir, transactionNo: fixture.transactionNo, conflictChecker: async () => { throw new Error(`raw ${rootDir}`); }, expenseRecorder: async () => { throw new Error("must not run"); } }), /ไม่สามารถตรวจสอบ Google Sheets/);
    const sidecar = JSON.parse(await readFile(join(rootDir, fixture.transactionFolder, "data", "sheet-sync.json"), "utf8"));
    assert.deepEqual({ syncStatus: sidecar.syncStatus, code: sidecar.code, error: sidecar.error, syncedAt: sidecar.syncedAt }, { syncStatus: "sync_failed", code: "workflow_sheet_preflight_failed", error: "ไม่สามารถตรวจสอบ Google Sheets ก่อนซิงก์ได้", syncedAt: "" });
    assert.equal(JSON.stringify(sidecar).includes(rootDir), false);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("workflow-bound REQ approval and retry make zero recorder calls and preserve legacy Sheet metadata", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-req-approval-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir);
    const saved = await saveExpenseSubmission({ rootDir, payload: validExpensePayload({ accountingMonth: "2026-09", transactionNo: fixture.transactionNo, workflowTemplateId: "fixture-template", workflowStepId: "req" }) });
    const file = join(rootDir, saved.folderPath, "data", "submission.json"); const payload = JSON.parse(await readFile(file, "utf8"));
    payload.sheetSync = { syncStatus: "synced", spreadsheetId: "legacy-sheet", sheetName: "2026-09", rowNumber: 9 }; await writeFile(file, JSON.stringify(payload));
    let calls = 0; const recorder = async () => { calls += 1; throw new Error("must not run"); };
    await approveExpenseRequest({ rootDir, requestNo: saved.requestNo, expenseRecorder: recorder });
    await approveExpenseRequest({ rootDir, requestNo: saved.requestNo, expenseRecorder: recorder });
    assert.equal(calls, 0); const reread = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(reread.sheetSync, payload.sheetSync); assert.equal(reread.workflowSheetSync.syncStatus, "managed_by_workflow");
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("workflow-bound SR approval and retry make zero recorder calls and preserve legacy or managed metadata", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-sr-approval-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir, { includeSr: true });
    const product = createProduct(rootDir, { productCode: "WS-SR", name: "Workflow SR", category: "เสื้อ" });
    const sku = createStockSku(rootDir, { productId: product.id, sku: "WS-SR-1", color: "white", size: "M", defaultUnitCost: "100" });
    const saved = await saveSubstituteReceiptSubmission({ rootDir, payload: validSubstituteReceiptPayload({ transactionNo: fixture.transactionNo, workflowTemplateId: "fixture-template", workflowStepId: "sr", lines: [{ stockSkuId: String(sku.id), sku: sku.sku, description: "Workflow SR", quantity: "1", unitCost: "100" }] }), uploads: validSlipUpload() });
    const file = join(rootDir, saved.folderPath, "data", "substitute-receipt.json"); const payload = JSON.parse(await readFile(file, "utf8"));
    payload.sheetSync = { syncStatus: "synced", spreadsheetId: "legacy-sheet", sheetName: "2026-09", rowNumber: 9 }; await writeFile(file, JSON.stringify(payload));
    let calls = 0; const recorder = async () => { calls += 1; throw new Error("must not run"); };
    await approveSubstituteReceipt({ rootDir, receiptNo: saved.receiptNo, expenseRecorder: recorder });
    await approveSubstituteReceipt({ rootDir, receiptNo: saved.receiptNo, expenseRecorder: recorder });
    assert.equal(calls, 0); const reread = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(reread.sheetSync, payload.sheetSync); assert.equal(reread.workflowSheetSync.syncStatus, "managed_by_workflow");
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("approving a receipt stored as the raw browser payload restores its totals and keeps its history", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-raw-sr-approval-"));
  try {
    const saved = await saveSubstituteReceiptSubmission({ rootDir, payload: validSubstituteReceiptPayload({ receiptType: "general_expense", lines: [{ description: "Taxi", quantity: "1", unitCost: "100" }] }), uploads: validSlipUpload() });
    const file = join(rootDir, saved.folderPath, "data", "substitute-receipt.json");
    const { totals, evidence, receiptTypeLabel, ...raw } = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify(raw));
    await approveSubstituteReceipt({ rootDir, receiptNo: saved.receiptNo, approvedBy: "Owner", expenseRecorder: async () => ({ syncStatus: "synced" }), audit: { via: "mcp", toStatus: "forged" } });
    const stored = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(stored.totals, totals);
    assert.equal(totals.totalAmount, "100.00");
    assert.deepEqual(stored.evidence, evidence);
    assert.equal(stored.status, "approved");
    assert.equal(stored.approvedBy, "Owner");
    assert.equal(stored.statusHistory.at(-1).via, "mcp");
    assert.equal(stored.statusHistory.at(-1).toStatus, "approved");
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

function getPythonExecutable() {
  const bundledPython = join(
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

async function extractPdfText(pdfPath) {
  const { stdout } = await execFileAsync(getPythonExecutable(), [
    "-c",
    [
      "from pypdf import PdfReader",
      "import sys",
      "reader = PdfReader(sys.argv[1])",
      "print('\\n'.join((page.extract_text() or '') for page in reader.pages))",
    ].join("; "),
    pdfPath,
  ], {
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

async function startLoopbackServer(rootDir) {
  const child = spawn(process.execPath, ["local-server.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, PORT: "0", SWEET_HOUSE_ROOT_DIR: rootDir, SWEET_HOUSE_ALLOW_NETWORK: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`local server did not start: ${output}`)), 5000);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
      const match = output.match(/Expense request local web app: http:\/\/localhost:(\d+)\//);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`local server exited early: ${code}; ${output}`));
    });
  });
  return { child, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopLoopbackServer(child) {
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
}

function validSubstituteReceiptPayload(overrides = {}) {
  return {
    accountingMonth: "2026-09",
    receiptDate: "2026-09-04",
    receiptTitle: "ซื้อเสื้อไม่มีใบเสร็จ",
    receiptType: "stock_purchase",
    payeeName: "บริษัทขายส่งตัวอย่าง",
    paymentChannel: "โอนผ่านบัญชีบริษัท",
    paymentReference: "KBANK-TR-001",
    businessPurpose: "ซื้อสินค้าเพื่อขาย",
    lines: [
      {
        stockSkuId: "1",
        sku: "TOP-A-WHITE-M",
        description: "เสื้อ A สีขาว M",
        quantity: "2",
        unitCost: "100",
      },
    ],
    ...overrides,
  };
}

test("workflow Sheets source helpers expose the parent-level contract", () => {
  assert.equal(typeof resolveWorkflowSheetExpenseSource, "function");
  assert.equal(typeof buildWorkflowTransactionSheetEntry, "function");
});

function workflowTransaction(overrides = {}) {
  return {
    transactionNo: "WF-2026-09-0001",
    accountingMonth: "2026-09",
    driveSync: { driveFolderUrl: "https://drive.example/workflows/WF-2026-09-0001" },
    ...overrides,
  };
}

function workflowExpenseRequest(overrides = {}) {
  return {
    documentKind: "expense_request",
    transactionNo: "WF-2026-09-0001",
    accountingMonth: "2026-09",
    requestNo: "REQ-2026-09-0001",
    approvedAt: "2026-09-10T08:30:00.000Z",
    paymentTargetName: "ร้านวัสดุ",
    requestTitle: "ซื้อวัสดุสำนักงาน",
    expenseLines: [{ category: "อุปกรณ์สำนักงาน" }],
    totals: {
      amountBeforeVat: "100.00",
      vatAmount: "7.00",
      grossAmount: "107.00",
      withholdingTax: "3.00",
      netPayment: "104.00",
    },
    ...overrides,
  };
}

function workflowSubstituteReceipt(overrides = {}) {
  return {
    documentKind: "substitute_receipt",
    transactionNo: "WF-2026-09-0001",
    accountingMonth: "2026-09",
    receiptNo: "SR-2026-09-0001",
    approvedAt: "2026-09-11T08:30:00.000Z",
    payeeName: "ร้านค้าทั่วไป",
    receiptTitle: "ซื้อของใช้",
    receiptType: "general_expense",
    receiptTypeLabel: "ค่าใช้จ่ายทั่วไป",
    totals: { totalAmount: "250.50" },
    ...overrides,
  };
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

test("resolveWorkflowSheetExpenseSource selects the single REQ before SR and ignores foreign/lightweight children", () => {
  const req = workflowExpenseRequest();
  const sr = workflowSubstituteReceipt({ totals: { totalAmount: "999.99" } });
  const foreignReq = workflowExpenseRequest({ transactionNo: "WF-2026-09-OTHER", requestNo: "REQ-FOREIGN" });
  const lightweight = { documentKind: "purchase_order", transactionNo: "WF-2026-09-0001", documentNo: "PO-1" };

  assert.strictEqual(
    resolveWorkflowSheetExpenseSource(workflowTransaction(), [foreignReq, lightweight, sr, req]),
    req,
  );
});

test("resolveWorkflowSheetExpenseSource uses one SR only when no REQ exists", () => {
  const sr = workflowSubstituteReceipt();
  assert.strictEqual(resolveWorkflowSheetExpenseSource(workflowTransaction(), [sr]), sr);
});

test("resolveWorkflowSheetExpenseSource exposes missing and ambiguous source cases", () => {
  const transaction = workflowTransaction();
  assert.throws(() => resolveWorkflowSheetExpenseSource(transaction, []), /ไม่พบเอกสารค่าใช้จ่าย REQ หรือ SR/);
  assert.throws(
    () => resolveWorkflowSheetExpenseSource(transaction, [workflowExpenseRequest(), workflowExpenseRequest({ requestNo: "REQ-2" })]),
    /พบเอกสาร expense_request มากกว่าหนึ่งรายการ.*WF-2026-09-0001/,
  );
  assert.throws(
    () => resolveWorkflowSheetExpenseSource(transaction, [workflowSubstituteReceipt(), workflowSubstituteReceipt({ receiptNo: "SR-2" })]),
    /พบเอกสาร substitute_receipt มากกว่าหนึ่งรายการ.*WF-2026-09-0001/,
  );
});

test("buildWorkflowTransactionSheetEntry maps a REQ into the parent row and its bills", () => {
  const entry = buildWorkflowTransactionSheetEntry(workflowTransaction(), workflowExpenseRequest());
  assert.deepEqual(entry, {
    sourceKey: "workflow_transaction:WF-2026-09-0001",
    approvedAt: "2026-09-10T08:30:00.000Z",
    accountingMonth: "2026-09",
    documentType: "ใบเบิกจ่าย",
    documentNo: "WF-2026-09-0001",
    payeeName: "ร้านวัสดุ",
    title: "ซื้อวัสดุสำนักงาน",
    category: "อุปกรณ์สำนักงาน",
    amountBeforeVat: "100.00",
    vatAmount: "7.00",
    grossAmount: "107.00",
    withholdingTax: "3.00",
    netPayment: "104.00",
    documentUrl: "https://drive.example/workflows/WF-2026-09-0001",
    // For the tab with one row per bill only.
    documentDate: "",
    refId: "",
    transactionNo: "WF-2026-09-0001",
    sourceDocumentNo: "REQ-2026-09-0001",
    bills: [],
  });
});

test("buildWorkflowTransactionSheetEntry maps an SR total without inventing tax values", () => {
  const entry = buildWorkflowTransactionSheetEntry(workflowTransaction(), workflowSubstituteReceipt());
  assert.deepEqual(entry, {
    sourceKey: "workflow_transaction:WF-2026-09-0001",
    approvedAt: "2026-09-11T08:30:00.000Z",
    accountingMonth: "2026-09",
    documentType: "ใบรับรองแทนใบเสร็จรับเงิน",
    documentNo: "WF-2026-09-0001",
    payeeName: "ร้านค้าทั่วไป",
    title: "ซื้อของใช้",
    category: "ค่าใช้จ่ายทั่วไป",
    amountBeforeVat: "250.50",
    vatAmount: "0.00",
    grossAmount: "250.50",
    withholdingTax: "0.00",
    netPayment: "250.50",
    documentUrl: "https://drive.example/workflows/WF-2026-09-0001",
    documentDate: "",
    transactionNo: "WF-2026-09-0001",
    sourceDocumentNo: "SR-2026-09-0001",
  });
});

test("workflow Sheets source helpers do not mutate frozen inputs and produce a stable parent key", () => {
  const transaction = deepFreeze(workflowTransaction());
  const source = deepFreeze(workflowExpenseRequest());
  const children = deepFreeze([source]);
  const before = JSON.parse(JSON.stringify({ transaction, source, children }));

  assert.strictEqual(resolveWorkflowSheetExpenseSource(transaction, children), source);
  assert.deepEqual(
    buildWorkflowTransactionSheetEntry(transaction, source),
    buildWorkflowTransactionSheetEntry(transaction, source),
  );
  assert.deepEqual({ transaction, source, children }, before);
});

test("buildWorkflowTransactionSheetEntry rejects malformed selected sources instead of defaulting money to zero", () => {
  const transaction = workflowTransaction();
  const invalidSources = [
    workflowExpenseRequest({ accountingMonth: "2026-10" }),
    workflowExpenseRequest({ transactionNo: "WF-OTHER" }),
    workflowExpenseRequest({ requestNo: "" }),
    workflowExpenseRequest({ totals: { amountBeforeVat: "-1", vatAmount: "0.00", grossAmount: "0.00", withholdingTax: "0.00", netPayment: "0.00" } }),
    workflowExpenseRequest({ totals: { amountBeforeVat: "", vatAmount: "0.00", grossAmount: "0.00", withholdingTax: "0.00", netPayment: "0.00" } }),
    workflowExpenseRequest({ totals: { amountBeforeVat: "NaN", vatAmount: "0.00", grossAmount: "0.00", withholdingTax: "0.00", netPayment: "0.00" } }),
    workflowExpenseRequest({ totals: { amountBeforeVat: "1e3", vatAmount: "0.00", grossAmount: "0.00", withholdingTax: "0.00", netPayment: "0.00" } }),
    workflowSubstituteReceipt({ receiptNo: "" }),
    workflowSubstituteReceipt({ totals: {} }),
    { ...workflowExpenseRequest(), documentKind: "purchase_order" },
  ];

  for (const source of invalidSources) {
    assert.throws(() => buildWorkflowTransactionSheetEntry(transaction, source), /.+/);
  }
  assert.throws(() => buildWorkflowTransactionSheetEntry({ transactionNo: "", accountingMonth: "2026-09" }, workflowExpenseRequest()), /.+/);
  assert.throws(() => buildWorkflowTransactionSheetEntry({ transactionNo: "WF-1", accountingMonth: "2026-99" }, workflowExpenseRequest()), /.+/);
});

test("an invalid REQ remains the selected source and cannot fall back to a valid SR", () => {
  const transaction = workflowTransaction();
  const invalidReq = workflowExpenseRequest({ totals: { amountBeforeVat: "", vatAmount: "0.00", grossAmount: "0.00", withholdingTax: "0.00", netPayment: "0.00" } });
  const validSr = workflowSubstituteReceipt();
  assert.strictEqual(resolveWorkflowSheetExpenseSource(transaction, [invalidReq, validSr]), invalidReq);
  assert.throws(() => buildWorkflowTransactionSheetEntry(transaction, invalidReq), /ยอดเงินของเอกสารต้นทางไม่ถูกต้อง/);
});

function validSlipUpload() {
  return [{ evidenceKey: "paymentSlip", originalName: "slip.jpg", type: "image/jpeg", buffer: Buffer.from("slip") }];
}

function validExpensePayload(overrides = {}) {
  return {
    accountingMonth: "2026-09",
    requestTitle: "ค่าส่งพัสดุ",
    requestType: "reimbursement",
    requesterName: "คุณต้า",
    businessPurpose: "เบิกค่าใช้จ่าย",
    paymentTargetName: "คุณต้า",
    expenseLines: [
      {
        date: "2026-09-05",
        category: "ค่าส่ง/ขนส่ง",
        description: "ค่าส่งสินค้า",
        vendor: "ขนส่งตัวอย่าง",
        amountBeforeVat: "100",
        vatAmount: "7",
        withholdingTax: "3",
      },
    ],
    ...overrides,
  };
}

test("parseMultipartForm extracts payload fields and uploaded evidence files", () => {
  const boundary = "----sweet-house-test";
  const body = Buffer.from(
    [
      `--${boundary}`,
      'Content-Disposition: form-data; name="payload"',
      "",
      '{"requestTitle":"ค่าส่งพัสดุ"}',
      `--${boundary}`,
      'Content-Disposition: form-data; name="evidence_fullTaxInvoice"; filename="invoice.jpg"',
      "Content-Type: image/jpeg",
      "",
      "invoice-content",
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  );

  const result = parseMultipartForm(body, `multipart/form-data; boundary=${boundary}`);

  assert.equal(result.fields.payload, '{"requestTitle":"ค่าส่งพัสดุ"}');
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].evidenceKey, "fullTaxInvoice");
  assert.equal(result.files[0].originalName, "invoice.jpg");
  assert.equal(result.files[0].type, "image/jpeg");
  assert.equal(result.files[0].buffer.toString("utf8"), "invoice-content");
});

test("numbered REQ draft save allocates once and submit transitions the same record", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-numbered-req-red-"));
  try {
    const saved = await saveExpenseDraft({ rootDir, payload: validExpensePayload(), uploads: validSlipUpload() });
    assert.match(saved.requestNo, /^REQ-2026-09-0001$/);
    assert.equal(saved.status, "draft");
    const loaded = await getSubmittedExpenseRequest(rootDir, saved.requestNo);
    assert.equal(loaded.status, "draft");
    assert.equal(loaded.payload.status, "draft");
    assert.equal(loaded.legacyReadOnly, false);
    const submitted = await saveExpenseSubmission({ rootDir, payload: { requestNo: saved.requestNo }, uploads: [] });
    assert.equal(submitted.requestNo, saved.requestNo);
    assert.equal(submitted.status, "pending_approval");
    const after = await getSubmittedExpenseRequest(rootDir, saved.requestNo);
    assert.equal(after.payload.status, "pending_approval");
    assert.equal(after.payload.statusHistory.length, 1);
    assert.equal(after.payload.statusHistory[0].fromStatus, "draft");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("numbered SR draft save and submit preserve the same record and D12 relation", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-numbered-sr-red-"));
  try {
    const saved = await saveSubstituteReceiptDraft({
      rootDir,
      payload: validSubstituteReceiptPayload(),
      uploads: validSlipUpload(),
    });
    assert.match(saved.receiptNo, /^SR-2026-09-0001$/);
    assert.equal(saved.status, "draft");
    const submitted = await saveSubstituteReceiptSubmission({ rootDir, payload: { receiptNo: saved.receiptNo }, uploads: [] });
    assert.equal(submitted.receiptNo, saved.receiptNo);
    assert.equal(submitted.status, "pending_approval");
    const after = await getSubmittedSubstituteReceipt(rootDir, saved.receiptNo);
    assert.equal(after.payload.status, "pending_approval");
    assert.equal(after.payload.transactionNo, "");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("D12 SR drafts derive and retain the snapshotted workflow receipt type", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-numbered-d12-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir, { includeSr: true });
    const payload = validSubstituteReceiptPayload({
      transactionNo: fixture.transactionNo,
      workflowTemplateId: "fixture-template",
      workflowStepId: "sr",
    });
    delete payload.receiptType;
    const saved = await saveSubstituteReceiptDraft({ rootDir, payload, uploads: validSlipUpload() });
    const loaded = await getSubmittedSubstituteReceipt(rootDir, saved.receiptNo);
    assert.equal(loaded.payload.receiptType, "stock_purchase");
    assert.equal(loaded.payload.transactionNo, fixture.transactionNo);
    assert.equal(loaded.payload.workflowTemplateId, "fixture-template");
    assert.equal(loaded.payload.workflowStepId, "sr");

    await assert.rejects(
      () => saveSubstituteReceiptDraft({ rootDir, payload: { receiptNo: saved.receiptNo, accountingMonth: "2026-09", receiptType: "general_expense" }, uploads: [] }),
      /กำหนดประเภทใบรับรอง/,
    );
    await assert.rejects(
      () => saveSubstituteReceiptDraft({ rootDir, payload: { receiptNo: saved.receiptNo, accountingMonth: "2026-09", transactionNo: "TXN-2026-09-9999", workflowTemplateId: "foreign", workflowStepId: "sr" }, uploads: [] }),
      /ไม่พบ Workflow/,
    );

    const before = await readFile(join(rootDir, loaded.folderPath, "data", "substitute-receipt.json"));
    await assert.rejects(
      () => saveSubstituteReceiptSubmission({ rootDir, payload: { receiptNo: saved.receiptNo, lines: [] }, uploads: [] }),
      /เพิ่มรายการ/,
    );
    assert.deepEqual(await readFile(join(rootDir, loaded.folderPath, "data", "substitute-receipt.json")), before);
    const submitted = await saveSubstituteReceiptSubmission({ rootDir, payload: { receiptNo: saved.receiptNo }, uploads: [] });
    assert.equal(submitted.status, "pending_approval");
    assert.equal((await getSubmittedSubstituteReceipt(rootDir, saved.receiptNo)).payload.receiptType, "stock_purchase");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("numbered REQ save and submit races serialize without rewinding status", async () => {
  const saveFirstRoot = await mkdtemp(join(tmpdir(), "sweet-house-race-save-first-"));
  const submitFirstRoot = await mkdtemp(join(tmpdir(), "sweet-house-race-submit-first-"));
  try {
    for (const [rootDir, submitFirst] of [[saveFirstRoot, false], [submitFirstRoot, true]]) {
      const saved = await saveExpenseDraft({ rootDir, payload: validExpensePayload(), uploads: validSlipUpload() });
      const save = () => saveExpenseDraft({ rootDir, payload: { ...validExpensePayload({ requestNo: saved.requestNo, requestTitle: "עדכון מתוזמן" }) }, uploads: validSlipUpload() });
      const submit = () => saveExpenseSubmission({ rootDir, payload: { requestNo: saved.requestNo }, uploads: [] });
      const results = submitFirst ? await Promise.allSettled([submit(), save()]) : await Promise.allSettled([save(), submit()]);
      assert.equal(results[submitFirst ? 0 : 1].status, "fulfilled");
      assert.equal(results[submitFirst ? 1 : 0].status, submitFirst ? "rejected" : "fulfilled");
      const final = await getSubmittedExpenseRequest(rootDir, saved.requestNo);
      assert.equal(final.status, "pending_approval");
      assert.equal(final.payload.statusHistory.length, 1);
      assert.equal(final.rawFiles.length, submitFirst ? 1 : 2);
    }
  } finally {
    await rm(saveFirstRoot, { recursive: true, force: true });
    await rm(submitFirstRoot, { recursive: true, force: true });
  }
});

test("numbered submit is idempotent and preserves canonical bytes on repeat", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-numbered-repeat-"));
  try {
    const saved = await saveExpenseDraft({ rootDir, payload: validExpensePayload(), uploads: validSlipUpload() });
    const first = await saveExpenseSubmission({ rootDir, payload: { requestNo: saved.requestNo }, uploads: [] });
    const before = await readFile(join(rootDir, first.folderPath, "data", "submission.json"));
    const second = await saveExpenseSubmission({ rootDir, payload: { requestNo: saved.requestNo, status: "draft", folderPath: "../../outside" }, uploads: [] });
    const after = await readFile(join(rootDir, first.folderPath, "data", "submission.json"));
    assert.deepEqual(after, before);
    assert.deepEqual(second.statusHistory, first.statusHistory);
    assert.equal(second.folderPath, first.folderPath);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("numbered draft updates keep server-owned identity and sync metadata", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-numbered-owned-fields-"));
  try {
    const saved = await saveExpenseDraft({
      rootDir,
      payload: validExpensePayload({
        folderPath: "../../hostile-folder",
        createdAt: "1999-01-01T00:00:00.000Z",
        status: "approved",
        statusHistory: [{ fromStatus: "draft", toStatus: "approved" }],
        sheetSync: { syncStatus: "synced", spreadsheetId: "hostile" },
        completedAt: "1999-01-01T00:00:00.000Z",
      }),
      uploads: validSlipUpload(),
    });
    const first = await getSubmittedExpenseRequest(rootDir, saved.requestNo);
    assert.equal(first.payload.folderPath, saved.folderPath);
    assert.notEqual(first.payload.createdAt, "1999-01-01T00:00:00.000Z");
    assert.equal(first.payload.status, "draft");
    assert.deepEqual(first.payload.statusHistory, []);
    assert.equal(first.payload.sheetSync, undefined);
    assert.equal(first.payload.completedAt, undefined);

    const updated = await saveExpenseDraft({
      rootDir,
      payload: {
        requestNo: saved.requestNo,
        ...validExpensePayload({
          requestNo: saved.requestNo,
          requestTitle: "แก้ชื่อแบบร่าง",
          folderPath: "../../another-hostile-folder",
          createdAt: "2000-01-01T00:00:00.000Z",
          sheetSync: { syncStatus: "synced", spreadsheetId: "hostile-2" },
        }),
      },
      uploads: [],
    });
    assert.equal(updated.requestNo, saved.requestNo);
    assert.equal(updated.folderPath, saved.folderPath);
    const after = await getSubmittedExpenseRequest(rootDir, saved.requestNo);
    assert.equal(after.payload.folderPath, saved.folderPath);
    assert.equal(after.payload.createdAt, first.payload.createdAt);
    assert.equal(after.payload.sheetSync, undefined);
    assert.deepEqual(after.payload.statusHistory, []);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("O15 legacy drafts stay readable with contained attachments and reject writes", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-legacy-readonly-"));
  try {
    const expenseId = "DRAFT-2026-09-legacy-1";
    const expenseFolder = `drafts/2026/09/${expenseId}`;
    await mkdir(join(rootDir, expenseFolder, "data"), { recursive: true });
    await mkdir(join(rootDir, expenseFolder, "raw"), { recursive: true });
    await writeFile(join(rootDir, expenseFolder, "raw", "A1_receipt_001.jpg"), "legacy-receipt");
    await writeFile(join(rootDir, expenseFolder, "data", "draft.json"), JSON.stringify({
      draftId: expenseId, status: "submitted", folderPath: expenseFolder,
      payload: { requestTitle: "แบบร่างเก่า" },
      evidenceFiles: { receipt: [{ storedName: "A1_receipt_001.jpg" }] },
      rawFiles: ["A1_receipt_001.jpg"], updatedAt: "2026-09-01T00:00:00.000Z",
    }));
    const expense = await getExpenseDraft(rootDir, expenseId);
    assert.equal(expense.legacyReadOnly, true);
    assert.equal(expense.status, "draft");
    assert.equal(expense.rawFiles[0].url, `/api/expense-drafts/${expenseId}/files/raw/A1_receipt_001.jpg`);
    assert.equal((await readFile((await getLegacyExpenseDraftFile({ rootDir, draftId: expenseId, fileName: "A1_receipt_001.jpg" })).absolutePath)).toString(), "legacy-receipt");
    const expenseBefore = await readFile(join(rootDir, expenseFolder, "data", "draft.json"));
    await assert.rejects(() => saveExpenseDraft({ rootDir, payload: { draftId: expenseId, accountingMonth: "2026-09" } }), (error) => error.code === "LEGACY_DRAFT_READ_ONLY" && error.statusCode === 409);
    await assert.rejects(() => saveExpenseSubmission({ rootDir, payload: { draftId: expenseId, requestNo: "REQ-2026-09-0001" } }), (error) => error.code === "LEGACY_DRAFT_READ_ONLY" && error.statusCode === 409);
    assert.deepEqual(await readFile(join(rootDir, expenseFolder, "data", "draft.json")), expenseBefore);

    const receiptId = "SR-DRAFT-2026-09-legacy-2";
    const receiptFolder = `drafts/2026/09/substitute-receipts/${receiptId}`;
    await mkdir(join(rootDir, receiptFolder, "data"), { recursive: true });
    await mkdir(join(rootDir, receiptFolder, "raw"), { recursive: true });
    await writeFile(join(rootDir, receiptFolder, "raw", "B1_payment-slip_001.jpg"), "legacy-slip");
    await writeFile(join(rootDir, receiptFolder, "data", "draft.json"), JSON.stringify({
      draftId: receiptId, status: "submitted", folderPath: receiptFolder,
      payload: { receiptTitle: "ใบรับรองเก่า" },
      evidenceFiles: { paymentSlip: [{ storedName: "B1_payment-slip_001.jpg" }] },
      rawFiles: ["B1_payment-slip_001.jpg"], updatedAt: "2026-09-01T00:00:00.000Z",
    }));
    const receipt = await getSubstituteReceiptDraft(rootDir, receiptId);
    assert.equal(receipt.legacyReadOnly, true);
    assert.equal((await readFile((await getLegacySubstituteReceiptDraftFile({ rootDir, draftId: receiptId, fileName: "B1_payment-slip_001.jpg" })).absolutePath)).toString(), "legacy-slip");
    await assert.rejects(() => saveSubstituteReceiptDraft({ rootDir, payload: { draftId: receiptId, accountingMonth: "2026-09" } }), (error) => error.code === "LEGACY_DRAFT_READ_ONLY" && error.statusCode === 409);
    await assert.rejects(() => saveSubstituteReceiptSubmission({ rootDir, payload: { draftId: receiptId, receiptNo: "SR-2026-09-0001" } }), (error) => error.code === "LEGACY_DRAFT_READ_ONLY" && error.statusCode === 409);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("numbered lifecycle and O15 contracts hold over loopback HTTP", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-numbered-http-"));
  const legacyId = "DRAFT-2026-09-http-legacy";
  const legacyFolder = `drafts/2026/09/${legacyId}`;
  const legacyJsonPath = join(rootDir, legacyFolder, "data", "draft.json");
  const legacyRawPath = join(rootDir, legacyFolder, "raw", "A1_receipt_001.jpg");
  await mkdir(join(rootDir, legacyFolder, "data"), { recursive: true });
  await mkdir(join(rootDir, legacyFolder, "raw"), { recursive: true });
  await writeFile(legacyRawPath, "legacy-http-bytes");
  await writeFile(legacyJsonPath, JSON.stringify({
    draftId: legacyId,
    status: "submitted",
    folderPath: legacyFolder,
    payload: { requestTitle: "แบบร่าง HTTP เก่า" },
    evidenceFiles: { receipt: [{ storedName: "A1_receipt_001.jpg" }] },
    rawFiles: ["A1_receipt_001.jpg"],
  }));
  const server = await startLoopbackServer(rootDir);
  try {
    const sendPayload = async (pathname, payload, uploads = []) => {
      const form = new FormData();
      form.set("payload", JSON.stringify(payload));
      for (const upload of uploads) form.append(`evidence_${upload.evidenceKey}`, new Blob([upload.buffer], { type: upload.type }), upload.originalName);
      const response = await fetch(`${server.baseUrl}${pathname}`, { method: "POST", body: form });
      return { status: response.status, body: await response.json() };
    };

    const created = await sendPayload("/api/expense-drafts", validExpensePayload(), [{ evidenceKey: "receipt", originalName: "receipt.jpg", type: "image/jpeg", buffer: "http-receipt" }]);
    assert.equal(created.status, 200);
    assert.match(created.body.requestNo, /^REQ-2026-09-\d{4}$/);
    assert.equal(created.body.status, "draft");
    assert.equal(Object.prototype.hasOwnProperty.call(created.body, "absoluteFolderPath"), false);

    const submitted = await sendPayload("/api/expense-requests", { requestNo: created.body.requestNo });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.requestNo, created.body.requestNo);
    assert.equal(submitted.body.status, "pending_approval");
    assert.equal(submitted.body.statusHistory.length, 1);
    const repeated = await sendPayload("/api/expense-requests", { requestNo: created.body.requestNo, status: "draft", folderPath: "../../outside" });
    assert.equal(repeated.status, 200);
    assert.deepEqual(repeated.body.statusHistory, submitted.body.statusHistory);

    const legacyDetailResponse = await fetch(`${server.baseUrl}/api/expense-drafts/${legacyId}`);
    const legacyDetail = await legacyDetailResponse.json();
    assert.equal(legacyDetailResponse.status, 200);
    assert.equal(legacyDetail.legacyReadOnly, true);
    assert.equal(legacyDetail.status, "draft");
    assert.equal(Object.prototype.hasOwnProperty.call(legacyDetail, "absoluteFolderPath"), false);
    const legacyFileResponse = await fetch(`${server.baseUrl}${legacyDetail.rawFiles[0].url}`);
    assert.equal(legacyFileResponse.status, 200);
    assert.equal(await legacyFileResponse.text(), "legacy-http-bytes");
    const legacyBefore = await readFile(legacyJsonPath);
    const legacySave = await sendPayload("/api/expense-drafts", { draftId: legacyId, requestNo: "REQ-2026-09-9999" });
    assert.deepEqual(legacySave, { status: 409, body: { code: "LEGACY_DRAFT_READ_ONLY", error: "แบบร่างเก่านี้เปิดอ่านได้อย่างเดียว" } });
    const legacySubmit = await sendPayload("/api/expense-requests", { draftId: legacyId, requestNo: "REQ-2026-09-9999" });
    assert.deepEqual(legacySubmit, { status: 409, body: { code: "LEGACY_DRAFT_READ_ONLY", error: "แบบร่างเก่านี้เปิดอ่านได้อย่างเดียว" } });
    assert.deepEqual(await readFile(legacyJsonPath), legacyBefore);

    const invalidNumber = await fetch(`${server.baseUrl}/api/expense-requests/not-a-number`);
    assert.equal(invalidNumber.status, 400);
    assert.equal((await invalidNumber.json()).code, "INVALID_DOCUMENT_NUMBER");
  } finally {
    await stopLoopbackServer(server.child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

// getNextExpenseRequestInfo used to scan documents/YYYY/MM/.../REQ-... folder
// names on disk for the highest sequence in use. That made it a second,
// independent source of truth from allocateExpenseRequestNumber (the real
// write-path allocator, which has always read document_number_allocations
// instead) -- the two could permanently disagree the moment a number was
// allocated without a folder ever being created for it (a write failure
// after allocation; see the module comment in document-index.logic.js). Now
// that read paths query the same index the write path maintains, the "/next"
// preview reads the exact same ledger allocateExpenseRequestNumber writes
// to, so it always agrees with the number the very next real submission will
// receive -- proven below by allocating for real right after peeking.
test("getNextExpenseRequestInfo previews the exact number the next real allocation will receive", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    assert.deepEqual(await getNextExpenseRequestInfo(rootDir, "2026-09"), {
      sequence: "1",
      requestNo: "REQ-2026-09-0001",
    });

    const first = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ทดสอบ",
        requestType: "reimbursement",
        requesterName: "คุณทดสอบ",
        businessPurpose: "ทดสอบค่าใช้จ่าย",
        paymentTargetName: "คุณทดสอบ",
        expenseLines: [{ description: "รายการทดสอบ", amountBeforeVat: "1" }],
      },
    });
    assert.equal(first.requestNo, "REQ-2026-09-0001");

    // Peeking again and again must never move the number itself, and must
    // now reflect the one real submission above.
    assert.deepEqual(await getNextExpenseRequestInfo(rootDir, "2026-09"), {
      sequence: "2",
      requestNo: "REQ-2026-09-0002",
    });
    assert.deepEqual(await getNextExpenseRequestInfo(rootDir, "2026-09"), {
      sequence: "2",
      requestNo: "REQ-2026-09-0002",
    });

    // A different month has its own independent sequence.
    assert.deepEqual(await getNextExpenseRequestInfo(rootDir, "2026-11"), {
      sequence: "1",
      requestNo: "REQ-2026-11-0001",
    });

    const second = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ทดสอบสอง",
        requestType: "reimbursement",
        requesterName: "คุณทดสอบ",
        businessPurpose: "ทดสอบค่าใช้จ่าย",
        paymentTargetName: "คุณทดสอบ",
        expenseLines: [{ description: "รายการทดสอบ", amountBeforeVat: "1" }],
      },
    });
    assert.equal(second.requestNo, "REQ-2026-09-0002", "the real allocation must land on exactly the number just previewed");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("getNextSubstituteReceiptInfo previews the exact number the next real allocation will receive", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));

  try {
    assert.deepEqual(await getNextSubstituteReceiptInfo(rootDir, "2026-09"), {
      sequence: "1",
      receiptNo: "SR-2026-09-0001",
    });

    const draft = await saveSubstituteReceiptDraft({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        receiptDate: "2026-09-04",
        receiptTitle: "ทดสอบ",
        receiptType: "general_expense",
        payeeName: "ผู้ทดสอบ",
        businessPurpose: "ทดสอบ",
        lines: [],
      },
      uploads: [],
    });

    // Numbered drafts consume their canonical sequence on first save.
    assert.deepEqual(await getNextSubstituteReceiptInfo(rootDir, "2026-09"), {
      sequence: "2",
      receiptNo: "SR-2026-09-0002",
    });

    assert.deepEqual(await getNextSubstituteReceiptInfo(rootDir, "2026-11"), {
      sequence: "1",
      receiptNo: "SR-2026-11-0001",
    });

    assert.equal(draft.receiptNo, "SR-2026-09-0001");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveExpenseDraft writes editable numbered drafts and consumes a request number", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    const result = await saveExpenseDraft({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ร่างค่าแพ็คสินค้า",
        requestType: "reimbursement",
        requesterName: "คุณร่าง",
        expenseLines: [],
      },
      uploads: [
        {
          evidenceKey: "receipt",
          originalName: "receipt.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("receipt image"),
        },
      ],
    });

    assert.equal(result.requestNo, "REQ-2026-09-0001");
    assert.match(result.folderPath, /^documents\/2026\/09\//);
    assert.equal(result.rawFiles[0].storedName, "A1_receipt_001.jpg");

    const next = await getNextExpenseRequestInfo(rootDir, "2026-09");
    assert.equal(next.requestNo, "REQ-2026-09-0002");

    const loaded = await getSubmittedExpenseRequest(rootDir, result.requestNo);
    assert.equal(loaded.requestNo, result.requestNo);
    assert.equal(loaded.status, "draft");
    assert.equal(loaded.payload.requesterName, "คุณร่าง");
    assert.deepEqual(loaded.evidenceFiles.receipt.map((file) => file.storedName), ["A1_receipt_001.jpg"]);

    assert.deepEqual(await listExpenseDrafts(rootDir), []);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveExpenseDraft updates an existing draft and keeps previous raw files", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    const first = await saveExpenseDraft({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ร่างค่าแพ็คสินค้า",
        requestType: "reimbursement",
      },
      uploads: [
        {
          evidenceKey: "receipt",
          originalName: "receipt.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("receipt image"),
        },
      ],
    });

    const updated = await saveExpenseDraft({
      rootDir,
      payload: {
        requestNo: first.requestNo,
        accountingMonth: "2026-09",
        requestTitle: "ร่างค่าแพ็คสินค้าแก้ไข",
        requestType: "reimbursement",
      },
      uploads: [
        {
          evidenceKey: "receipt",
          originalName: "receipt-2.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("receipt image 2"),
        },
      ],
    });

    assert.equal(updated.requestNo, first.requestNo);
    assert.deepEqual(updated.rawFiles.map((file) => file.storedName), [
      "A1_receipt_001.jpg",
      "A1_receipt_002.jpg",
    ]);
    assert.equal(await readFile(join(updated.absoluteFolderPath, "raw", "A1_receipt_001.jpg"), "utf8"), "receipt image");
    assert.equal(await readFile(join(updated.absoluteFolderPath, "raw", "A1_receipt_002.jpg"), "utf8"), "receipt image 2");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveSubstituteReceiptDraft writes editable drafts without consuming SR numbers or stock", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-draft-"));

  try {
    const draft = await saveSubstituteReceiptDraft({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        receiptDate: "2026-09-04",
        receiptTitle: "รอของจากผู้ขาย",
        receiptType: "stock_purchase",
        payeeName: "บริษัทขายส่งตัวอย่าง",
        businessPurpose: "ซื้อสินค้าเพื่อขาย",
        lines: [{ stockSkuId: "1", sku: "TOP-A", description: "เสื้อ A", quantity: "2", unitCost: "100" }],
      },
      uploads: [{ evidenceKey: "paymentSlip", originalName: "slip.jpg", type: "image/jpeg", buffer: Buffer.from("slip") }],
    });

    assert.equal(draft.receiptNo, "SR-2026-09-0001");
    assert.match(draft.folderPath, /^documents\/2026\/09\//);
    assert.equal((await getNextSubstituteReceiptInfo(rootDir, "2026-09")).receiptNo, "SR-2026-09-0002");
    assert.deepEqual(draft.rawFiles.map((file) => file.storedName), ["B1_payment-slip_001.jpg"]);

    const loaded = await getSubmittedSubstituteReceipt(rootDir, draft.receiptNo);
    assert.equal(loaded.status, "draft");
    assert.equal(loaded.payload.receiptTitle, "รอของจากผู้ขาย");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveExpenseSubmission writes uploaded raw files and workflow data into the request folder", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    const result = await saveExpenseSubmission({
      rootDir,
      payload: {
        sequence: "5",
        accountingMonth: "2026-09",
        requestTitle: "ค่าส่งพัสดุ",
        requestType: "reimbursement",
        requesterName: "คุณตัวอย่าง",
        businessPurpose: "ค่าส่งสินค้าให้ลูกค้า",
        paymentTargetName: "คุณตัวอย่าง",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "ค่าส่ง/ขนส่ง",
            description: "ค่าส่งสินค้า",
            vendor: "ขนส่งตัวอย่าง",
            amountBeforeVat: "100",
            vatAmount: "7",
            withholdingTax: "0",
          },
        ],
      },
      uploads: [
        {
          evidenceKey: "fullTaxInvoice",
          originalName: "invoice.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("invoice image"),
        },
        {
          evidenceKey: "vendorPaymentSlip",
          originalName: "slip.pdf",
          type: "application/pdf",
          buffer: Buffer.from("payment slip"),
        },
      ],
    });

    assert.equal(result.requestNo, "REQ-2026-09-0001");
    assert.equal(result.rawFiles.length, 2);
    assert.deepEqual(result.pdfFiles.map((file) => file.name), [
      "01_ใบเบิกจ่าย.pdf",
      "02_ชุดรวมส่งตรวจ_audit-packet.pdf",
    ]);
    const auditPacket = result.pdfFiles.find((file) => file.name === "02_ชุดรวมส่งตรวจ_audit-packet.pdf");
    assert.equal(auditPacket.annexedRawFiles, 2);
    assert.ok(auditPacket.pageCount > 2);
    assert.deepEqual(result.rawFiles.map((file) => file.storedName), [
      "A2_tax-invoice_001.jpg",
      "A3_vendor-payment-slip_001.pdf",
    ]);

    const savedJson = JSON.parse(await readFile(join(result.absoluteFolderPath, "data", "submission.json"), "utf8"));
    assert.equal(savedJson.requestNo, "REQ-2026-09-0001");
    assert.deepEqual(savedJson.rawFiles, ["A2_tax-invoice_001.jpg", "A3_vendor-payment-slip_001.pdf"]);

    const savedMarkdown = await readFile(join(result.absoluteFolderPath, "working-md", "submission.md"), "utf8");
    assert.match(savedMarkdown, /REQ-2026-09-0001/);
    assert.equal(await readFile(join(result.absoluteFolderPath, "raw", "A2_tax-invoice_001.jpg"), "utf8"), "invoice image");
    assert.equal(await readFile(join(result.absoluteFolderPath, "raw", "A3_vendor-payment-slip_001.pdf"), "utf8"), "payment slip");

    const reimbursementPdf = await readFile(join(result.absoluteFolderPath, "pdf", "01_ใบเบิกจ่าย.pdf"));
    const auditPacketPdf = await readFile(join(result.absoluteFolderPath, "pdf", "02_ชุดรวมส่งตรวจ_audit-packet.pdf"));
    assert.equal(reimbursementPdf.subarray(0, 5).toString("utf8"), "%PDF-");
    assert.equal(auditPacketPdf.subarray(0, 5).toString("utf8"), "%PDF-");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveSubstituteReceiptSubmission writes PDF packet, raw evidence, and workflow data", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));

  try {
    const result = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: {
        sequence: "3",
        accountingMonth: "2026-09",
        receiptDate: "2026-09-04",
        receiptTitle: "ซื้อเสื้อไม่มีใบเสร็จ",
        receiptType: "stock_purchase",
        payeeName: "บริษัทขายส่งตัวอย่าง",
        paymentChannel: "โอนผ่านบัญชีบริษัท",
        paymentReference: "KBANK-TR-001",
        businessPurpose: "ซื้อสินค้าเพื่อขาย",
        additionalNote: "แบ่งจ่ายเงินสด 500 บาท และโอน 1,700 บาท",
        lines: [
          {
            stockSkuId: "1",
            sku: "TOP-A-WHITE-M",
            description: "เสื้อ A สีขาว M",
            quantity: "2",
            unitCost: "100",
          },
        ],
      },
      uploads: [
        {
          evidenceKey: "paymentSlip",
          originalName: "slip.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("payment slip image"),
        },
        {
          evidenceKey: "purchaseOrder",
          originalName: "order.pdf",
          type: "application/pdf",
          buffer: Buffer.from("purchase order pdf"),
        },
      ],
      createStockMovements: false,
    });

    assert.equal(result.receiptNo, "SR-2026-09-0001");
    assert.equal(result.status, "pending_approval");
    assert.match(result.folderPath, /documents\/2026\/09\/ใบรับรองแทนใบเสร็จ/);
    assert.deepEqual(result.rawFiles.map((file) => file.storedName), [
      "B1_payment-slip_001.jpg",
      "B2_purchase-order_001.pdf",
    ]);
    assert.deepEqual(result.pdfFiles.map((file) => file.name), [
      "01_ใบรับรองแทนใบเสร็จรับเงิน.pdf",
    ]);
    assert.equal(result.pdfFiles[0].annexedRawFiles, 2);

    const savedJson = JSON.parse(await readFile(join(result.absoluteFolderPath, "data", "substitute-receipt.json"), "utf8"));
    assert.equal(savedJson.receiptNo, "SR-2026-09-0001");
    assert.equal(savedJson.status, "pending_approval");
    assert.equal(savedJson.statusHistory[0].toStatus, "pending_approval");
    assert.equal(savedJson.totals.totalAmount, "200.00");
    assert.equal(savedJson.evidence.paymentSlip.status, "มี");
    assert.equal(await readFile(join(result.absoluteFolderPath, "raw", "B1_payment-slip_001.jpg"), "utf8"), "payment slip image");

    const receiptText = await extractPdfText(join(result.absoluteFolderPath, "pdf", "01_ใบรับรองแทนใบเสร็จรับเงิน.pdf"));
    assert.match(receiptText, /ใบรับรองแทนใบเสร็จรับเงิน/);
    assert.match(receiptText, /SR-2026-09-0001/);
    assert.match(receiptText, /หมายเหตุเพิ่มเติม.*แบ่งจ่ายเงินสด 500 บาท และโอน 1,700 บาท/);
    assert.doesNotMatch(receiptText, /Checklist หลักฐาน/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveSubstituteReceiptSubmission submits stock purchases without receiving stock", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));

  try {
    const product = createProduct(rootDir, {
      productCode: "TOP-A",
      name: "เสื้อ A",
      category: "เสื้อ",
    });
    const sku = createStockSku(rootDir, {
      productId: product.id,
      sku: "TOP-A-WHITE-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "100",
    });

    const result = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        receiptDate: "2026-09-04",
        receiptTitle: "ซื้อสต๊อกเสื้อ",
        receiptType: "stock_purchase",
        payeeName: "บริษัทขายส่งตัวอย่าง",
        paymentChannel: "โอนผ่านบัญชีบริษัท",
        businessPurpose: "ซื้อสินค้าเพื่อขาย",
        lines: [
          {
            stockSkuId: String(sku.id),
            sku: sku.sku,
            description: "เสื้อ A สีขาว M",
            quantity: "4",
            unitCost: "125.50",
          },
        ],
      },
      uploads: validSlipUpload(),
    });

    assert.equal(result.status, "pending_approval");
    assert.equal(result.stockMovements.length, 0);

    const card = getStockCard(rootDir, sku.id);
    assert.equal(card.balance.quantityOnHand, 0);
    assert.equal(card.balance.inventoryValue, "0.00");
    assert.deepEqual(card.movements.map((movement) => movement.referenceNo), []);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveSubstituteReceiptSubmission submits a draft into pending approval", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-submit-draft-"));

  try {
    const draft = await saveSubstituteReceiptDraft({
      rootDir,
      payload: validSubstituteReceiptPayload(),
      uploads: validSlipUpload(),
    });
    const result = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: { receiptNo: draft.receiptNo },
    });

    assert.equal(result.receiptNo, "SR-2026-09-0001");
    assert.equal(result.status, "pending_approval");
    assert.equal(result.stockMovements.length, 0);
    const loaded = await getSubmittedSubstituteReceipt(rootDir, draft.receiptNo);
    assert.equal(loaded.status, "pending_approval");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("listSubstituteReceipts combines drafts and submitted state records", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-list-"));

  try {
    const draft = await saveSubstituteReceiptDraft({
      rootDir,
      payload: validSubstituteReceiptPayload(),
      uploads: validSlipUpload(),
    });
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: validSubstituteReceiptPayload({ receiptTitle: "ส่งตรวจแล้ว" }),
      uploads: validSlipUpload(),
    });

    const records = await listSubstituteReceipts(rootDir);

    assert.deepEqual(records.map((record) => record.status).sort(), ["draft", "pending_approval"]);
    assert.equal(records.some((record) => record.receiptNo === draft.receiptNo && record.legacyReadOnly === false), true);
    assert.equal(records.some((record) => record.receiptNo === submitted.receiptNo), true);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("approve and receive substitute receipt stock are separate idempotent transitions", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-receive-"));

  try {
    const product = createProduct(rootDir, { productCode: "APR", name: "เสื้อ APR", category: "เสื้อ" });
    const stockSku = createStockSku(rootDir, {
      productId: product.id,
      sku: "APR-WHITE-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "125",
    });
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: Object.assign(validSubstituteReceiptPayload(), {
        lines: [{ stockSkuId: String(stockSku.id), sku: stockSku.sku, description: "เสื้อ APR", quantity: "4", unitCost: "125" }],
      }),
      uploads: validSlipUpload(),
    });

    const approved = await approveSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, approvedBy: "บัญชี" });
    assert.equal(approved.status, "approved");
    assert.equal(getStockCard(rootDir, stockSku.id).balance.quantityOnHand, 0);

    const received = await receiveSubstituteReceiptStock({
      rootDir,
      receiptNo: submitted.receiptNo,
      receivedDate: "2026-09-05",
      receivedBy: "คลัง",
    });
    assert.equal(received.status, "received");
    assert.equal(received.stockMovements.length, 1);
    assert.equal(getStockCard(rootDir, stockSku.id).balance.quantityOnHand, 4);

    const loaded = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(loaded.payload.stockReceipt.receivedDate, "2026-09-05");
    assert.deepEqual(loaded.payload.stockReceipt.movementIds, received.stockMovements.map((movement) => movement.id));

    const receivedAgain = await receiveSubstituteReceiptStock({
      rootDir,
      receiptNo: submitted.receiptNo,
      receivedDate: "2026-09-05",
      receivedBy: "คลัง",
    });
    assert.equal(receivedAgain.stockMovements.length, 1);
    assert.equal(getStockCard(rootDir, stockSku.id).movements.length, 1);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("receiveSubstituteReceiptStock repeated call is a true no-op: preserves the audit stamp, appends no history, and never double-counts inventory", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-receive-noop-"));

  try {
    const product = createProduct(rootDir, { productCode: "NOP", name: "เสื้อ NOP", category: "เสื้อ" });
    const stockSku = createStockSku(rootDir, {
      productId: product.id,
      sku: "NOP-BLACK-L",
      color: "ดำ",
      size: "L",
      defaultUnitCost: "80",
    });
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: Object.assign(validSubstituteReceiptPayload(), {
        lines: [{ stockSkuId: String(stockSku.id), sku: stockSku.sku, description: "เสื้อ NOP", quantity: "3", unitCost: "80" }],
      }),
      uploads: validSlipUpload(),
    });
    await approveSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, approvedBy: "บัญชี" });

    const received = await receiveSubstituteReceiptStock({
      rootDir,
      receiptNo: submitted.receiptNo,
      receivedDate: "2026-09-05",
      receivedBy: "คลังสินค้า A",
      now: () => "2026-09-05T09:00:00.000Z",
    });
    assert.equal(received.status, "received");
    assert.equal(received.stockMovements.length, 1);

    const loadedFirst = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(loadedFirst.payload.stockReceipt.receivedAt, "2026-09-05T09:00:00.000Z");
    assert.equal(loadedFirst.payload.stockReceipt.receivedBy, "คลังสินค้า A");
    const historyLengthAfterFirstReceive = loadedFirst.payload.statusHistory.length;

    const movementsAfterFirstReceive = listStockMovementsByReference(rootDir, "substitute_receipt", submitted.receiptNo);
    assert.equal(movementsAfterFirstReceive.length, 1);
    const balanceAfterFirstReceive = getStockCard(rootDir, stockSku.id).balance.quantityOnHand;
    assert.equal(balanceAfterFirstReceive, 3);

    // A retry (or double-clicked "receive" button) with a different actor and
    // a later timestamp must not throw, must not rewrite who received the
    // goods and when, must not append to statusHistory, and — separately —
    // must not double-count inventory: no second movement set, no balance
    // change.
    const receivedAgain = await receiveSubstituteReceiptStock({
      rootDir,
      receiptNo: submitted.receiptNo,
      receivedDate: "2026-09-06",
      receivedBy: "คลังสินค้า B",
      now: () => "2026-09-06T15:30:00.000Z",
    });
    assert.equal(receivedAgain.status, "received");

    const loadedAgain = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(loadedAgain.payload.stockReceipt.receivedAt, "2026-09-05T09:00:00.000Z", "original receivedAt must survive a repeat receive");
    assert.equal(loadedAgain.payload.stockReceipt.receivedBy, "คลังสินค้า A", "original receivedBy must survive a repeat receive");
    assert.equal(loadedAgain.payload.statusHistory.length, historyLengthAfterFirstReceive, "repeat receive must append no history entry");

    // Inventory side: movements and balance are unchanged by the second call.
    assert.equal(receivedAgain.stockMovements.length, 1, "repeat receive must not report a second movement set");
    assert.deepEqual(
      receivedAgain.stockMovements.map((movement) => movement.id),
      movementsAfterFirstReceive.map((movement) => movement.id),
      "repeat receive must return the same movement ids created by the first receive",
    );
    const movementsAfterSecondReceive = listStockMovementsByReference(rootDir, "substitute_receipt", submitted.receiptNo);
    assert.equal(movementsAfterSecondReceive.length, 1, "no second purchase-in movement may be created in the database");
    assert.equal(getStockCard(rootDir, stockSku.id).balance.quantityOnHand, balanceAfterFirstReceive, "stock balance must be unchanged by a repeat receive");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("approveSubstituteReceipt records an approved receipt into the monthly expense sheet", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-sheet-"));
  const recordedEntries = [];

  try {
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: validSubstituteReceiptPayload({
        receiptTitle: "ซื้อสต๊อกลงรายจ่าย",
        payeeName: "บริษัทขายส่งตัวอย่าง",
      }),
      uploads: validSlipUpload(),
    });

    const approved = await approveSubstituteReceipt({
      rootDir,
      receiptNo: submitted.receiptNo,
      approvedBy: "บัญชี",
      expenseRecorder: async ({ entry }) => {
        recordedEntries.push(entry);
        return {
          syncStatus: "synced",
          spreadsheetId: "sheet-2026",
          sheetName: "2026-09",
          rowNumber: 2,
          syncedAt: "2026-09-04T10:00:00.000Z",
        };
      },
      now: () => "2026-09-04T10:00:00.000Z",
    });

    assert.equal(approved.status, "approved");
    assert.equal(recordedEntries.length, 1);
    assert.equal(recordedEntries[0].sourceKey, "substitute_receipt:SR-2026-09-0001");
    assert.equal(recordedEntries[0].documentType, "ใบรับรองแทนใบเสร็จรับเงิน");
    assert.equal(recordedEntries[0].documentNo, submitted.receiptNo);
    assert.equal(recordedEntries[0].payeeName, "บริษัทขายส่งตัวอย่าง");
    assert.equal(recordedEntries[0].category, "ซื้อสต๊อกสินค้า");
    assert.equal(recordedEntries[0].grossAmount, "200.00");
    assert.equal(recordedEntries[0].netPayment, "200.00");

    const loaded = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(loaded.payload.sheetSync.syncStatus, "synced");
    assert.equal(loaded.payload.sheetSync.spreadsheetId, "sheet-2026");
    assert.equal(loaded.payload.sheetSync.sheetName, "2026-09");
    assert.equal(loaded.payload.sheetSync.rowNumber, 2);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeSubstituteReceipt marks an approved general expense receipt completed", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));
  try {
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: validSubstituteReceiptPayload({
        receiptType: "general_expense",
        lines: [{ description: "ค่าส่งสินค้า", quantity: "1", unitCost: "85" }],
      }),
      uploads: validSlipUpload(),
    });
    await approveSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, approvedBy: "บัญชี" });

    const completed = await completeSubstituteReceipt({
      rootDir,
      receiptNo: submitted.receiptNo,
      completedBy: "บัญชี",
      now: () => "2026-09-06T15:00:00.000Z",
    });
    assert.equal(completed.status, "completed");
    assert.equal(completed.completedBy, "บัญชี");
    assert.equal(completed.completedAt, "2026-09-06T15:00:00.000Z");

    const loaded = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(loaded.payload.status, "completed");
    assert.equal(loaded.payload.statusLabel, "เสร็จสิ้น");
    assert.equal(loaded.payload.completedAt, "2026-09-06T15:00:00.000Z");
    assert.equal(loaded.payload.completedBy, "บัญชี");
    assert.equal(loaded.payload.statusHistory.at(-1).toStatus, "completed");
    assert.equal(
      loaded.payload.statusHistory.filter((entry) => entry.toStatus === "completed").length,
      1,
    );

    const receipts = await listSubstituteReceipts(rootDir);
    const listedReceipt = receipts.find((receipt) => receipt.receiptNo === submitted.receiptNo);
    assert.equal(listedReceipt.nextAction, "เสร็จสิ้น");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

// Item 8a: appendSubstituteReceiptStatus used to stamp changedAt from the
// real wall clock while its callers (approveSubstituteReceipt,
// receiveSubstituteReceiptStock, completeSubstituteReceipt) stamped their own
// audit field (approvedAt/receivedAt/completedAt) from the injectable `now`
// — one event, two clocks, so statusHistory.at(-1).changedAt could disagree
// with the audit field describing the exact same event. now() is injected
// here specifically so a real clock split would show up as a mismatch
// (real wall-clock time never equals a fixed injected string).
test("appendSubstituteReceiptStatus stamps one timestamp per event: statusHistory.changedAt matches the caller's own audit field", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));
  try {
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: validSubstituteReceiptPayload({
        receiptType: "general_expense",
        lines: [{ description: "ค่าส่งสินค้า", quantity: "1", unitCost: "85" }],
      }),
      uploads: validSlipUpload(),
    });

    await approveSubstituteReceipt({
      rootDir,
      receiptNo: submitted.receiptNo,
      approvedBy: "บัญชี",
      now: () => "2026-09-06T10:00:00.000Z",
    });
    const afterApprove = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(afterApprove.payload.approvedAt, "2026-09-06T10:00:00.000Z");
    assert.equal(
      afterApprove.payload.statusHistory.at(-1).changedAt,
      afterApprove.payload.approvedAt,
      "the approval event's statusHistory entry must carry the exact same timestamp as approvedAt",
    );

    await completeSubstituteReceipt({
      rootDir,
      receiptNo: submitted.receiptNo,
      completedBy: "บัญชี",
      now: () => "2026-09-06T15:00:00.000Z",
    });
    const afterComplete = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(afterComplete.payload.completedAt, "2026-09-06T15:00:00.000Z");
    assert.equal(
      afterComplete.payload.statusHistory.at(-1).changedAt,
      afterComplete.payload.completedAt,
      "the completion event's statusHistory entry must carry the exact same timestamp as completedAt",
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("appendSubstituteReceiptStatus stamps one timestamp for the receive-stock event too", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));
  try {
    const product = createProduct(rootDir, { productCode: "TS8", name: "เสื้อ TS8", category: "เสื้อ" });
    const stockSku = createStockSku(rootDir, {
      productId: product.id,
      sku: "TS8-WHITE-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "100",
    });
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: Object.assign(validSubstituteReceiptPayload(), {
        lines: [{ stockSkuId: String(stockSku.id), sku: stockSku.sku, description: "เสื้อ TS8", quantity: "1", unitCost: "100" }],
      }),
      uploads: validSlipUpload(),
    });
    await approveSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, approvedBy: "บัญชี" });

    await receiveSubstituteReceiptStock({
      rootDir,
      receiptNo: submitted.receiptNo,
      receivedDate: "2026-09-05",
      receivedBy: "คลัง",
      now: () => "2026-09-06T12:00:00.000Z",
    });

    const loaded = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(loaded.payload.stockReceipt.receivedAt, "2026-09-06T12:00:00.000Z");
    assert.equal(
      loaded.payload.statusHistory.at(-1).changedAt,
      loaded.payload.stockReceipt.receivedAt,
      "the receive-stock event's statusHistory entry must carry the exact same timestamp as stockReceipt.receivedAt",
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

// Item 8b: a fresh completion used to hand back pdfFiles entries shaped like
// {name, path, absolutePath, size, pageCount, annexedRawFiles} (straight from
// the PDF generator script), while the idempotent no-op (repeat completion)
// branch handed back {name, path, absolutePath, url} (from listPdfFiles) —
// same field, two shapes, depending on whether the caller happened to be
// first. Settled on the listPdfFiles shape (carries a working download url,
// which is what a caller of approve/receive/complete actually wants; nothing
// in this codebase reads size/pageCount off these responses — the browser
// only ever reads pdfFiles.length).
test("completeSubstituteReceipt's pdfFiles carry the same {name, url} shape on a fresh completion and on the idempotent repeat", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));
  try {
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: validSubstituteReceiptPayload({
        receiptType: "general_expense",
        lines: [{ description: "ค่าส่งสินค้า", quantity: "1", unitCost: "85" }],
      }),
      uploads: validSlipUpload(),
    });
    await approveSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, approvedBy: "บัญชี" });

    const firstComplete = await completeSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, completedBy: "บัญชี" });
    const repeatComplete = await completeSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, completedBy: "someone-else" });

    assert.ok(firstComplete.pdfFiles.length > 0);
    for (const file of firstComplete.pdfFiles) {
      assert.ok(file.url, "a fresh completion's pdfFiles entries must carry a working url, not just size/pageCount");
    }
    assert.deepEqual(
      firstComplete.pdfFiles.map((file) => ({ name: file.name, url: file.url })),
      repeatComplete.pdfFiles.map((file) => ({ name: file.name, url: file.url })),
      "a fresh completion and an idempotent repeat must hand back the same pdfFiles shape",
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeSubstituteReceipt is idempotent when a completed receipt is completed again", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));
  try {
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: validSubstituteReceiptPayload({
        receiptType: "general_expense",
        lines: [{ description: "ค่าส่งสินค้า", quantity: "1", unitCost: "85" }],
      }),
      uploads: validSlipUpload(),
    });
    await approveSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, approvedBy: "บัญชี" });
    await completeSubstituteReceipt({
      rootDir,
      receiptNo: submitted.receiptNo,
      completedBy: "บัญชี",
      now: () => "2026-09-06T15:00:00.000Z",
    });
    const afterFirstComplete = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    const historyLengthAfterFirstComplete = afterFirstComplete.payload.statusHistory.length;

    // A retry (double-click, replayed request, different actor) must not overwrite
    // the audit-trail fields recorded by the original completion.
    const completedAgain = await completeSubstituteReceipt({
      rootDir,
      receiptNo: submitted.receiptNo,
      completedBy: "ผู้จัดการ",
      now: () => "2026-09-06T16:00:00.000Z",
    });
    assert.equal(completedAgain.status, "completed");
    assert.equal(completedAgain.completedAt, "2026-09-06T15:00:00.000Z");
    assert.equal(completedAgain.completedBy, "บัญชี");

    const loadedAgain = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(loadedAgain.payload.completedAt, "2026-09-06T15:00:00.000Z");
    assert.equal(loadedAgain.payload.completedBy, "บัญชี");
    assert.equal(loadedAgain.payload.statusHistory.length, historyLengthAfterFirstComplete);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeSubstituteReceipt marks a received stock purchase receipt completed", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));
  try {
    const product = createProduct(rootDir, { productCode: "CMP", name: "เสื้อ CMP", category: "เสื้อ" });
    const stockSku = createStockSku(rootDir, {
      productId: product.id,
      sku: "CMP-WHITE-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "100",
    });
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: Object.assign(validSubstituteReceiptPayload(), {
        lines: [{ stockSkuId: String(stockSku.id), sku: stockSku.sku, description: "เสื้อ CMP", quantity: "2", unitCost: "100" }],
      }),
      uploads: validSlipUpload(),
    });
    await approveSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, approvedBy: "บัญชี" });
    await receiveSubstituteReceiptStock({
      rootDir,
      receiptNo: submitted.receiptNo,
      receivedDate: "2026-09-05",
      receivedBy: "คลัง",
    });

    const completed = await completeSubstituteReceipt({
      rootDir,
      receiptNo: submitted.receiptNo,
      completedBy: "บัญชี",
    });
    assert.equal(completed.status, "completed");

    // Completing the receipt must not touch the already-recorded stock movement / balance.
    assert.equal(getStockCard(rootDir, stockSku.id).balance.quantityOnHand, 2);

    const loaded = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(loaded.payload.status, "completed");
    assert.equal(loaded.payload.stockReceipt.movementIds.length, 1);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeSubstituteReceipt refuses to complete a receipt still pending approval", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));
  try {
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: validSubstituteReceiptPayload(),
      uploads: validSlipUpload(),
    });

    await assert.rejects(
      completeSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, completedBy: "บัญชี" }),
      /Invalid substitute receipt status transition: pending_approval -> completed/,
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeSubstituteReceipt does not allow receiving stock after completion", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-"));
  try {
    const product = createProduct(rootDir, { productCode: "PST", name: "เสื้อ PST", category: "เสื้อ" });
    const stockSku = createStockSku(rootDir, {
      productId: product.id,
      sku: "PST-WHITE-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "100",
    });
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: Object.assign(validSubstituteReceiptPayload(), {
        lines: [{ stockSkuId: String(stockSku.id), sku: stockSku.sku, description: "เสื้อ PST", quantity: "1", unitCost: "100" }],
      }),
      uploads: validSlipUpload(),
    });
    await approveSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, approvedBy: "บัญชี" });
    const received = await receiveSubstituteReceiptStock({
      rootDir,
      receiptNo: submitted.receiptNo,
      receivedDate: "2026-09-05",
      receivedBy: "คลัง",
    });
    assert.equal(received.stockMovements.length, 1);
    await completeSubstituteReceipt({ rootDir, receiptNo: submitted.receiptNo, completedBy: "บัญชี" });

    await assert.rejects(
      receiveSubstituteReceiptStock({
        rootDir,
        receiptNo: submitted.receiptNo,
        receivedDate: "2026-09-05",
        receivedBy: "คลัง",
      }),
      /Invalid substitute receipt status transition: completed -> received/,
    );
    assert.deepEqual(
      listStockMovementsByReference(rootDir, "substitute_receipt", submitted.receiptNo).map((movement) => movement.id),
      received.stockMovements.map((movement) => movement.id),
      "a rejected post-completion receive must retain the original movement set",
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("approveExpenseRequest moves a submitted request to approved and records monthly expense", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-approve-"));
  const recordedEntries = [];

  try {
    const submitted = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ค่าส่งพัสดุ",
        requestType: "reimbursement",
        requesterName: "คุณส่ง",
        businessPurpose: "ค่าส่งสินค้า",
        paymentTargetName: "ขนส่งตัวอย่าง",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "ค่าส่ง/ขนส่ง",
            description: "ค่าส่งสินค้า",
            vendor: "ขนส่งตัวอย่าง",
            amountBeforeVat: "100",
            vatAmount: "7",
            withholdingTax: "3",
          },
        ],
      },
      uploads: [],
    });

    const approved = await approveExpenseRequest({
      rootDir,
      requestNo: submitted.requestNo,
      approvedBy: "บัญชี",
      expenseRecorder: async ({ entry }) => {
        recordedEntries.push(entry);
        return {
          syncStatus: "synced",
          spreadsheetId: "sheet-2026",
          sheetName: "2026-09",
          rowNumber: 2,
          syncedAt: "2026-09-04T10:00:00.000Z",
        };
      },
      now: () => "2026-09-04T10:00:00.000Z",
    });

    assert.equal(approved.status, "approved");
    assert.equal(recordedEntries.length, 1);
    assert.equal(recordedEntries[0].sourceKey, "expense_request:REQ-2026-09-0001");
    assert.equal(recordedEntries[0].documentType, "ใบเบิกจ่าย");
    assert.equal(recordedEntries[0].documentNo, submitted.requestNo);
    assert.equal(recordedEntries[0].payeeName, "ขนส่งตัวอย่าง");
    assert.equal(recordedEntries[0].category, "ค่าส่ง/ขนส่ง");
    assert.equal(recordedEntries[0].grossAmount, "107.00");
    assert.equal(recordedEntries[0].withholdingTax, "3.00");
    assert.equal(recordedEntries[0].netPayment, "104.00");

    const loaded = await getSubmittedExpenseRequest(rootDir, submitted.requestNo);
    assert.equal(loaded.payload.status, "approved");
    assert.equal(loaded.payload.statusLabel, "อนุมัติแล้ว");
    assert.equal(loaded.payload.sheetSync.syncStatus, "synced");
    assert.equal(loaded.payload.sheetSync.spreadsheetId, "sheet-2026");

    const requests = await listExpenseRequests(rootDir);
    const approvedRecord = requests.find((request) => request.requestNo === submitted.requestNo);
    assert.equal(approvedRecord.status, "approved");
    assert.equal(approvedRecord.sheetSyncStatus, "synced");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("approveExpenseRequest repairs a Supabase-shaped payload before regenerating files", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-cloud-payload-"));
  try {
    const submitted = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ค่าใช้จ่ายจาก Supabase",
        requestType: "reimbursement",
        requesterName: "ผู้ขอ",
        businessPurpose: "ทดสอบ payload cloud",
        paymentTargetName: "ร้านทดสอบ",
        expenseLines: [{ description: "สินค้า", amountBeforeVat: "100", vatAmount: "0", withholdingTax: "0" }],
      },
    });
    const stored = await getSubmittedExpenseRequest(rootDir, submitted.requestNo);
    const cloudShapedPayload = { ...stored.payload };
    delete cloudShapedPayload.evidence;
    delete cloudShapedPayload.totals;
    delete cloudShapedPayload.requestTypeLabel;
    await writeFile(
      join(rootDir, stored.folderPath, "data", "submission.json"),
      `${JSON.stringify(cloudShapedPayload, null, 2)}\n`,
      "utf8",
    );

    const approved = await approveExpenseRequest({
      rootDir,
      requestNo: submitted.requestNo,
      approvedBy: "บัญชี",
      expenseRecorder: async () => ({ syncStatus: "not_required" }),
    });

    assert.equal(approved.status, "approved");
    const repaired = await getSubmittedExpenseRequest(rootDir, submitted.requestNo);
    assert.ok(repaired.payload.evidence);
    assert.ok(repaired.payload.totals);
    assert.equal(repaired.payload.requestTypeLabel, "เบิกคืนพนักงาน");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("rejectExpenseRequest returns a pending request to draft with a reason", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-reject-"));
  try {
    const submitted = await saveExpenseSubmission({ rootDir, payload: validExpensePayload() });
    const rejected = await rejectExpenseRequest({
      rootDir,
      requestNo: submitted.requestNo,
      rejectedBy: "บัญชี",
      reason: "กรุณาแนบใบเสร็จเพิ่มเติม",
      now: () => "2026-09-04T10:00:00.000Z",
    });
    assert.equal(rejected.status, "draft");
    const loaded = await getSubmittedExpenseRequest(rootDir, submitted.requestNo);
    assert.equal(loaded.payload.rejectionReason, "กรุณาแนบใบเสร็จเพิ่มเติม");
    assert.equal(loaded.payload.statusHistory.at(-1).note, "rejected");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("rejectSubstituteReceipt returns a pending receipt to draft with a reason", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-reject-"));
  try {
    const submitted = await saveSubstituteReceiptSubmission({ rootDir, payload: validSubstituteReceiptPayload(), uploads: validSlipUpload() });
    const rejected = await rejectSubstituteReceipt({
      rootDir,
      receiptNo: submitted.receiptNo,
      rejectedBy: "บัญชี",
      reason: "กรุณาตรวจสอบรายการสินค้า",
      now: () => "2026-09-04T10:00:00.000Z",
    });
    assert.equal(rejected.status, "draft");
    const loaded = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(loaded.payload.rejectionReason, "กรุณาตรวจสอบรายการสินค้า");
    assert.equal(loaded.payload.statusHistory.at(-1).note, "rejected");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeExpenseRequest transitions approved request to completed", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));
  try {
    const saved = await saveExpenseSubmission({ rootDir, payload: validExpensePayload() });
    await approveExpenseRequest({
      rootDir,
      requestNo: saved.requestNo,
      approvedBy: "เจ้าของ",
      expenseRecorder: async () => ({ syncStatus: "not_required" }),
    });
    const completed = await completeExpenseRequest({
      rootDir,
      requestNo: saved.requestNo,
      completedBy: "บัญชี",
      now: () => "2026-09-06T15:00:00.000Z",
    });
    assert.equal(completed.status, "completed");
    assert.equal(completed.completedBy, "บัญชี");
    assert.equal(completed.completedAt, "2026-09-06T15:00:00.000Z");

    const loaded = await getSubmittedExpenseRequest(rootDir, saved.requestNo);
    assert.equal(loaded.payload.status, "completed");
    assert.equal(loaded.payload.statusLabel, "เสร็จสิ้น");
    assert.equal(loaded.payload.completedAt, "2026-09-06T15:00:00.000Z");
    assert.equal(loaded.payload.completedBy, "บัญชี");
    assert.equal(loaded.payload.statusHistory.at(-1).toStatus, "completed");
    assert.equal(
      loaded.payload.statusHistory.filter((entry) => entry.toStatus === "completed").length,
      1,
    );

    const requests = await listExpenseRequests(rootDir);
    const listedRequest = requests.find((request) => request.requestNo === saved.requestNo);
    assert.equal(listedRequest.nextAction, "เสร็จสิ้น");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

// Item 8b, expense-request side of the same fix: completeExpenseRequest's
// fresh-completion branch used to hand back the raw PDF-generator shape
// (size/pageCount, no url) while its own idempotent repeat branch used
// listPdfFiles's shape (url, no size/pageCount). Both must now agree.
test("completeExpenseRequest's pdfFiles carry the same {name, url} shape on a fresh completion and on the idempotent repeat", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));
  try {
    const saved = await saveExpenseSubmission({ rootDir, payload: validExpensePayload() });
    await approveExpenseRequest({
      rootDir,
      requestNo: saved.requestNo,
      approvedBy: "เจ้าของ",
      expenseRecorder: async () => ({ syncStatus: "not_required" }),
    });

    const firstComplete = await completeExpenseRequest({ rootDir, requestNo: saved.requestNo, completedBy: "บัญชี" });
    const repeatComplete = await completeExpenseRequest({ rootDir, requestNo: saved.requestNo, completedBy: "someone-else" });

    assert.ok(firstComplete.pdfFiles.length > 0);
    for (const file of firstComplete.pdfFiles) {
      assert.ok(file.url, "a fresh completion's pdfFiles entries must carry a working url, not just size/pageCount");
    }
    assert.deepEqual(
      firstComplete.pdfFiles.map((file) => ({ name: file.name, url: file.url })),
      repeatComplete.pdfFiles.map((file) => ({ name: file.name, url: file.url })),
      "a fresh completion and an idempotent repeat must hand back the same pdfFiles shape",
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeExpenseRequest refuses to complete a request that was never approved", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));
  try {
    const saved = await saveExpenseSubmission({ rootDir, payload: validExpensePayload() });

    await assert.rejects(
      completeExpenseRequest({ rootDir, requestNo: saved.requestNo, completedBy: "บัญชี" }),
    /Invalid expense request status transition: pending_approval -> completed/,
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeExpenseRequest is idempotent when a completed request is completed again", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));
  try {
    const saved = await saveExpenseSubmission({ rootDir, payload: validExpensePayload() });
    await approveExpenseRequest({
      rootDir,
      requestNo: saved.requestNo,
      approvedBy: "เจ้าของ",
      expenseRecorder: async () => ({ syncStatus: "not_required" }),
    });
    await completeExpenseRequest({
      rootDir,
      requestNo: saved.requestNo,
      completedBy: "บัญชี",
      now: () => "2026-09-06T15:00:00.000Z",
    });
    const afterFirstComplete = await getSubmittedExpenseRequest(rootDir, saved.requestNo);
    const historyLengthAfterFirstComplete = afterFirstComplete.payload.statusHistory.length;

    // A retry (double-click, replayed request, different actor) must not overwrite
    // the audit-trail fields recorded by the original completion.
    const completedAgain = await completeExpenseRequest({
      rootDir,
      requestNo: saved.requestNo,
      completedBy: "ผู้จัดการ",
      now: () => "2026-09-06T16:00:00.000Z",
    });
    assert.equal(completedAgain.status, "completed");
    assert.equal(completedAgain.completedAt, "2026-09-06T15:00:00.000Z");
    assert.equal(completedAgain.completedBy, "บัญชี");

    const loadedAgain = await getSubmittedExpenseRequest(rootDir, saved.requestNo);
    assert.equal(loadedAgain.payload.completedAt, "2026-09-06T15:00:00.000Z");
    assert.equal(loadedAgain.payload.completedBy, "บัญชี");
    assert.equal(loadedAgain.payload.statusHistory.length, historyLengthAfterFirstComplete);

    // Cannot fall back to approved once completed.
    await assert.rejects(
      approveExpenseRequest({
        rootDir,
        requestNo: saved.requestNo,
        approvedBy: "เจ้าของ",
        expenseRecorder: async () => ({ syncStatus: "not_required" }),
      }),
      /Invalid expense request status transition: completed -> approved/,
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveExpenseSubmission includes the reimbursement PDF inside the audit packet", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    const result = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ค่าแพ็คสินค้า",
        requestType: "reimbursement",
        requesterName: "คุณตัวอย่าง",
        businessPurpose: "ซื้อวัสดุแพ็คสินค้า",
        paymentTargetName: "คุณตัวอย่าง",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "วัสดุสิ้นเปลือง",
            description: "ถุงแพ็คสินค้า",
            vendor: "ร้านแพ็คสินค้า",
            amountBeforeVat: "100",
            vatAmount: "7",
            withholdingTax: "0",
          },
        ],
      },
      uploads: [],
    });

    const reimbursementPdf = result.pdfFiles.find((file) => file.name === "01_ใบเบิกจ่าย.pdf");
    const auditPacket = result.pdfFiles.find((file) => file.name === "02_ชุดรวมส่งตรวจ_audit-packet.pdf");
    assert.equal(auditPacket.annexedRawFiles, 0);
    // No evidence, so the packet is the form and nothing else.
    assert.equal(auditPacket.pageCount, reimbursementPdf.pageCount);
    assert.deepEqual(auditPacket.problemFiles, []);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveExpenseSubmission injects company settings into saved data and PDFs", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    await saveCompanySettings({
      rootDir,
      legalName: "หจก.สวีทเฮาส์ เดซี่",
      taxId: "0103569007277",
      branch: "สำนักงานใหญ่",
      address: "500 หมู่ 10 แขวงหนองแขม เขตหนองแขม กรุงเทพฯ 10160",
    });

    const result = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ค่าโฆษณา",
        requestType: "reimbursement",
        requesterName: "คุณตัวอย่าง",
        businessPurpose: "ลงโฆษณา TikTok",
        paymentTargetName: "TikTok",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "ค่าโฆษณา",
            description: "ค่าโฆษณา TikTok",
            vendor: "TikTok",
            amountBeforeVat: "100",
            vatAmount: "0",
            withholdingTax: "0",
          },
        ],
      },
      uploads: [],
    });

    const savedJson = JSON.parse(await readFile(join(result.absoluteFolderPath, "data", "submission.json"), "utf8"));
    assert.deepEqual(savedJson.company, {
      legalName: "หจก.สวีทเฮาส์ เดซี่",
      taxId: "0103569007277",
      branch: "สำนักงานใหญ่",
      address: "500 หมู่ 10 แขวงหนองแขม เขตหนองแขม กรุงเทพฯ 10160",
    });

    const reimbursementText = await extractPdfText(join(result.absoluteFolderPath, "pdf", "01_ใบเบิกจ่าย.pdf"));
    assert.match(reimbursementText, /หจก\.สวีทเฮาส์ เดซี่/);
    assert.match(reimbursementText, /0103569007277/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveExpenseSubmission renders signable approval lines in the reimbursement PDF", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    const result = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ค่าโฆษณา",
        requestType: "reimbursement",
        requesterName: "คุณตัวอย่าง",
        businessPurpose: "ลงโฆษณา TikTok",
        paymentTargetName: "TikTok",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "ค่าโฆษณา",
            description: "ค่าโฆษณา TikTok",
            vendor: "TikTok",
            amountBeforeVat: "100",
            vatAmount: "0",
            withholdingTax: "0",
          },
        ],
      },
      uploads: [],
    });

    const reimbursementText = await extractPdfText(join(result.absoluteFolderPath, "pdf", "01_ใบเบิกจ่าย.pdf"));
    assert.match(reimbursementText, /ลงชื่อผู้ขอเบิก/);
    assert.match(reimbursementText, /ลงชื่อผู้ตรวจเอกสารบัญชี/);
    assert.match(reimbursementText, /ลงชื่อผู้อนุมัติ/);
    // The payer signs the payment voucher instead.
    assert.doesNotMatch(reimbursementText, /ลงชื่อผู้จ่ายเงิน/);
    assert.doesNotMatch(reimbursementText, /Checklist หลักฐาน/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveExpenseSubmission copies draft raw files into the final request folder", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    const draft = await saveExpenseDraft({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ร่างค่าส่ง",
        requestType: "reimbursement",
        requesterName: "คุณร่าง",
        businessPurpose: "ค่าส่งสินค้า",
        paymentTargetName: "คุณร่าง",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "ค่าส่ง/ขนส่ง",
            description: "ค่าส่งสินค้า",
            vendor: "ขนส่งตัวอย่าง",
            amountBeforeVat: "100",
            vatAmount: "7",
            withholdingTax: "0",
          },
        ],
      },
      uploads: [
        {
          evidenceKey: "vendorPaymentSlip",
          originalName: "slip.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("draft slip"),
        },
      ],
    });

    const final = await saveExpenseSubmission({
      rootDir,
      payload: {
        requestNo: draft.requestNo,
      },
      uploads: [],
    });

    assert.equal(final.requestNo, draft.requestNo);
    assert.deepEqual(final.rawFiles.map((file) => file.storedName), ["A3_vendor-payment-slip_001.jpg"]);
    assert.equal(await readFile(join(final.absoluteFolderPath, "raw", "A3_vendor-payment-slip_001.jpg"), "utf8"), "draft slip");

    const submitted = await getSubmittedExpenseRequest(rootDir, draft.requestNo);
    assert.equal(submitted.status, "pending_approval");
    assert.equal(submitted.payload.requestNo, draft.requestNo);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("getSubmittedExpenseRequest returns editable saved request data with raw evidence files", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    const submitted = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ค่าส่งพัสดุ",
        requestType: "reimbursement",
        requesterName: "คุณส่ง",
        requesterRole: "marketing",
        requesterContact: "Line shop",
        expenseDate: "2026-09-05",
        businessPurpose: "ค่าส่งสินค้า",
        paymentTargetName: "คุณส่ง",
        paymentBankName: "กสิกรไทย",
        paymentAccountNo: "123-4-56789-0",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "ค่าส่ง/ขนส่ง",
            description: "ค่าส่งสินค้า",
            vendor: "ขนส่งตัวอย่าง",
            amountBeforeVat: "100",
            vatAmount: "7",
            withholdingTax: "0",
          },
        ],
      },
      uploads: [
        {
          evidenceKey: "receipt",
          originalName: "receipt.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("receipt image"),
        },
      ],
    });

    const editable = await getSubmittedExpenseRequest(rootDir, submitted.requestNo);

    assert.equal(editable.requestNo, "REQ-2026-09-0001");
    assert.equal(editable.payload.requesterRole, "marketing");
    assert.equal(editable.payload.paymentBankName, "กสิกรไทย");
    assert.equal(editable.evidenceFiles.receipt[0].storedName, "A1_receipt_001.jpg");
    assert.equal(editable.editUrl, "/expense-request?requestNo=REQ-2026-09-0001");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveExpenseSubmission sends an edit while pending approval again and keeps its history and evidence", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    const submitted = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ค่าส่งพัสดุ",
        requestType: "reimbursement",
        requesterName: "คุณส่ง",
        requesterRole: "marketing",
        requesterContact: "Line shop",
        expenseDate: "2026-09-05",
        businessPurpose: "ค่าส่งสินค้า",
        paymentTargetName: "คุณส่ง",
        paymentBankName: "กสิกรไทย",
        paymentAccountNo: "123-4-56789-0",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "ค่าส่ง/ขนส่ง",
            description: "ค่าส่งสินค้า",
            vendor: "ขนส่งตัวอย่าง",
            amountBeforeVat: "100",
            vatAmount: "7",
            withholdingTax: "0",
          },
        ],
      },
      uploads: [
        {
          evidenceKey: "receipt",
          originalName: "receipt.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("receipt image"),
        },
      ],
    });

    await syncExpenseRequestToDrive({
      rootDir,
      requestNo: submitted.requestNo,
      now: () => "2026-09-01T10:00:00.000Z",
      driveUploader: async () => ({
        driveFolderId: "drive-folder-123",
        driveFolderUrl: "https://drive.google.com/drive/folders/drive-folder-123",
        drivePath: "หจก.สวีทเฮาส์ เดซี่/เอกสารบัญชี/2026/09/เบิกจ่าย/REQ-2026-09-0001_ค่าส่งพัสดุ",
        uploadedFileCount: 4,
        syncStatus: "synced",
      }),
    });

    const repeated = await saveExpenseSubmission({
      rootDir,
      payload: { requestNo: submitted.requestNo, requestTitle: "แก้ไขหลังส่ง" },
      uploads: [],
    });
    assert.equal(repeated.requestNo, submitted.requestNo);
    assert.equal(repeated.status, "pending_approval");

    const saved = await getSubmittedExpenseRequest(rootDir, submitted.requestNo);
    assert.equal(saved.payload.requesterName, "คุณส่ง");
    assert.equal(saved.payload.requestTitle, "แก้ไขหลังส่ง");
    assert.equal(saved.payload.status, "pending_approval");
    assert.equal(saved.payload.statusHistory.length, 2);
    assert.equal(saved.payload.statusHistory[0].toStatus, "pending_approval");
    assert.equal(saved.payload.statusHistory[1].previousSubmittedAt, saved.payload.statusHistory[0].changedAt);
    assert.equal(saved.evidenceFiles.receipt[0].storedName, "A1_receipt_001.jpg");
    const requests = await listExpenseRequests(rootDir);
    assert.equal(requests.filter((request) => request.status === "pending_approval").length, 1);
    const submittedRecord = requests.find((request) => request.requestNo === submitted.requestNo);
    assert.equal(submittedRecord.syncStatus, "synced");
    assert.equal(submittedRecord.driveFolderUrl, "https://drive.google.com/drive/folders/drive-folder-123");
    assert.equal(submittedRecord.editUrl, "/expense-request?requestNo=REQ-2026-09-0001");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveSubstituteReceiptSubmission sends an edit while pending approval again and keeps its history and evidence", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-edit-"));

  try {
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: validSubstituteReceiptPayload({ receiptTitle: "ก่อนแก้ไข" }),
      uploads: validSlipUpload(),
    });

    const repeated = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: { receiptNo: submitted.receiptNo, receiptTitle: "แก้ไขหลังส่ง" },
      uploads: [],
      createStockMovements: false,
    });

    assert.equal(repeated.receiptNo, submitted.receiptNo);
    assert.equal(repeated.status, "pending_approval");
    const saved = await getSubmittedSubstituteReceipt(rootDir, submitted.receiptNo);
    assert.equal(saved.payload.receiptTitle, "แก้ไขหลังส่ง");
    assert.equal(saved.payload.status, "pending_approval");
    assert.equal(saved.payload.statusHistory.length, 2);
    assert.equal(saved.payload.statusHistory[0].toStatus, "pending_approval");
    assert.equal(saved.payload.statusHistory[1].previousSubmittedAt, saved.payload.statusHistory[0].changedAt);
    assert.equal(saved.evidenceFiles.paymentSlip[0].storedName, "B1_payment-slip_001.jpg");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("listExpenseRequests combines submitted requests and editable drafts", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    const draft = await saveExpenseDraft({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ร่างค่าแพ็คสินค้า",
        requestType: "reimbursement",
        requesterName: "คุณร่าง",
        businessPurpose: "ซื้อวัสดุแพ็คสินค้า",
        paymentTargetName: "คุณร่าง",
        expenseLines: [],
      },
      uploads: [
        {
          evidenceKey: "receipt",
          originalName: "receipt.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("receipt image"),
        },
      ],
    });

    const submitted = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ค่าส่งพัสดุ",
        requestType: "reimbursement",
        requesterName: "คุณส่ง",
        businessPurpose: "ค่าส่งสินค้า",
        paymentTargetName: "คุณส่ง",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "ค่าส่ง/ขนส่ง",
            description: "ค่าส่งสินค้า",
            vendor: "ขนส่งตัวอย่าง",
            amountBeforeVat: "100",
            vatAmount: "7",
            withholdingTax: "0",
          },
        ],
      },
      uploads: [
        {
          evidenceKey: "receipt",
          originalName: "receipt.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("receipt image"),
        },
      ],
    });

    const requests = await listExpenseRequests(rootDir);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map((request) => request.status).sort(), ["draft", "pending_approval"]);

    const draftRecord = requests.find((request) => request.status === "draft");
    assert.equal(draftRecord.requestNo, draft.requestNo);
    assert.equal(draftRecord.editUrl, `/expense-request?requestNo=${encodeURIComponent(draft.requestNo)}`);

    const submittedRecord = requests.find((request) => request.status === "pending_approval");
    assert.equal(submittedRecord.requestNo, submitted.requestNo);
    assert.equal(submittedRecord.pdfFiles.length, 2);
    assert.equal(submittedRecord.rawFiles.length, 1);
    assert.match(submittedRecord.pdfFiles[0].url, new RegExp(`^/api/expense-requests/${submitted.requestNo}/files/pdf/`));
    assert.equal(submittedRecord.rawFiles[0].url, `/api/expense-requests/${submitted.requestNo}/files/raw/A1_receipt_001.jpg`);
    assert.match(submittedRecord.folderPath, /documents\/2026\/09\/เบิกจ่าย/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("getExpenseRequestFile resolves request files without allowing path traversal", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));

  try {
    const submitted = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ค่าส่งพัสดุ",
        requestType: "reimbursement",
        requesterName: "คุณส่ง",
        businessPurpose: "ค่าส่งสินค้า",
        paymentTargetName: "คุณส่ง",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "ค่าส่ง/ขนส่ง",
            description: "ค่าส่งสินค้า",
            vendor: "ขนส่งตัวอย่าง",
            amountBeforeVat: "100",
            vatAmount: "7",
            withholdingTax: "0",
          },
        ],
      },
      uploads: [
        {
          evidenceKey: "receipt",
          originalName: "receipt.jpg",
          type: "image/jpeg",
          buffer: Buffer.from("receipt image"),
        },
      ],
    });

    const rawFile = await getExpenseRequestFile({
      rootDir,
      requestNo: submitted.requestNo,
      section: "raw",
      fileName: "A1_receipt_001.jpg",
    });
    assert.equal(await readFile(rawFile.absolutePath, "utf8"), "receipt image");

    await assert.rejects(
      () => getExpenseRequestFile({
        rootDir,
        requestNo: submitted.requestNo,
        section: "raw",
        fileName: "../data/submission.json",
      }),
      /Invalid file name/,
    );
    await assert.rejects(
      () => getExpenseRequestFile({
        rootDir,
        requestNo: submitted.requestNo,
        section: "data",
        fileName: "submission.json",
      }),
      /Invalid file section/,
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("syncExpenseRequestToDrive uploads a submitted request folder with Google Drive API and records metadata", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-expense-"));
  const calls = [];

  try {
    const submitted = await saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "ค่าส่งพัสดุ",
        requestType: "reimbursement",
        requesterName: "คุณส่ง",
        businessPurpose: "ค่าส่งสินค้า",
        paymentTargetName: "คุณส่ง",
        expenseLines: [
          {
            date: "2026-09-05",
            category: "ค่าส่ง/ขนส่ง",
            description: "ค่าส่งสินค้า",
            vendor: "ขนส่งตัวอย่าง",
            amountBeforeVat: "100",
            vatAmount: "7",
            withholdingTax: "0",
          },
        ],
      },
      uploads: [],
    });

    const result = await syncExpenseRequestToDrive({
      rootDir,
      requestNo: submitted.requestNo,
      now: () => "2026-09-01T10:00:00.000Z",
      driveUploader: async (options) => {
        calls.push(options);
        return {
          driveFolderId: "drive-folder-123",
          driveFolderUrl: "https://drive.google.com/drive/folders/drive-folder-123",
          drivePath: "หจก.สวีทเฮาส์ เดซี่/เอกสารบัญชี/2026/09/เบิกจ่าย/REQ-2026-09-0001_ค่าส่งพัสดุ",
          uploadedFileCount: 4,
          syncStatus: "synced",
        };
      },
    });

    assert.equal(result.syncStatus, "synced");
    assert.equal(result.syncedAt, "2026-09-01T10:00:00.000Z");
    assert.equal(result.driveFolderId, "drive-folder-123");
    assert.equal(result.driveFolderUrl, "https://drive.google.com/drive/folders/drive-folder-123");
    assert.equal(result.uploadedFileCount, 4);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].rootDir, rootDir);
    assert.equal(calls[0].drivePath, "2026/09/ใบเบิกค่าใช้จ่าย");
    assert.equal(calls[0].layoutVersion, 2);
    assert.ok(calls[0].files.some((file) => file.relativePath.startsWith(`${submitted.requestNo}__`)));

    const metadata = JSON.parse(await readFile(join(submitted.absoluteFolderPath, "data", "drive-sync.json"), "utf8"));
    assert.equal(metadata.syncStatus, "synced");
    assert.equal(metadata.driveFolderUrl, result.driveFolderUrl);

    const requests = await listExpenseRequests(rootDir);
    const submittedRecord = requests.find((request) => request.requestNo === submitted.requestNo);
    assert.equal(submittedRecord.syncStatus, "synced");
    assert.equal(submittedRecord.driveFolderUrl, result.driveFolderUrl);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("syncSubstituteReceiptToDrive uploads a submitted receipt folder with Google Drive API and records metadata", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-substitute-sync-"));
  const calls = [];

  try {
    const submitted = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: validSubstituteReceiptPayload({ receiptTitle: "ซื้อสต๊อก sync" }),
      uploads: validSlipUpload(),
    });

    const result = await syncSubstituteReceiptToDrive({
      rootDir,
      receiptNo: submitted.receiptNo,
      now: () => "2026-09-02T10:00:00.000Z",
      driveUploader: async (options) => {
        calls.push(options);
        return {
          driveFolderId: "drive-folder-sr-123",
          driveFolderUrl: "https://drive.google.com/drive/folders/drive-folder-sr-123",
          drivePath: "หจก.สวีทเฮาส์ เดซี่/เอกสารบัญชี/2026/09/ใบรับรองแทนใบเสร็จ/SR-2026-09-0001_ซื้อสต๊อก-sync",
          uploadedFileCount: 5,
          syncStatus: "synced",
        };
      },
    });

    assert.equal(result.syncStatus, "synced");
    assert.equal(result.syncedAt, "2026-09-02T10:00:00.000Z");
    assert.equal(result.receiptNo, submitted.receiptNo);
    assert.equal(result.driveFolderId, "drive-folder-sr-123");
    assert.equal(result.driveFolderUrl, "https://drive.google.com/drive/folders/drive-folder-sr-123");
    assert.equal(result.uploadedFileCount, 5);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].rootDir, rootDir);
    assert.equal(calls[0].drivePath, "2026/09/ใบรับรองแทนใบเสร็จรับเงิน");
    assert.equal(calls[0].layoutVersion, 2);
    assert.ok(calls[0].files.some((file) => file.relativePath.startsWith(`${submitted.receiptNo}__`)));
    assert.ok(calls[0].files.some((file) => file.relativePath.startsWith("raw/")));

    const metadata = JSON.parse(await readFile(join(submitted.absoluteFolderPath, "data", "drive-sync.json"), "utf8"));
    assert.equal(metadata.syncStatus, "synced");
    assert.equal(metadata.driveFolderUrl, result.driveFolderUrl);

    const receipts = await listSubstituteReceipts(rootDir);
    const submittedRecord = receipts.find((receipt) => receipt.receiptNo === submitted.receiptNo);
    assert.equal(submittedRecord.syncStatus, "synced");
    assert.equal(submittedRecord.driveFolderUrl, result.driveFolderUrl);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

async function makeCancellationTemplate(rootDir, documentKind, receiptType = undefined) {
  const templates = await listWorkflowTemplates(rootDir);
  const base = templates.find((template) => template.templateId === "director_expense_transfer");
  const step = { stepId: "step-001", documentKind };
  if (receiptType) step.receiptType = receiptType;
  return saveWorkflowTemplate({
    rootDir,
    template: {
      ...base,
      templateId: `cancellation_${documentKind}_${receiptType || "default"}`,
      documentSteps: [step],
    },
  });
}

test("cancelWorkflowTransaction cancels an incomplete child, deletes exact parent and child Sheet keys, and is idempotent", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-"));
  const deleted = [];
  try {
    const template = await makeCancellationTemplate(rootDir, "expense_request");
    const transaction = await startWorkflowTransaction({
      rootDir,
      templateId: template.templateId,
      accountingMonth: "2026-09",
      title: "ยกเลิก workflow ทดสอบ",
      now: () => "2026-09-21T08:00:00.000Z",
    });
    const request = await saveExpenseSubmission({
      rootDir,
      payload: validExpensePayload({
        transactionNo: transaction.transactionNo,
        workflowTemplateId: template.templateId,
        workflowStepId: "step-001",
      }),
    });

    const sheetDeleter = async (input) => {
      deleted.push({ ...input });
      return { sourceKey: input.sourceKey, status: "deleted", deletedCount: 1, checkedLocations: [] };
    };
    const result = await cancelWorkflowTransaction({
      rootDir,
      transactionNo: transaction.transactionNo,
      confirmed: true,
      cancelledBy: "ผู้ทดสอบ",
      requestedAt: "2026-09-21T09:00:00.000Z",
      sheetDeleter,
    });

    assert.equal(result.status, "cancelled");
    assert.equal(result.baseStatus, "in_progress");
    assert.deepEqual(deleted.map((item) => item.sourceKey), [
      `workflow_transaction:${transaction.transactionNo}`,
      `expense_request:${request.requestNo}`,
    ]);
    const child = await getSubmittedExpenseRequest(rootDir, request.requestNo);
    assert.equal(child.payload.status, "cancelled");
    assert.equal(child.payload.statusHistory.at(-1).toStatus, "cancelled");

    const detail = await getWorkflowTransactionDetail(rootDir, transaction.transactionNo);
    assert.equal(detail.status, "cancelled");
    assert.equal(detail.baseStatus, "in_progress");
    assert.equal(detail.cancellation.pendingEffects.length, 0);

    const repeat = await cancelWorkflowTransaction({
      rootDir,
      transactionNo: transaction.transactionNo,
      confirmed: true,
      cancelledBy: "ผู้ทดสอบ",
      requestedAt: "2026-09-22T09:00:00.000Z",
      sheetDeleter,
    });
    assert.deepEqual(repeat.cancellation, result.cancellation);
    assert.equal(deleted.length, 2, "a completed cancellation must not delete Sheet keys again");
    assert.equal((await listWorkflowTransactions(rootDir))[0].status, "cancelled");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("cancelWorkflowTransaction waits for an in-flight child Drive lease before publishing cleanup", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-lease-"));
  try {
    const template = await makeCancellationTemplate(rootDir, "expense_request");
    const transaction = await startWorkflowTransaction({
      rootDir,
      templateId: template.templateId,
      accountingMonth: "2026-09",
      title: "รอ Drive ก่อนยกเลิก",
      now: () => "2026-09-21T08:00:00.000Z",
    });
    const request = await saveExpenseSubmission({
      rootDir,
      payload: validExpensePayload({
        transactionNo: transaction.transactionNo,
        workflowTemplateId: template.templateId,
        workflowStepId: "step-001",
      }),
    });
    let releaseDrive;
    let driveEntered;
    const driveStarted = new Promise((resolve) => { driveEntered = resolve; });
    const driveRelease = new Promise((resolve) => { releaseDrive = resolve; });
    const syncPromise = syncExpenseRequestToDrive({
      rootDir,
      requestNo: request.requestNo,
      driveUploader: async () => {
        driveEntered();
        await driveRelease;
        return {
          driveFolderId: "drive-folder-lease",
          driveFolderUrl: "https://drive.google.com/drive/folders/drive-folder-lease",
          drivePath: "documents/drive-folder-lease",
          uploadedFileCount: 1,
        };
      },
      now: () => "2026-09-21T09:00:00.000Z",
    });
    await driveStarted;

    let cancellationFinished = false;
    const cancellationPromise = cancelWorkflowTransaction({
      rootDir,
      transactionNo: transaction.transactionNo,
      confirmed: true,
      cancelledBy: "ผู้ทดสอบ",
      requestedAt: "2026-09-21T09:01:00.000Z",
      sheetDeleter: async () => ({ status: "deleted", deletedCount: 1, checkedLocations: [] }),
    });
    cancellationPromise.then(() => { cancellationFinished = true; }, () => { cancellationFinished = true; });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(cancellationFinished, false);
    assert.equal(existsSync(join(rootDir, transaction.folderPath, "data", "workflow-cancellation.json")), false);

    await assert.rejects(
      () => syncExpenseRequestToDrive({
        rootDir,
        requestNo: request.requestNo,
        driveUploader: async () => ({ driveFolderId: "late", driveFolderUrl: "https://drive.google.com/drive/folders/late", drivePath: "late", uploadedFileCount: 1 }),
      }),
      (error) => error.code === "WORKFLOW_CANCELLATION_IN_PROGRESS" && error.statusCode === 409,
    );

    releaseDrive();
    const [syncResult, cancellationResult] = await Promise.allSettled([syncPromise, cancellationPromise]);
    assert.equal(syncResult.status, "fulfilled");
    assert.equal(syncResult.value.syncStatus, "synced");
    const driveMetadata = JSON.parse(await readFile(join(rootDir, request.folderPath, "data", "drive-sync.json"), "utf8"));
    assert.equal(driveMetadata.driveFolderId, "drive-folder-lease");
    assert.equal(cancellationResult.status, "fulfilled");
    assert.equal(cancellationResult.value.status, "cancelled");
  } finally { await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }
});

test("cancelWorkflowTransaction closes Sheets admission while the parent row recorder is delayed", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-sheets-lease-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir);
    const deleted = [];
    const sheetDeleter = async (input) => { deleted.push(input.sourceKey); return { status: "deleted", deletedCount: 1, checkedLocations: [] }; };
    let releaseRecorder;
    let recorderEntered;
    const recorderStarted = new Promise((resolve) => { recorderEntered = resolve; });
    const recorderRelease = new Promise((resolve) => { releaseRecorder = resolve; });
    const syncPromise = syncWorkflowTransactionToSheets({
      rootDir,
      transactionNo: fixture.transactionNo,
      conflictChecker: async () => ({ conflicts: [], checkedLocations: [] }),
      expenseRecorder: async () => {
        recorderEntered();
        await recorderRelease;
        return {
          syncStatus: "synced",
          spreadsheetId: "sheet-lease",
          spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-lease",
          sheetName: "2026-09",
          rowNumber: 7,
        };
      },
      now: () => "2026-09-21T09:00:00.000Z",
    });
    await recorderStarted;

    let cancellationFinished = false;
    const cancellationPromise = cancelWorkflowTransaction({
      rootDir,
      transactionNo: fixture.transactionNo,
      confirmed: true,
      cancelledBy: "ผู้ทดสอบ",
      requestedAt: "2026-09-21T09:01:00.000Z",
      sheetDeleter,
    });
    cancellationPromise.then(() => { cancellationFinished = true; }, () => { cancellationFinished = true; });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(cancellationFinished, false);
    assert.equal(existsSync(join(rootDir, fixture.transactionFolder, "data", "workflow-cancellation.json")), false);

    releaseRecorder();
    const [syncResult, cancellationResult] = await Promise.allSettled([syncPromise, cancellationPromise]);
    assert.equal(syncResult.status, "fulfilled");
    assert.equal(syncResult.value.syncStatus, "synced");
    const sheetMetadata = JSON.parse(await readFile(join(rootDir, fixture.transactionFolder, "data", "sheet-sync.json"), "utf8"));
    assert.equal(sheetMetadata.spreadsheetId, "sheet-lease");
    assert.equal(cancellationResult.status, "fulfilled");
    let finalCancellation = cancellationResult.value;
    if (finalCancellation.status === "cancellation_pending") {
      finalCancellation = await cancelWorkflowTransaction({
        rootDir,
        transactionNo: fixture.transactionNo,
        confirmed: true,
        cancelledBy: "ผู้ทดสอบ",
        requestedAt: "2026-09-21T09:01:00.000Z",
        sheetDeleter,
      });
    }
    assert.equal(finalCancellation.status, "cancelled");
    assert.deepEqual(deleted.sort(), ["expense_request:REQ-2026-09-0042", "workflow_transaction:TXN-2026-09-0042"].sort());
  } finally { await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }
});

test("cancelWorkflowTransaction reverses a completed stock receipt while retaining native completed status and parent JSON", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-stock-"));
  try {
    const product = createProduct(rootDir, { productCode: "CANCEL-STOCK", name: "สินค้า cancel", category: "เสื้อ" });
    const sku = createStockSku(rootDir, { productId: product.id, sku: "CANCEL-STOCK-M", defaultUnitCost: "100" });
    const template = await makeCancellationTemplate(rootDir, "substitute_receipt", "stock_purchase");
    const transaction = await startWorkflowTransaction({
      rootDir,
      templateId: template.templateId,
      accountingMonth: "2026-09",
      title: "ยกเลิก stock workflow",
      now: () => "2026-09-21T08:00:00.000Z",
    });
    const receipt = await saveSubstituteReceiptSubmission({
      rootDir,
      payload: validSubstituteReceiptPayload({
        receiptType: "stock_purchase",
        transactionNo: transaction.transactionNo,
        workflowTemplateId: template.templateId,
        workflowStepId: "step-001",
        lines: [{ stockSkuId: String(sku.id), sku: sku.sku, description: "สินค้า cancel", quantity: "2", unitCost: "100" }],
      }),
      uploads: validSlipUpload(),
    });
    await approveSubstituteReceipt({ rootDir, receiptNo: receipt.receiptNo, approvedBy: "บัญชี" });
    await receiveSubstituteReceiptStock({ rootDir, receiptNo: receipt.receiptNo, receivedDate: "2026-09-21", receivedBy: "คลัง" });
    await completeSubstituteReceipt({ rootDir, receiptNo: receipt.receiptNo, completedBy: "บัญชี" });
    const completedTransaction = await completeWorkflowTransaction({ rootDir, transactionNo: transaction.transactionNo, completedBy: "ผู้อนุมัติ", now: () => "2026-09-21T08:00:00.000Z", packetGenerator: async () => {} });

    const transactionPath = join(rootDir, transaction.folderPath, "data", "workflow-transaction.json");
    const before = await readFile(transactionPath, "utf8");
    const result = await cancelWorkflowTransaction({
      rootDir,
      transactionNo: transaction.transactionNo,
      confirmed: true,
      cancelledBy: "ผู้ทดสอบ",
      requestedAt: "2026-09-22T09:00:00.000Z",
      sheetDeleter: async ({ sourceKey }) => ({ sourceKey, status: "not_found", deletedCount: 0, checkedLocations: [] }),
    });

    assert.equal(result.status, "cancelled");
    assert.equal(result.baseStatus, "completed");
    assert.equal(result.completedAt, completedTransaction.completedAt);
    assert.equal(await readFile(transactionPath, "utf8"), before, "parent JSON remains byte-equivalent");
    const reloaded = await getSubmittedSubstituteReceipt(rootDir, receipt.receiptNo);
    assert.equal(reloaded.payload.status, "completed");
    assert.equal(reloaded.payload.completedAt, receipt.payload?.completedAt || reloaded.payload.completedAt);
    assert.equal(reloaded.payload.statusHistory.filter((entry) => entry.parentCancellation).length, 1);
    assert.equal(listStockMovementsByReference(rootDir, "substitute_receipt", receipt.receiptNo).length, 1);
    assert.equal(getStockCard(rootDir, sku.id).balance.quantityOnHand, 0);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});


async function seedReceivedStockWorkflow(rootDir) {
  const product = createProduct(rootDir, { productCode: "RETRY-STOCK", name: "สินค้า retry", category: "เสื้อ" });
  const sku = createStockSku(rootDir, { productId: product.id, sku: "RETRY-STOCK-M", defaultUnitCost: "100" });
  const template = await makeCancellationTemplate(rootDir, "substitute_receipt", "stock_purchase");
  const transaction = await startWorkflowTransaction({ rootDir, templateId: template.templateId, accountingMonth: "2026-09", title: "ยกเลิกซ้ำ", now: () => "2026-09-21T08:00:00.000Z" });
  const { receiptNo } = await saveSubstituteReceiptSubmission({
    rootDir,
    payload: validSubstituteReceiptPayload({
      receiptType: "stock_purchase", transactionNo: transaction.transactionNo, workflowTemplateId: template.templateId, workflowStepId: "step-001",
      lines: [{ stockSkuId: String(sku.id), sku: sku.sku, description: "สินค้า retry", quantity: "2", unitCost: "100" }],
    }),
    uploads: validSlipUpload(),
  });
  await approveSubstituteReceipt({ rootDir, receiptNo, approvedBy: "บัญชี" });
  await receiveSubstituteReceiptStock({ rootDir, receiptNo, receivedDate: "2026-09-21", receivedBy: "คลัง" });
  const receipt = await getSubmittedSubstituteReceipt(rootDir, receiptNo);
  const folder = join(rootDir, transaction.folderPath, "data");
  return {
    transactionNo: transaction.transactionNo,
    receiptPath: join(rootDir, receipt.folderPath, "data", "substitute-receipt.json"),
    sidecarPath: join(folder, "workflow-cancellation.json"),
    transactionPath: join(folder, "workflow-transaction.json"),
    onHand: () => getStockCard(rootDir, sku.id).balance.quantityOnHand,
    reversals: () => getStockCard(rootDir, sku.id).movements.filter((movement) => movement.movementType === "adjustment_out"),
    receipt: async () => (await getSubmittedSubstituteReceipt(rootDir, receiptNo)).payload,
    cancel: (options = {}) => cancelWorkflowTransaction({
      rootDir, transactionNo: transaction.transactionNo, confirmed: true, cancelledBy: "ผู้ทดสอบ",
      sheetDeleter: async () => ({ status: "not_found" }), ...options,
    }),
  };
}

const sheetOutage = async () => { throw new Error("temporary Sheets outage"); };

for (const lost of ["document", "document and plan"]) test(`a repeated cancellation finishes once after a restart lost the ${lost}`, async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-retry-"));
  try {
    const flow = await seedReceivedStockWorkflow(rootDir);
    const original = await readFile(flow.receiptPath, "utf8");
    const first = await flow.cancel({ requestedAt: "2026-09-22T09:00:00.000Z", sheetDeleter: sheetOutage });
    assert.equal(first.status, "cancellation_pending");
    assert.equal(flow.onHand(), 0);

    // What another server gets from the cloud: the old document, the pending row, and maybe no plan.
    await writeFile(flow.receiptPath, original);
    const row = JSON.parse(await readFile(flow.transactionPath, "utf8"));
    await writeFile(flow.transactionPath, JSON.stringify({ ...row, status: first.status, baseStatus: first.baseStatus, cancellation: first.cancellation }));
    if (lost !== "document") {
      await rm(flow.sidecarPath);
      await assert.rejects(completeWorkflowTransaction({ rootDir, transactionNo: flow.transactionNo }), { code: "WORKFLOW_CANCELLATION_IN_PROGRESS" });
    }

    const next = { requestedAt: "2026-09-25T09:00:00.000Z", cancelledBy: "คนอื่น" };
    for (let i = 0; i < 2; i += 1) {
      const done = await flow.cancel(next);
      assert.equal(done.status, "cancelled");
      assert.equal(done.cancellation.requestedAt, "2026-09-22T09:00:00.000Z");
      assert.equal(done.cancellation.requestedBy, "ผู้ทดสอบ");
      assert.equal(flow.onHand(), 0);
      assert.equal(flow.reversals().length, 1);
      const receipt = await flow.receipt();
      assert.equal(receipt.status, "voided");
      assert.equal(receipt.statusHistory.filter((entry) => entry.parentCancellation).length, 1);
    }
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

for (const [requestedAt, expected] of [
  ["2026-09-21T17:00:00.000Z", "2026-09-22"], // 00:00 in Bangkok
  ["2026-09-21T23:59:59.999Z", "2026-09-22"], // 06:59
  ["2026-09-22T00:00:00.000Z", "2026-09-22"], // 07:00
  ["2026-09-22T16:59:59.999Z", "2026-09-22"], // 23:59
  ["2026-09-30T18:30:00.000Z", "2026-10-01"],
  ["2026-12-31T20:00:00.000Z", "2027-01-01"],
]) test(`a cancellation at ${requestedAt} returns the stock on the Bangkok date ${expected}`, async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-date-"));
  try {
    const flow = await seedReceivedStockWorkflow(rootDir);
    const done = await flow.cancel({ requestedAt });
    assert.equal(done.status, "cancelled");
    assert.equal(done.cancellation.requestedAt, requestedAt);
    const [reversal] = flow.reversals();
    assert.equal(reversal.movementDate, expected);
    assert.equal(reversal.movementNo, `MOV-${expected.replaceAll("-", "")}-00001`);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

// Both plans below are for 1 January in Bangkok. The release before this rule
// dated them 31 December (UTC) and did not publish the date with the workflow.
for (const plannedBy of ["this release", "the previous release"]) {
  for (const planLost of [false, true]) test(`a cancellation planned by ${plannedBy} keeps its stock date when repeated later${planLost ? " without the plan" : ""}`, async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-same-date-"));
    try {
      const flow = await seedReceivedStockWorkflow(rootDir);
      const original = await readFile(flow.receiptPath, "utf8");
      const requestedAt = "2026-12-31T18:00:00.000Z";
      const isOld = plannedBy === "the previous release";
      const expected = isOld ? "2026-12-31" : "2027-01-01";
      const first = await flow.cancel({ requestedAt: isOld ? "2026-12-31T09:00:00.000Z" : requestedAt, sheetDeleter: sheetOutage });
      assert.equal(first.status, "cancellation_pending");
      const cancellation = { ...first.cancellation, requestedAt };
      if (isOld) {
        delete cancellation.cancellationDate;
        const plan = JSON.parse(await readFile(flow.sidecarPath, "utf8"));
        await writeFile(flow.sidecarPath, JSON.stringify({ ...plan, requestedAt }));
      }
      await writeFile(flow.receiptPath, original);
      const row = JSON.parse(await readFile(flow.transactionPath, "utf8"));
      await writeFile(flow.transactionPath, JSON.stringify({ ...row, status: first.status, baseStatus: first.baseStatus, cancellation }));
      if (planLost) await rm(flow.sidecarPath);

      for (const later of ["2027-01-02T09:00:00.000Z", "2027-02-01T01:00:00.000Z"]) {
        assert.equal((await flow.cancel({ requestedAt: later })).status, "cancelled");
        assert.equal(flow.onHand(), 0);
        assert.deepEqual(flow.reversals().map((movement) => movement.movementDate), [expected]);
      }
    } finally { await rm(rootDir, { recursive: true, force: true }); }
  });
}

test("a workflow being cancelled refuses a new draft before it takes a number", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-draft-"));
  try {
    const flow = await seedReceivedStockWorkflow(rootDir);
    const payload = await flow.receipt();
    await flow.cancel({ requestedAt: "2026-09-22T09:00:00.000Z", sheetDeleter: sheetOutage });
    await assert.rejects(saveSubstituteReceiptDraft({
      rootDir,
      payload: validSubstituteReceiptPayload({ receiptType: "stock_purchase", transactionNo: payload.transactionNo, workflowTemplateId: payload.workflowTemplateId, workflowStepId: payload.workflowStepId }),
      numberAllocator: () => assert.fail("no number may be taken"),
    }), { code: "WORKFLOW_CANCELLATION_IN_PROGRESS" });
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("a repeated cancellation still refuses a document that moved on after the plan", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-moved-"));
  try {
    const flow = await seedReceivedStockWorkflow(rootDir);
    const original = JSON.parse(await readFile(flow.receiptPath, "utf8"));
    await flow.cancel({ sheetDeleter: sheetOutage });
    await writeFile(flow.receiptPath, JSON.stringify({ ...original, status: "completed" }));
    await assert.rejects(flow.cancel(), { code: "CANCELLATION_SOURCE_INVALID", statusCode: 409 });
    assert.equal((await flow.receipt()).status, "completed");
    assert.equal(flow.reversals().length, 1);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("a cancellation changes nothing before its plan is stored and waits for each document to be stored", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-store-"));
  try {
    const flow = await seedReceivedStockWorkflow(rootDir);
    const down = async () => { throw Object.assign(new Error("cloud down"), { code: "DATA_CLOUD_WRITE_FAILED" }); };
    await assert.rejects(flow.cancel({ publishState: down }), { code: "DATA_CLOUD_WRITE_FAILED" });
    assert.equal(flow.onHand(), 2);
    assert.equal((await flow.receipt()).status, "received");
    assert.equal(existsSync(flow.sidecarPath), false);

    const published = [];
    const publishState = async (state) => { published.push([state.status, flow.onHand()]); };
    const pending = await flow.cancel({ publishState, persistChild: down });
    assert.deepEqual(published, [["cancellation_pending", 2]]);
    assert.equal(pending.httpStatus, 202);
    assert.equal(pending.cancellation.pendingEffects[0].code, "DATA_CLOUD_WRITE_FAILED");

    const stored = [];
    const done = await flow.cancel({ publishState, persistChild: async ({ payload }) => { stored.push(payload); } });
    assert.equal(done.status, "cancelled");
    assert.deepEqual(stored.map((payload) => payload.status), ["voided"]);
    assert.deepEqual(stored[0], JSON.parse(await readFile(flow.receiptPath, "utf8")));
    assert.equal(flow.reversals().length, 1);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("cancelWorkflowTransaction fails closed when an expected in-progress child is missing", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-missing-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir);
    const transactionPath = join(rootDir, fixture.transactionFolder, "data", "workflow-transaction.json");
    const transaction = JSON.parse(await readFile(transactionPath, "utf8"));
    transaction.steps = transaction.steps.map((step) => ({ ...step, workflowStatus: "in_progress" }));
    await writeFile(transactionPath, JSON.stringify(transaction));
    await rm(join(rootDir, fixture.requestFolder, "data", "submission.json"));
    await assert.rejects(
      () => cancelWorkflowTransaction({ rootDir, transactionNo: fixture.transactionNo, confirmed: true }),
      (error) => error.code === "CANCELLATION_SOURCE_INVALID" && error.statusCode === 409,
    );
    assert.equal(existsSync(join(rootDir, fixture.transactionFolder, "data", "workflow-cancellation.json")), false);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("cancelWorkflowTransaction rejects frozen child relation drift and keeps pending sidecar", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-drift-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir);
    const pendingDelete = async () => { throw new Error("temporary Sheets outage"); };
    const first = await cancelWorkflowTransaction({ rootDir, transactionNo: fixture.transactionNo, confirmed: true, sheetDeleter: pendingDelete });
    assert.equal(first.status, "cancellation_pending");
    const childPath = join(rootDir, fixture.requestFolder, "data", "submission.json");
    const child = JSON.parse(await readFile(childPath, "utf8"));
    child.transactionNo = "TXN-2026-09-0099";
    await writeFile(childPath, JSON.stringify(child));
    await assert.rejects(
      () => cancelWorkflowTransaction({ rootDir, transactionNo: fixture.transactionNo, confirmed: true, sheetDeleter: pendingDelete }),
      (error) => error.code === "CANCELLATION_SOURCE_INVALID" && error.statusCode === 409,
    );
    const sidecar = JSON.parse(await readFile(join(rootDir, fixture.transactionFolder, "data", "workflow-cancellation.json"), "utf8"));
    assert.equal(sidecar.status, "cancellation_pending");
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("cancelWorkflowTransaction rejects tampered Sheet effect keys and mismatched prior child cancellation", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-tamper-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir);
    const pendingDelete = async () => { throw new Error("temporary Sheets outage"); };
    await cancelWorkflowTransaction({ rootDir, transactionNo: fixture.transactionNo, confirmed: true, sheetDeleter: pendingDelete });
    const sidecarPath = join(rootDir, fixture.transactionFolder, "data", "workflow-cancellation.json");
    const sidecar = JSON.parse(await readFile(sidecarPath, "utf8"));
    sidecar.sheetEffects[0].sourceKey = "expense_request:REQ-2026-09-0099";
    await writeFile(sidecarPath, JSON.stringify(sidecar));
    await assert.rejects(
      () => cancelWorkflowTransaction({ rootDir, transactionNo: fixture.transactionNo, confirmed: true, sheetDeleter: pendingDelete }),
      (error) => error.code === "CANCELLATION_SOURCE_INVALID" && error.statusCode === 409,
    );
  } finally { await rm(rootDir, { recursive: true, force: true }); }

  const auditRoot = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-audit-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(auditRoot);
    const childPath = join(auditRoot, fixture.requestFolder, "data", "submission.json");
    const child = JSON.parse(await readFile(childPath, "utf8"));
    child.status = "cancelled";
    child.statusHistory = [];
    await writeFile(childPath, JSON.stringify(child));
    await assert.rejects(
      () => cancelWorkflowTransaction({ rootDir: auditRoot, transactionNo: fixture.transactionNo, confirmed: true }),
      (error) => error.code === "CANCELLATION_SOURCE_INVALID" && error.statusCode === 409,
    );
  } finally { await rm(auditRoot, { recursive: true, force: true }); }
});

test("cancelWorkflowTransaction blocks forward parent and child actions after durable pending sidecar", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-barrier-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir);
    await cancelWorkflowTransaction({ rootDir, transactionNo: fixture.transactionNo, confirmed: true, sheetDeleter: async () => { throw new Error("temporary Sheets outage"); } });
    await assert.rejects(
      () => completeWorkflowTransaction({ rootDir, transactionNo: fixture.transactionNo }),
      (error) => error.code === "WORKFLOW_CANCELLATION_IN_PROGRESS" && error.statusCode === 409,
    );
    await assert.rejects(
      () => approveExpenseRequest({ rootDir, requestNo: "REQ-2026-09-0042" }),
      (error) => error.code === "WORKFLOW_CANCELLATION_IN_PROGRESS" && error.statusCode === 409,
    );
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test("cancelWorkflowTransaction rejects received stock child without persisted movement evidence", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-stock-evidence-"));
  try {
    const fixture = await seedWorkflowSheetsFixture(rootDir, { includeSr: true });
    const receiptPath = join(rootDir, fixture.receiptFolder, "data", "substitute-receipt.json");
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    receipt.receiptType = "stock_purchase";
    receipt.status = "received";
    receipt.stockReceipt = { movementIds: [] };
    await writeFile(receiptPath, JSON.stringify(receipt));
    await assert.rejects(
      () => cancelWorkflowTransaction({ rootDir, transactionNo: fixture.transactionNo, confirmed: true }),
      (error) => error.code === "CANCELLATION_SOURCE_INVALID" && error.statusCode === 409,
    );
    assert.equal(existsSync(join(rootDir, fixture.transactionFolder, "data", "workflow-cancellation.json")), false);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});
