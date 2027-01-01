import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import test from "node:test";
import { promisify } from "node:util";

import serverLogic from "../forms/local-server.logic.js";
import inventoryLogic from "../forms/inventory.logic.js";
import workflowLogic from "../forms/workflow.logic.js";
import workflowDocumentLogic from "../forms/workflow-document.logic.js";
import companySettingsLogic from "../forms/company-settings.logic.js";

const { createProduct, createStockSku } = inventoryLogic;

const execFileAsync = promisify(execFile);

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

const WORKFLOW_PACKET_PDF_FILE_NAME = "99_ชุดรวมเอกสาร_workflow-transaction.pdf";

test("workflow templates seed defaults and can be updated with sync toggles", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const templates = await serverLogic.listWorkflowTemplates(rootDir);
    assert.equal(templates.length, 6);
    const saved = await serverLogic.saveWorkflowTemplate({
      rootDir,
      template: {
        ...templates[0],
        syncGoogleDrive: true,
        documentSteps: [
          { documentKind: "purchase_order" },
          { documentKind: "payment_voucher" },
        ],
      },
    });
    assert.equal(saved.syncGoogleDrive, true);
    assert.deepEqual(saved.documentSteps.map((step) => step.documentKind), ["purchase_order", "payment_voucher"]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("starting a workflow transaction creates a TXN record from a template", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const result = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ซื้อสต๊อกล็อตกันยายน",
    });
    assert.equal(result.transactionNo, "TXN-2026-09-0001");
    assert.equal(result.steps[0].workflowStatus, "not_started");
    assert.equal(result.steps[1].workflowStatus, "blocked");

    const loaded = await serverLogic.getWorkflowTransaction(rootDir, result.transactionNo);
    assert.equal(loaded.transactionNo, result.transactionNo);
    assert.equal(loaded.templateSnapshot.templateId, "stock_no_tax_invoice_company_bank");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("starting a workflow transaction accepts a durable number allocated outside the local runtime", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const result = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "เลขจากฐานข้อมูลกลาง",
      ownerUserId: "00000000-0000-0000-0000-000000000007",
      allocation: { sequence: "9", transactionNo: "TXN-2026-09-0009" },
    });
    assert.equal(result.transactionNo, "TXN-2026-09-0009");
    assert.equal(result.ownerUserId, "00000000-0000-0000-0000-000000000007");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

// getNextWorkflowTransactionInfo used to scan documents/YYYY/MM/workflow-
// transactions/TXN-... folder names on disk, a second source of truth
// independent from allocateWorkflowTransactionNumber's document_number_
// allocations ledger -- see the equivalent comment above the expense-request
// "/next" tests in tests/local-server.logic.test.mjs. It now peeks the same
// ledger startWorkflowTransaction allocates from, so the preview always
// agrees with the number the very next real transaction will receive.
test("getNextWorkflowTransactionInfo previews the exact number the next real allocation will receive", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    assert.deepEqual(await serverLogic.getNextWorkflowTransactionInfo(rootDir, "2026-09"), {
      sequence: "1",
      transactionNo: "TXN-2026-09-0001",
    });

    const first = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ธุรกรรมแรก",
    });
    assert.equal(first.transactionNo, "TXN-2026-09-0001");

    assert.deepEqual(await serverLogic.getNextWorkflowTransactionInfo(rootDir, "2026-09"), {
      sequence: "2",
      transactionNo: "TXN-2026-09-0002",
    });
    // Peeking repeatedly must never move the number.
    assert.deepEqual(await serverLogic.getNextWorkflowTransactionInfo(rootDir, "2026-09"), {
      sequence: "2",
      transactionNo: "TXN-2026-09-0002",
    });

    const second = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ธุรกรรมที่สอง",
    });
    assert.equal(second.transactionNo, "TXN-2026-09-0002", "the real allocation must land on exactly the number just previewed");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("startWorkflowTransaction allocates sequential numbers one after another within the same month", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const first = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ธุรกรรมที่หนึ่ง",
    });
    const second = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ธุรกรรมที่สอง",
    });
    const third = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ธุรกรรมที่สาม",
    });

    assert.deepEqual(
      [first.transactionNo, second.transactionNo, third.transactionNo],
      ["TXN-2026-09-0001", "TXN-2026-09-0002", "TXN-2026-09-0003"],
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("startWorkflowTransaction allocates distinct numbers when two calls race for the same month (concurrent, no folder yet)", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const [first, second] = await Promise.all([
      serverLogic.startWorkflowTransaction({
        rootDir,
        templateId: "stock_no_tax_invoice_company_bank",
        accountingMonth: "2026-09",
        title: "ธุรกรรมพร้อมกัน",
      }),
      serverLogic.startWorkflowTransaction({
        rootDir,
        templateId: "stock_no_tax_invoice_company_bank",
        accountingMonth: "2026-09",
        title: "ธุรกรรมพร้อมกัน",
      }),
    ]);

    // The core defect: without a reservation, both concurrent calls resolve
    // the same "next" sequence number and both persist under it.
    assert.notEqual(first.transactionNo, second.transactionNo);

    const [reloadedFirst, reloadedSecond] = await Promise.all([
      serverLogic.getWorkflowTransaction(rootDir, first.transactionNo),
      serverLogic.getWorkflowTransaction(rootDir, second.transactionNo),
    ]);
    assert.ok(reloadedFirst, "first transaction must be independently retrievable by its own number");
    assert.ok(reloadedSecond, "second transaction must be independently retrievable by its own number");
    assert.equal(reloadedFirst.transactionNo, first.transactionNo);
    assert.equal(reloadedSecond.transactionNo, second.transactionNo);

    const monthDir = join(rootDir, "documents", "2026", "09", "workflow-transactions");
    const folders = await readdir(monthDir);
    assert.equal(folders.length, 2, "two distinct transaction folders must exist on disk");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("startWorkflowTransaction allocates distinct numbers when two calls race for the same month with DIFFERENT titles, and children are never cross-attributed", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const [first, second] = await Promise.all([
      serverLogic.startWorkflowTransaction({
        rootDir,
        templateId: "stock_no_tax_invoice_company_bank",
        accountingMonth: "2026-09",
        title: "ซื้อสต๊อกล็อตเอ",
      }),
      serverLogic.startWorkflowTransaction({
        rootDir,
        templateId: "stock_no_tax_invoice_company_bank",
        accountingMonth: "2026-09",
        title: "ซื้อสต๊อกล็อตบี",
      }),
    ]);

    // The defect: reserving the full (title-suffixed) folder path lets two
    // different-titled starts both land on the same "next" transaction
    // number, because each reserves a different folder path and neither
    // sees the other's mkdir. The reservation must be keyed on the
    // transaction number alone, independent of title.
    assert.notEqual(first.transactionNo, second.transactionNo);

    const [reloadedFirst, reloadedSecond] = await Promise.all([
      serverLogic.getWorkflowTransaction(rootDir, first.transactionNo),
      serverLogic.getWorkflowTransaction(rootDir, second.transactionNo),
    ]);
    assert.ok(reloadedFirst, "first transaction must be independently retrievable by its own number");
    assert.ok(reloadedSecond, "second transaction must be independently retrievable by its own number");
    assert.equal(reloadedFirst.title, "ซื้อสต๊อกล็อตเอ");
    assert.equal(reloadedSecond.title, "ซื้อสต๊อกล็อตบี");

    // A child document created under the first transaction must never be
    // attributed to the second, even though both share a month and template.
    const purchaseOrderStepId = first.steps[0].stepId;
    const { documentNo } = await serverLogic.getNextWorkflowDocumentInfo(rootDir, "purchase_order", "2026-09");
    const payload = workflowDocumentLogic.buildWorkflowDocumentPayload({
      documentKind: "purchase_order",
      documentNo,
      accountingMonth: "2026-09",
      documentDate: "2026-09-06",
      title: "สั่งซื้อสต๊อกเอ",
      businessPurpose: "ซื้อสินค้าเข้าคลัง",
      transactionNo: first.transactionNo,
      workflowTemplateId: first.workflowTemplateId,
      workflowStepId: purchaseOrderStepId,
      lines: [{ description: "สินค้า A", quantity: "1", unitCost: "100" }],
    });
    await serverLogic.saveWorkflowDocument({ rootDir, payload });

    const firstChildren = await serverLogic.findWorkflowChildDocuments(rootDir, first.transactionNo);
    const secondChildren = await serverLogic.findWorkflowChildDocuments(rootDir, second.transactionNo);
    assert.equal(firstChildren.length, 1, "the child document belongs to the first transaction");
    assert.equal(firstChildren[0].documentNo, documentNo);
    assert.equal(secondChildren.length, 0, "the second transaction must not inherit the first transaction's child document");

    const monthDir = join(rootDir, "documents", "2026", "09", "workflow-transactions");
    const folders = await readdir(monthDir);
    // Only the two real, title-suffixed transaction folders should remain —
    // no leftover bare reservation directories.
    assert.equal(folders.length, 2, "two distinct transaction folders must exist on disk, with no leftover reservation markers");
    for (const folder of folders) {
      assert.match(folder, /^TXN-2026-09-\d{4}_.+/, "each folder must keep the required TXN-YYYY-MM-NNNN_<title> shape");
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("persistWorkflowTransaction rejects an empty or missing folderPath instead of writing into rootDir", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    await assert.rejects(
      () => serverLogic.persistWorkflowTransaction(rootDir, { transactionNo: "TXN-2026-09-0001", folderPath: "" }, []),
      /ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง/,
    );
    await assert.rejects(
      () => serverLogic.persistWorkflowTransaction(rootDir, { transactionNo: "TXN-2026-09-0001" }, []),
      /ที่อยู่โฟลเดอร์ธุรกรรมไม่ถูกต้อง/,
    );

    // Neither rejected attempt may have created anything directly under rootDir.
    const rootEntries = await readdir(rootDir).catch(() => []);
    assert.deepEqual(rootEntries, []);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("getWorkflowTransactionFile raises Thai error messages", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "director_expense_transfer",
      accountingMonth: "2026-09",
      title: "เบิกค่าส่ง",
    });

    await assert.rejects(
      () => serverLogic.getWorkflowTransactionFile({ rootDir, transactionNo: "", section: "pdf", fileName: "a.pdf" }),
      /ไม่มีเลขที่ธุรกรรม/,
    );
    await assert.rejects(
      () => serverLogic.getWorkflowTransactionFile({ rootDir, transactionNo: txn.transactionNo, section: "data", fileName: "a.pdf" }),
      /ส่วนไฟล์ไม่ถูกต้อง/,
    );
    await assert.rejects(
      () => serverLogic.getWorkflowTransactionFile({ rootDir, transactionNo: txn.transactionNo, section: "pdf", fileName: "../a.pdf" }),
      /ชื่อไฟล์ไม่ถูกต้อง/,
    );
    await assert.rejects(
      () => serverLogic.getWorkflowTransactionFile({ rootDir, transactionNo: "TXN-2026-09-9999", section: "pdf", fileName: "a.pdf" }),
      /ไม่พบธุรกรรม/,
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("the packet opens while the page refreshes the job", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const { transactionNo } = await serverLogic.startWorkflowTransaction({ rootDir, templateId: "director_expense_transfer", accountingMonth: "2026-09", title: "เบิกค่าส่ง" });
    let refreshing = true;
    const refreshes = (async () => {
      for (let n = 0; n < 200; n++) await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo, regeneratePacket: false });
    })().finally(() => { refreshing = false; });
    const problems = [];
    while (refreshing) await serverLogic.getWorkflowTransactionFile({ rootDir, transactionNo, section: "pdf", fileName: "a.pdf" }).catch((error) => problems.push(error.message));
    await refreshes;
    assert.deepEqual(problems, []);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("getWorkflowTransactionFile rejects path traversal and resolves legitimate pdf files", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "director_expense_transfer",
      accountingMonth: "2026-09",
      title: "เบิกค่าส่ง",
    });
    const loaded = await serverLogic.getWorkflowTransaction(rootDir, txn.transactionNo);
    const pdfDir = join(rootDir, loaded.folderPath, "pdf");
    await mkdir(pdfDir, { recursive: true });
    await writeFile(join(pdfDir, "99_ชุดรวมเอกสาร_workflow-transaction.pdf"), "stub-pdf");

    const legit = await serverLogic.getWorkflowTransactionFile({
      rootDir,
      transactionNo: txn.transactionNo,
      section: "pdf",
      fileName: "99_ชุดรวมเอกสาร_workflow-transaction.pdf",
    });
    assert.ok(legit.absolutePath.startsWith(pdfDir));

    await assert.rejects(() => serverLogic.getWorkflowTransactionFile({
      rootDir,
      transactionNo: txn.transactionNo,
      section: "pdf",
      fileName: "../data/workflow-transaction.json",
    }));

    await assert.rejects(() => serverLogic.getWorkflowTransactionFile({
      rootDir,
      transactionNo: txn.transactionNo,
      section: "data",
      fileName: "workflow-transaction.json",
    }));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("listWorkflowDocumentTypes exposes all seven registered document kinds", () => {
  const types = serverLogic.listWorkflowDocumentTypes();
  assert.equal(types.length, Object.keys(workflowLogic.DOCUMENT_TYPE_DEFINITIONS).length);
  for (const type of types) {
    assert.ok(type.documentKind, "each document type must carry documentKind");
    assert.ok(type.label, "each document type must carry a Thai label");
  }
});

test("listWorkflowTransactions lists every started transaction across months", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const first = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "director_expense_cash",
      accountingMonth: "2026-09",
      title: "รายจ่ายเจ้าของเงินสด",
    });
    const second = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "outsource_expense_cash",
      accountingMonth: "2026-10",
      title: "รายจ่ายภายนอกเงินสด",
    });

    const all = await serverLogic.listWorkflowTransactions(rootDir);
    assert.deepEqual(
      all.map((transaction) => transaction.transactionNo).sort(),
      [first.transactionNo, second.transactionNo].sort(),
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("every default workflow template can start a transaction with the right first/blocked steps", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const templates = workflowLogic.getDefaultWorkflowTemplates();
    assert.equal(templates.length, 6);

    for (const template of templates) {
      const result = await serverLogic.startWorkflowTransaction({
        rootDir,
        templateId: template.templateId,
        accountingMonth: "2026-09",
        title: `ทดสอบ-${template.templateId}`,
      });
      assert.equal(result.steps.length, template.documentSteps.length, `${template.templateId} should carry all its steps`);
      assert.equal(result.steps[0].workflowStatus, "not_started", `${template.templateId} first step should be not_started`);
      for (let i = 1; i < result.steps.length; i += 1) {
        assert.equal(result.steps[i].workflowStatus, "blocked", `${template.templateId} step ${i} should start blocked`);
      }
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("refreshWorkflowTransaction really scans lightweight documents and unblocks the next step in order", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ซื้อสต๊อกล็อตกันยายน",
    });
    // Steps: purchase_order, substitute_receipt, payment_voucher, goods_receipt
    const purchaseOrderStepId = txn.steps[0].stepId;
    const { documentNo } = await serverLogic.getNextWorkflowDocumentInfo(rootDir, "purchase_order", "2026-09");
    const payload = workflowDocumentLogic.buildWorkflowDocumentPayload({
      documentKind: "purchase_order",
      documentNo,
      accountingMonth: "2026-09",
      documentDate: "2026-09-06",
      title: "สั่งซื้อสต๊อก",
      businessPurpose: "ซื้อสินค้าเข้าคลัง",
      transactionNo: txn.transactionNo,
      workflowTemplateId: txn.workflowTemplateId,
      workflowStepId: purchaseOrderStepId,
      lines: [{ description: "สินค้า A", quantity: "1", unitCost: "100" }],
    });
    await serverLogic.saveWorkflowDocument({ rootDir, payload });
    await serverLogic.submitWorkflowDocument({ rootDir, documentKind: "purchase_order", documentNo });
    await serverLogic.approveWorkflowDocument({ rootDir, documentKind: "purchase_order", documentNo });
    await serverLogic.completeWorkflowDocument({
      rootDir,
      documentKind: "purchase_order",
      documentNo,
      completedBy: "คุณต้า",
    });

    const refreshed = await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo });
    assert.equal(refreshed.steps[0].workflowStatus, "completed", "completed purchase order should mark step 0 completed");
    assert.equal(refreshed.steps[1].workflowStatus, "not_started", "step 1 should be unblocked once step 0 is done");
    assert.equal(refreshed.steps[2].workflowStatus, "blocked", "step 2 should stay blocked (strict order)");
    assert.equal(refreshed.steps[3].workflowStatus, "blocked", "step 3 should stay blocked (strict order)");

    const reloaded = await serverLogic.getWorkflowTransaction(rootDir, txn.transactionNo);
    assert.equal(reloaded.steps[0].workflowStatus, "completed", "refresh must persist derived progress to disk");

    // Refreshing again (retry / double click) must be a stable no-op, not a re-derivation error.
    const refreshedAgain = await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo });
    assert.equal(refreshedAgain.steps[0].workflowStatus, "completed");
    assert.equal(refreshedAgain.steps[1].workflowStatus, "not_started");

    // The packet repeats the child's own PDF, so one drawn by an older renderer is redrawn first.
    const child = await serverLogic.getWorkflowDocument(rootDir, "purchase_order", documentNo);
    const jsonPath = join(rootDir, child.folderPath, "data", "workflow-document.json");
    const finished = JSON.parse(await readFile(jsonPath, "utf8"));
    await writeFile(jsonPath, JSON.stringify({ ...finished, pdfVersion: 5 }));
    let packedVersion;
    await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo, packetGenerator: async () => {
      packedVersion = JSON.parse(await readFile(jsonPath, "utf8")).pdfVersion;
    } });
    assert.equal(packedVersion, workflowDocumentLogic.WORKFLOW_DOCUMENT_PDF_VERSION);
    const { company, ...redrawn } = JSON.parse(await readFile(jsonPath, "utf8"));
    assert.deepEqual(redrawn, finished);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("refreshWorkflowTransaction writes workflow summary packet", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "director_expense_transfer",
      accountingMonth: "2026-09",
      title: "เบิกค่าส่ง",
    });
    const refreshed = await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo });
    assert.ok(refreshed.pdfFiles.some((file) => file.name === "99_ชุดรวมเอกสาร_workflow-transaction.pdf"));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

// The cover used to print the renderer's placeholder company because nothing
// handed it one. Both call sites must give it the company its documents carry.
test("the packet cover names the company its documents carry, or the company settings before any exist", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  const settings = { legalName: "หจก.ทดสอบ ตั้งค่า", taxId: "0000000000001", branch: "สำนักงานใหญ่", address: "1 ถนนทดสอบ" };
  const carried = { legalName: "หจก.ทดสอบ ในเอกสาร", taxId: "0000000000002", branch: "สำนักงานใหญ่", address: "2 ถนนทดสอบ" };
  const companySettingsResolver = async () => settings;
  const covers = [];
  const packetGenerator = async ({ transaction }) => { covers.push(transaction.company); };
  try {
    const empty = await serverLogic.startWorkflowTransaction({ rootDir, templateId: "director_expense_transfer", accountingMonth: "2026-09", title: "ยังไม่มีเอกสาร" });
    await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: empty.transactionNo, packetGenerator, companySettingsResolver });
    assert.deepEqual(covers.pop(), settings);

    const txn = await completeSingleStepTransaction(rootDir);
    const [document] = await serverLogic.findWorkflowChildDocuments(rootDir, txn.transactionNo);
    const jsonPath = join(rootDir, document.folderPath, "data", "workflow-document.json");
    await writeFile(jsonPath, JSON.stringify({ ...JSON.parse(await readFile(jsonPath, "utf8")), company: carried }));
    await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo, packetGenerator, companySettingsResolver });
    assert.deepEqual(covers.pop(), carried);

    await serverLogic.completeWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo, packetGenerator, companySettingsResolver });
    assert.deepEqual(covers.pop(), carried);
    assert.equal("company" in await serverLogic.getWorkflowTransaction(rootDir, txn.transactionNo), false, "the cover's company is never stored on the transaction");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

// Critical/Important 4 repro: a packet-generation failure (missing Python
// runtime, a ReportLab import error, a locked output file, ...) used to
// reject refreshWorkflowTransaction outright — and since both initTransactionPage
// and handleWorkflowTransactionStartDocument call it unconditionally, one bad
// packet attempt took down the entire transaction page and every
// "เปิดเอกสาร" button, even though the packet is only ever a convenience
// download link. Injects a failing packetGenerator (the same DI seam already
// used for expenseRecorder/driveUploader) instead of actually breaking the
// Python subprocess, so this stays fast and hermetic.
test("refreshWorkflowTransaction survives a failing packet generator: progress still persists and no exception escapes", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "director_expense_transfer",
      accountingMonth: "2026-09",
      title: "เบิกค่าส่ง",
    });

    const failingPacketGenerator = async () => {
      throw new Error("ไม่พบ ReportLab (จำลองความล้มเหลว)");
    };

    const refreshed = await serverLogic.refreshWorkflowTransaction({
      rootDir,
      transactionNo: txn.transactionNo,
      packetGenerator: failingPacketGenerator,
    });

    // Refresh itself must not throw, must still report real progress, and
    // must surface the failure honestly rather than swallowing it.
    assert.equal(refreshed.transactionNo, txn.transactionNo);
    assert.equal(refreshed.steps[0].workflowStatus, "not_started");
    assert.ok(refreshed.packetError, "a failed packet generation must be surfaced, not silently swallowed");
    assert.equal(
      refreshed.pdfFiles.some((file) => file.name === "99_ชุดรวมเอกสาร_workflow-transaction.pdf"),
      false,
      "no packet file must be listed when generation failed",
    );

    // A later, successful refresh (packetGenerator not overridden) must still
    // work normally — the earlier failure must not have wedged anything.
    const recovered = await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo });
    assert.equal("packetError" in recovered, false);
    assert.ok(recovered.pdfFiles.some((file) => file.name === "99_ชุดรวมเอกสาร_workflow-transaction.pdf"));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeWorkflowTransaction survives a failing packet generator and still completes", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await completeSingleStepTransaction(rootDir);

    const failingPacketGenerator = async () => {
      throw new Error("ไฟล์ผลลัพธ์ถูกล็อกอยู่ (จำลองความล้มเหลว)");
    };

    const completed = await serverLogic.completeWorkflowTransaction({
      rootDir,
      transactionNo: txn.transactionNo,
      completedBy: "บัญชี",
      packetGenerator: failingPacketGenerator,
    });

    assert.equal(completed.status, "completed");
    assert.ok(completed.packetError, "a failed packet generation must be surfaced, not silently swallowed");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

// Item 5: refreshWorkflowTransaction used to always spawn a Python subprocess
// to regenerate the packet PDF, even though the caller (page load,
// start-document) frequently never asked to download it. regeneratePacket:false
// must still derive and persist progress (the cheap, always-needed job) while
// never invoking packetGenerator at all (the expensive, only-sometimes-needed
// job) — proven here via a spy rather than by asserting on Python not having
// run, so this stays fast and hermetic.
test("refreshWorkflowTransaction with regeneratePacket:false derives and persists progress without ever invoking the packet generator", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ทดสอบข้าม packet",
    });
    const { documentNo } = await serverLogic.getNextWorkflowDocumentInfo(rootDir, "purchase_order", "2026-09");
    const payload = workflowDocumentLogic.buildWorkflowDocumentPayload({
      documentKind: "purchase_order",
      documentNo,
      accountingMonth: "2026-09",
      documentDate: "2026-09-06",
      title: "สั่งซื้อสต๊อก",
      businessPurpose: "ซื้อสินค้าเข้าคลัง",
      transactionNo: txn.transactionNo,
      workflowTemplateId: txn.workflowTemplateId,
      workflowStepId: txn.steps[0].stepId,
      lines: [{ description: "สินค้า A", quantity: "1", unitCost: "100" }],
    });
    await serverLogic.saveWorkflowDocument({ rootDir, payload });
    await serverLogic.submitWorkflowDocument({ rootDir, documentKind: "purchase_order", documentNo });
    await serverLogic.approveWorkflowDocument({ rootDir, documentKind: "purchase_order", documentNo });
    await serverLogic.completeWorkflowDocument({ rootDir, documentKind: "purchase_order", documentNo, completedBy: "คุณต้า" });

    let packetGeneratorCalls = 0;
    const spyPacketGenerator = async () => { packetGeneratorCalls += 1; };

    const refreshed = await serverLogic.refreshWorkflowTransaction({
      rootDir,
      transactionNo: txn.transactionNo,
      regeneratePacket: false,
      packetGenerator: spyPacketGenerator,
    });

    assert.equal(packetGeneratorCalls, 0, "regeneratePacket:false must never invoke the packet generator");
    // Progress must still be derived and persisted — the whole point is
    // separating that cheap job from the expensive one, not skipping it.
    assert.equal(refreshed.steps[0].workflowStatus, "completed");
    assert.equal(refreshed.steps[1].workflowStatus, "not_started");
    const reloaded = await serverLogic.getWorkflowTransaction(rootDir, txn.transactionNo);
    assert.equal(reloaded.steps[0].workflowStatus, "completed", "progress must be persisted even when the packet is skipped");
    assert.equal("packetError" in refreshed, false, "skipping the packet is not a failure, so no packetError must be reported");
    assert.equal(
      refreshed.pdfFiles.some((file) => file.name === WORKFLOW_PACKET_PDF_FILE_NAME),
      false,
      "no packet was ever generated for this transaction, so none must be listed",
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

// Item 6: findWorkflowChildDocuments used to resolve each matching expense
// request via getSubmittedExpenseRequest, which re-walks the *entire*
// documents/ tree internally just to look up a folderPath the outer scan
// already had — O(matching requests x tree size) on a path hit on every
// transaction page load. readExpenseRequestChildDocument replaces that with
// a direct re-read of the known folderPath. Two things must still hold:
// the resolved record's shape must be byte-identical (full payload fields,
// not just the listing summary), and a record that genuinely cannot be
// re-read (deleted/corrupted between the listing scan and this per-record
// re-read — a real race, since nothing serializes "list workflow child
// documents" against "delete/edit an expense request") must degrade to
// being dropped, not reject the whole call.
test("findWorkflowChildDocuments resolves the full expense-request payload per matching request, not just the listing summary", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "director_expense_transfer",
      accountingMonth: "2026-09",
      title: "ทดสอบอ่าน expense request แบบเต็ม",
    });
    const expenseStepId = txn.steps[0].stepId;

    const saved = await serverLogic.saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "เบิกทดสอบ",
        requestType: "reimbursement",
        requesterName: "คุณทดสอบ",
        businessPurpose: "ทดสอบการอ่านข้อมูลเต็ม",
        paymentTargetName: "คุณทดสอบ",
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: expenseStepId,
        expenseLines: [{
          date: "2026-09-05",
          category: "อื่นๆ",
          description: "รายการทดสอบ",
          vendor: "ผู้ขายทดสอบ",
          amountBeforeVat: "50",
          vatAmount: "0",
          withholdingTax: "0",
        }],
      },
    });

    const childDocuments = await serverLogic.findWorkflowChildDocuments(rootDir, txn.transactionNo);
    const expenseDocs = childDocuments.filter((doc) => doc.documentKind === "expense_request");
    assert.equal(expenseDocs.length, 1);
    assert.equal(expenseDocs[0].requestNo, saved.requestNo);
    // findSubmittedExpenseRequests' own listing summary has no
    // businessPurpose/paymentTargetName/expenseLines at all (see the comment
    // above findWorkflowChildDocuments) — these can only be present if the
    // full submission.json was actually re-read.
    assert.equal(expenseDocs[0].businessPurpose, "ทดสอบการอ่านข้อมูลเต็ม");
    assert.equal(expenseDocs[0].paymentTargetName, "คุณทดสอบ");
    assert.deepEqual(expenseDocs[0].expenseLines.map((line) => line.description), ["รายการทดสอบ"]);
    // pdfFiles/rawFiles must come from the listing scan's already-resolved
    // {name, path, absolutePath, url} entries, not be silently dropped or
    // re-derived from the raw payload (which never carries them at all).
    assert.equal(expenseDocs[0].pdfFiles.length, saved.pdfFiles.length);
    assert.equal(expenseDocs[0].rawFiles.length, saved.rawFiles.length);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("readExpenseRequestChildDocument degrades to null instead of throwing when the expense request cannot be re-read", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    // Simulates the race the doc comment above readExpenseRequestChildDocument
    // describes: the listing scan (findSubmittedExpenseRequests) already
    // resolved this record's folderPath, but by the time the per-record
    // re-read runs, the request is gone (deleted, or the folder never
    // existed at all) — the re-read must fail gracefully, not throw.
    const vanishedRecord = {
      requestNo: "REQ-2026-09-9999",
      folderPath: "documents/2026/09/เบิกจ่าย/REQ-2026-09-9999_หายไประหว่างทาง",
      requestTitle: "หายไประหว่างทาง",
      pdfFiles: [],
      rawFiles: [],
    };

    const result = await serverLogic.readExpenseRequestChildDocument(rootDir, vanishedRecord);
    assert.equal(result, null, "a child document that cannot be re-read must degrade to null, not throw");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("refreshWorkflowTransaction keeps an approved substitute receipt in progress until its explicit complete action", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "director_expense_transfer",
      accountingMonth: "2026-09",
      title: "เบิกค่าส่งเจ้าของ",
    });
    // Steps: expense_request, substitute_receipt, payment_voucher
    const expenseStepId = txn.steps[0].stepId;
    const receiptStepId = txn.steps[1].stepId;

    const savedExpense = await serverLogic.saveExpenseSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        requestTitle: "เบิกค่าส่งเจ้าของ",
        requestType: "reimbursement",
        requesterName: "เจ้าของ",
        businessPurpose: "เบิกค่าส่ง",
        paymentTargetName: "เจ้าของ",
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: expenseStepId,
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
    });
    await serverLogic.approveExpenseRequest({
      rootDir,
      requestNo: savedExpense.requestNo,
      approvedBy: "เจ้าของ",
      expenseRecorder: async () => ({ syncStatus: "not_required" }),
    });
    await serverLogic.completeExpenseRequest({
      rootDir,
      requestNo: savedExpense.requestNo,
      completedBy: "บัญชี",
    });

    const afterExpense = await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo });
    assert.equal(afterExpense.steps[0].workflowStatus, "completed", "completed expense_request must inject documentKind so it maps to completed");
    assert.equal(afterExpense.steps[1].workflowStatus, "not_started", "substitute_receipt step should now be unblocked");

    const savedReceipt = await serverLogic.saveSubstituteReceiptSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        receiptDate: "2026-09-05",
        receiptTitle: "ใบรับรองแทนใบเสร็จค่าส่ง",
        receiptType: "general_expense",
        payeeName: "ขนส่งตัวอย่าง",
        businessPurpose: "ค่าส่ง",
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: receiptStepId,
        lines: [
          { description: "ค่าส่งสินค้า", quantity: "1", unitCost: "107" },
        ],
      },
      uploads: [{ evidenceKey: "paymentSlip", originalName: "slip.jpg", type: "image/jpeg", buffer: Buffer.from("slip") }],
    });
    await serverLogic.approveSubstituteReceipt({
      rootDir,
      receiptNo: savedReceipt.receiptNo,
      approvedBy: "เจ้าของ",
      expenseRecorder: async () => ({ syncStatus: "not_required" }),
    });

    const afterReceipt = await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo });
    assert.equal(
      afterReceipt.steps[1].workflowStatus,
      "in_progress",
      "an approved general_expense substitute_receipt must remain in progress until explicitly completed",
    );
    assert.equal(afterReceipt.steps[2].workflowStatus, "blocked", "payment_voucher step must remain blocked after receipt approval");

    await serverLogic.completeSubstituteReceipt({
      rootDir,
      receiptNo: savedReceipt.receiptNo,
      completedBy: "บัญชี",
    });
    const afterComplete = await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo });
    assert.equal(afterComplete.steps[1].workflowStatus, "completed", "explicit completion must complete the substitute_receipt step");
    assert.equal(afterComplete.steps[2].workflowStatus, "not_started", "explicit completion must unblock the payment_voucher step");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("refreshWorkflowTransaction keeps a received stock substitute receipt in progress until its explicit complete action", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const product = createProduct(rootDir, { productCode: "O7", name: "สินค้า O7", category: "เสื้อ" });
    const stockSku = createStockSku(rootDir, {
      productId: product.id,
      sku: "O7-STOCK-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "100",
    });
    await serverLogic.saveWorkflowTemplate({
      rootDir,
      template: {
        templateId: "o7_stock_receipt_test",
        name: "ทดสอบปิดใบรับรองสต๊อก",
        documentSteps: [
          { documentKind: "substitute_receipt", receiptType: "stock_purchase" },
          { documentKind: "payment_voucher" },
        ],
      },
    });
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "o7_stock_receipt_test",
      accountingMonth: "2026-09",
      title: "รับสินค้า O7",
    });
    const savedReceipt = await serverLogic.saveSubstituteReceiptSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        receiptDate: "2026-09-05",
        receiptTitle: "ใบรับรองแทนใบเสร็จสต๊อก",
        receiptType: "stock_purchase",
        payeeName: "ผู้ขายทดสอบ",
        businessPurpose: "ซื้อสินค้าทดสอบ",
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: txn.steps[0].stepId,
        lines: [{ stockSkuId: String(stockSku.id), sku: stockSku.sku, description: "สินค้า O7", quantity: "2", unitCost: "100" }],
      },
      uploads: [{ evidenceKey: "paymentSlip", originalName: "slip.jpg", type: "image/jpeg", buffer: Buffer.from("slip") }],
    });
    await serverLogic.approveSubstituteReceipt({
      rootDir,
      receiptNo: savedReceipt.receiptNo,
      approvedBy: "บัญชี",
      expenseRecorder: async () => ({ syncStatus: "not_required" }),
    });
    await serverLogic.receiveSubstituteReceiptStock({
      rootDir,
      receiptNo: savedReceipt.receiptNo,
      receivedDate: "2026-09-05",
      receivedBy: "คลัง",
    });

    const afterReceive = await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo });
    assert.equal(afterReceive.steps[0].workflowStatus, "in_progress", "receiving stock must not complete the substitute_receipt step");
    assert.equal(afterReceive.steps[1].workflowStatus, "blocked", "payment_voucher must remain blocked after stock receiving");

    await serverLogic.completeSubstituteReceipt({
      rootDir,
      receiptNo: savedReceipt.receiptNo,
      completedBy: "บัญชี",
    });
    const afterComplete = await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo });
    assert.equal(afterComplete.steps[0].workflowStatus, "completed");
    assert.equal(afterComplete.steps[1].workflowStatus, "not_started", "explicit completion must unblock the payment_voucher step");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("getWorkflowTransactionPrefill builds context from completed sibling documents and reports availableGroups", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ทดสอบ prefill",
    });
    // saveWorkflowDocument (Task 4/5) expects an already-built payload — it
    // does not call buildWorkflowDocumentPayload itself, matching every other
    // saveWorkflowDocument call in this suite (see the purchase_order save
    // above in "refreshWorkflowTransaction really scans lightweight
    // documents..."). documentNo/folderPath must be computed here, not passed
    // as raw sequence/date fields.
    const poPayload = workflowDocumentLogic.buildWorkflowDocumentPayload({
      documentKind: "purchase_order",
      sequence: "1",
      accountingMonth: "2026-09",
      documentDate: "2026-09-06",
      title: "สั่งซื้อวัสดุ",
      requesterName: "คุณต้า",
      payeeName: "ร้านค้า A",
      businessPurpose: "ซื้อวัสดุสำนักงาน",
      lines: [{ description: "กระดาษ A4", quantity: "10", unitCost: "100.00" }],
      transactionNo: txn.transactionNo,
      workflowTemplateId: txn.templateSnapshot.templateId,
      workflowStepId: txn.steps[0].stepId,
    });
    const po = await serverLogic.saveWorkflowDocument({ rootDir, payload: poPayload });
    await serverLogic.submitWorkflowDocument({ rootDir, documentKind: "purchase_order", documentNo: po.documentNo });
    await serverLogic.approveWorkflowDocument({ rootDir, documentKind: "purchase_order", documentNo: po.documentNo });
    await serverLogic.completeWorkflowDocument({ rootDir, documentKind: "purchase_order", documentNo: po.documentNo, completedBy: "บัญชี" });

    const prefill = await serverLogic.getWorkflowTransactionPrefill({
      rootDir,
      transactionNo: txn.transactionNo,
      documentKind: "substitute_receipt",
      stepId: txn.steps[1].stepId,
    });

    assert.equal(prefill.context.payee.name, "ร้านค้า A");
    assert.equal(prefill.sources.payee, po.documentNo);
    assert.deepEqual(prefill.availableGroups.slice().sort(), ["lines", "payee", "purpose"]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("getWorkflowTransactionPrefill rejects a documentKind that does not match the step's template document kind", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ทดสอบ prefill ผิดประเภท",
    });
    await assert.rejects(() => serverLogic.getWorkflowTransactionPrefill({
      rootDir,
      transactionNo: txn.transactionNo,
      documentKind: "payment_voucher",
      stepId: txn.steps[0].stepId,
    }));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("getWorkflowTransactionPrefill sources payee, purpose, and lines from a completed expense_request", async () => {
  // findSubmittedExpenseRequests (the listing-page scan) only returns a
  // curated summary with no businessPurpose/paymentTargetName/paymentBankName/
  // paymentAccountNo/requesterRole/expenseLines at all — findWorkflowChildDocuments
  // must re-read the full submission via getSubmittedExpenseRequest so an
  // expense_request source document is not silently reduced to almost nothing.
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "director_expense_transfer",
      accountingMonth: "2026-09",
      title: "ทดสอบ prefill จากใบเบิกค่าใช้จ่าย",
    });
    const savedExpense = await serverLogic.saveExpenseSubmission({
      rootDir,
      payload: {
        requestType: "reimbursement",
        accountingMonth: "2026-09",
        requesterName: "คุณต้า",
        requesterRole: "ผู้จัดการ",
        businessPurpose: "ค่าส่งสินค้า",
        paymentTargetName: "ขนส่งตัวอย่าง",
        paymentBankName: "SCB",
        paymentAccountNo: "1112223334",
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: txn.steps[0].stepId,
        expenseLines: [
          { description: "ค่าขนส่ง", vendor: "ขนส่งตัวอย่าง", amountBeforeVat: "100.00", vatAmount: "0.00", withholdingTax: "0.00" },
        ],
      },
    });
    await serverLogic.approveExpenseRequest({
      rootDir,
      requestNo: savedExpense.requestNo,
      approvedBy: "เจ้าของ",
      expenseRecorder: async () => ({ syncStatus: "not_required" }),
    });
    await serverLogic.completeExpenseRequest({ rootDir, requestNo: savedExpense.requestNo, completedBy: "บัญชี" });

    const prefill = await serverLogic.getWorkflowTransactionPrefill({
      rootDir,
      transactionNo: txn.transactionNo,
      documentKind: txn.steps[1].documentKind,
      stepId: txn.steps[1].stepId,
    });

    assert.equal(prefill.context.payee.name, "ขนส่งตัวอย่าง");
    assert.equal(prefill.context.payee.bankName, "SCB");
    assert.equal(prefill.context.payee.accountNo, "1112223334");
    assert.equal(prefill.context.purpose.businessPurpose, "ค่าส่งสินค้า");
    assert.deepEqual(prefill.context.lines, [
      { description: "ค่าขนส่ง", quantity: "1", unitCost: "100.00", lineTotal: "100.00", stockSkuId: "", vatMode: "manual", vatRate: null, amountBeforeVat: "100.00", vatAmount: "0.00", withholdingTax: "0.00" },
    ]);
    assert.equal(prefill.context.parties.requesterName, "คุณต้า");
    assert.equal(prefill.context.parties.requesterRole, "ผู้จัดการ");
    assert.equal(prefill.sources.payee, savedExpense.requestNo);
    assert.deepEqual(prefill.availableGroups.slice().sort(), ["lines", "payee", "purpose"]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Workflow transaction completion and Drive sync (Task 11).
//
// There is no workflow-level Sheets sync anywhere in this file (decision D6):
// child documents (expense request, substitute receipt) already write their
// own Sheets rows carrying the real amounts, and one transaction bundles
// several documents covering the *same* money, so a workflow-level row would
// double- or triple-count it in the monthly sheet.
// ---------------------------------------------------------------------------

test("completeWorkflowTransaction refuses completion while a step is incomplete", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "director_expense_transfer",
      accountingMonth: "2026-09",
      title: "เบิกค่าส่ง",
    });
    await assert.rejects(
      () => serverLogic.completeWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo, completedBy: "บัญชี" }),
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

async function completeSingleStepTransaction(rootDir, templateOverrides) {
  const template = await serverLogic.saveWorkflowTemplate({
    rootDir,
    template: {
      templateId: `single_step_${Date.now()}`,
      name: "ทดสอบ single step",
      syncGoogleDrive: false,
      documentSteps: [{ documentKind: "payment_voucher" }],
      ...templateOverrides,
    },
  });
  const txn = await serverLogic.startWorkflowTransaction({
    rootDir,
    templateId: template.templateId,
    accountingMonth: "2026-09",
    title: "ทดสอบ complete",
  });
  const { documentNo } = await serverLogic.getNextWorkflowDocumentInfo(rootDir, "payment_voucher", "2026-09");
  const payload = workflowDocumentLogic.buildWorkflowDocumentPayload({
    documentKind: "payment_voucher",
    documentNo,
    accountingMonth: "2026-09",
    documentDate: "2026-09-06",
    title: "จ่ายเงิน",
    requesterName: "คุณต้า",
    payeeName: "ร้านค้า",
    businessPurpose: "ทดสอบ",
    lines: [{ description: "ค่าใช้จ่าย", quantity: "1", unitCost: "100" }],
    transactionNo: txn.transactionNo,
    workflowTemplateId: template.templateId,
    workflowStepId: txn.steps[0].stepId,
  });
  await serverLogic.saveWorkflowDocument({ rootDir, payload });
  await serverLogic.submitWorkflowDocument({ rootDir, documentKind: "payment_voucher", documentNo });
  await serverLogic.approveWorkflowDocument({ rootDir, documentKind: "payment_voucher", documentNo });
  await serverLogic.completeWorkflowDocument({
    rootDir,
    documentKind: "payment_voucher",
    documentNo,
    completedBy: "บัญชี",
  });
  await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo });
  return txn;
}

test("completeWorkflowTransaction succeeds and auto-syncs Drive when the template toggle is on", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await completeSingleStepTransaction(rootDir, { syncGoogleDrive: true });
    let driveCalls = 0;
    const completed = await serverLogic.completeWorkflowTransaction({
      rootDir,
      transactionNo: txn.transactionNo,
      completedBy: "บัญชี",
      driveUploader: async () => { driveCalls += 1; return { driveFolderId: "f1", driveFolderUrl: "https://drive/f1", drivePath: "p", uploadedFileCount: 1 }; },
    });

    assert.equal(completed.status, "completed");
    assert.equal(completed.completedBy, "บัญชี");
    assert.equal(driveCalls, 1);
    assert.equal(completed.driveSync.syncStatus, "synced");
    assert.equal(completed.sheetSync, undefined);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeWorkflowTransaction does not auto-sync Drive when the toggle is off, and manual sync works afterward", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await completeSingleStepTransaction(rootDir, { syncGoogleDrive: false });
    let driveCalls = 0;
    const stubDrive = async () => { driveCalls += 1; return { driveFolderId: "f1", driveFolderUrl: "https://drive/f1", drivePath: "p", uploadedFileCount: 1 }; };

    const completed = await serverLogic.completeWorkflowTransaction({
      rootDir,
      transactionNo: txn.transactionNo,
      completedBy: "บัญชี",
      driveUploader: stubDrive,
    });
    assert.equal(completed.status, "completed");
    assert.equal(driveCalls, 0);
    assert.equal(completed.driveSync.syncStatus, "not_required");

    const manualDrive = await serverLogic.syncWorkflowTransactionToDrive({ rootDir, transactionNo: txn.transactionNo, driveUploader: stubDrive });
    assert.equal(driveCalls, 1);
    assert.equal(manualDrive.syncStatus, "synced");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("completeWorkflowTransaction repeated call is a true no-op: preserves the audit stamp, appends no history, never re-syncs", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await completeSingleStepTransaction(rootDir, { syncGoogleDrive: true });
    let driveCalls = 0;
    const stubDrive = async () => { driveCalls += 1; return { driveFolderId: "f1", driveFolderUrl: "https://drive/f1", drivePath: "p", uploadedFileCount: 1 }; };

    const first = await serverLogic.completeWorkflowTransaction({
      rootDir,
      transactionNo: txn.transactionNo,
      completedBy: "บัญชี",
      driveUploader: stubDrive,
    });
    assert.equal(driveCalls, 1);

    const second = await serverLogic.completeWorkflowTransaction({
      rootDir,
      transactionNo: txn.transactionNo,
      completedBy: "someone-else-entirely",
      driveUploader: stubDrive,
    });

    assert.equal(driveCalls, 1, "a repeat completion call must not re-trigger Drive sync");
    assert.equal(second.completedAt, first.completedAt, "the original completedAt must survive a repeat call");
    assert.equal(second.completedBy, "บัญชี", "the original completedBy must not be overwritten by a repeat call's argument");
    assert.equal(second.statusHistory.length, first.statusHistory.length, "no duplicate history entry may be appended");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("syncWorkflowTransactionToDrive refuses to sync a transaction that is not completed yet", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "director_expense_transfer",
      accountingMonth: "2026-09",
      title: "ยังไม่เสร็จ",
    });
    await assert.rejects(
      () => serverLogic.syncWorkflowTransactionToDrive({ rootDir, transactionNo: txn.transactionNo }),
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("syncWorkflowTransactionToDrive returns a sync_failed status without throwing when the uploader rejects", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const txn = await completeSingleStepTransaction(rootDir, { syncGoogleDrive: false });
    await serverLogic.completeWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo, completedBy: "บัญชี" });

    const failingUploader = async () => { throw new Error("Google Drive is not configured"); };
    const result = await serverLogic.syncWorkflowTransactionToDrive({
      rootDir,
      transactionNo: txn.transactionNo,
      driveUploader: failingUploader,
    });

    assert.equal(result.syncStatus, "sync_failed");
    assert.equal(result.error, "Google Drive is not configured");

    const reloaded = await serverLogic.getWorkflowTransaction(rootDir, txn.transactionNo);
    assert.equal(reloaded.driveSync.syncStatus, "sync_failed");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("local server exposes workflow transaction completion, Drive, and Sheets sync routes", async () => {
  const source = await readFile(new URL("../local-server.mjs", import.meta.url), "utf8");
  assert.match(source, /completeWorkflowTransaction/);
  assert.match(source, /syncWorkflowTransactionToDrive/);
  assert.match(source, /\/complete/);
  assert.match(source, /\/sync-drive/);
  assert.match(source, /syncWorkflowTransactionToSheets/);
  assert.match(source, /\/sync-sheets/);
  assert.match(source, /cancelWorkflowTransaction/);
  assert.match(source, /\/cancel/);
});

test("POST workflow cancellation requires literal confirmation over the real loopback route", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-cancel-http-"));
  const server = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(server);
    const baseUrl = `http://localhost:${port}`;
    const started = await requestJson(baseUrl, "/api/workflow-transactions", {
      method: "POST",
      body: JSON.stringify({ templateId: "director_expense_transfer", accountingMonth: "2026-09", title: "HTTP cancel confirmation" }),
    });
    assert.equal(started.status, 200);
    const refused = await requestJson(baseUrl, `/api/workflow-transactions/${started.body.transactionNo}/cancel`, { method: "POST", body: JSON.stringify({ cancelledBy: "hostile" }) });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, "CANCELLATION_CONFIRMATION_REQUIRED");
    const detail = await requestJson(baseUrl, `/api/workflow-transactions/${started.body.transactionNo}`);
    assert.equal(detail.status, 200);
    assert.notEqual(detail.body.status, "cancellation_pending");
    assert.notEqual(detail.body.status, "cancelled");
    const pending = await requestJson(baseUrl, `/api/workflow-transactions/${started.body.transactionNo}/cancel`, { method: "POST", body: JSON.stringify({ confirmed: true, cancelledBy: "http-test" }) });
    assert.equal(pending.status, 202);
    assert.equal(pending.body.code, "WORKFLOW_CANCELLATION_PENDING");
    const blocked = await requestJson(baseUrl, `/api/workflow-transactions/${started.body.transactionNo}/refresh`, { method: "POST", body: JSON.stringify({ regeneratePacket: false }) });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "WORKFLOW_CANCELLATION_IN_PROGRESS");
  } finally {
    await stopServer(server);
    await rm(rootDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// HTTP routing tests below. These spawn the real local-server.mjs process and
// exercise the workflow-template/workflow-transaction routes over HTTP, the
// same pattern tests/workflow-document-api.test.mjs uses for the sibling
// workflow-document routes. Bind port 0 (the OS picks a free port) and read
// the actually-assigned port back out of the server's own startup log line.
// ---------------------------------------------------------------------------

async function waitForServerPort(child) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("local server did not start"));
    }, 5000);

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      const match = text.match(/Expense request local web app: http:\/\/localhost:(\d+)\//);
      if (match) {
        clearTimeout(timeout);
        resolve(Number(match[1]));
      }
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`local server exited early with code ${code}`));
    });
  });
}

function spawnLocalServer(rootDir, { fetchMode = "", fetchLog = "" } = {}) {
  const preload = new URL("./helpers/workflow-sheets-fetch-preload.mjs", import.meta.url).pathname;
  return spawn(process.execPath, fetchMode ? ["--import", preload, "local-server.mjs"] : ["local-server.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      PORT: "0",
      SWEET_HOUSE_ROOT_DIR: rootDir,
      ...(fetchMode ? { WORKFLOW_SHEETS_FETCH_MODE: fetchMode, WORKFLOW_SHEETS_FETCH_LOG: fetchLog } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function stopServer(child) {
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
}

async function requestJson(baseUrl, route, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: {
      ...(options.body instanceof FormData ? {} : { "content-type": "application/json" }),
      ...(options.headers || {}),
    },
  });
  const body = await response.json();
  return { status: response.status, ok: response.ok, body };
}

async function requestJsonOk(baseUrl, route, options = {}) {
  const { ok, body, status } = await requestJson(baseUrl, route, options);
  assert.equal(ok, true, body.error || `HTTP ${status}`);
  return body;
}

function workflowDocumentFormData(overrides = {}) {
  const formData = new FormData();
  formData.append("payload", JSON.stringify({
    documentKind: "purchase_order",
    accountingMonth: "2026-09",
    documentDate: "2026-09-06",
    title: "สั่งซื้อสินค้าใน Workflow",
    requesterName: "คุณต้า",
    payeeName: "ร้านค้าตัวอย่าง",
    businessPurpose: "ซื้อสินค้าเข้าคลัง",
    lines: [{ description: "สินค้า A", quantity: "1", unitCost: "100" }],
    ...overrides,
  }));
  return formData;
}

async function startTransactionOverHttp(baseUrl, overrides = {}) {
  return requestJsonOk(baseUrl, "/api/workflow-transactions", {
    method: "POST",
    body: JSON.stringify({
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ซื้อสต๊อกทดสอบผ่าน HTTP",
      ...overrides,
    }),
  });
}

async function submitAndCompletePurchaseOrder(baseUrl, txn) {
  const submitted = await requestJsonOk(baseUrl, "/api/workflow-documents", {
    method: "POST",
    body: workflowDocumentFormData({
      transactionNo: txn.transactionNo,
      workflowTemplateId: txn.workflowTemplateId,
      workflowStepId: txn.steps[0].stepId,
    }),
  });
  await requestJsonOk(baseUrl, `/api/workflow-documents/purchase_order/${submitted.documentNo}/submit`, { method: "POST", body: JSON.stringify({}) });
  await requestJsonOk(baseUrl, `/api/workflow-documents/purchase_order/${submitted.documentNo}/approve`, { method: "POST", body: JSON.stringify({}) });
  await requestJsonOk(baseUrl, `/api/workflow-documents/purchase_order/${submitted.documentNo}/complete`, {
    method: "POST",
    body: JSON.stringify({ completedBy: "คุณต้า" }),
  });
  return submitted;
}

async function seedSheetsSyncTransaction(rootDir, { completedAt = "2026-09-10T00:00:00.000Z" } = {}) {
  const transactionNo = "TXN-2026-09-0001";
  const transactionFolder = "documents/2026/09/workflow-transactions/TXN-2026-09-0001";
  const requestFolder = "documents/2026/09/expense-requests/REQ-2026-09-0001";
  await mkdir(join(rootDir, transactionFolder, "data"), { recursive: true });
  await mkdir(join(rootDir, requestFolder, "data"), { recursive: true });
  await mkdir(join(rootDir, "config"), { recursive: true });
  await writeFile(join(rootDir, "config", "google-drive-config.json"), JSON.stringify({ clientId: "test", clientSecret: "test", driveBasePath: "หจก.สวีทเฮาส์ เดซี่/เอกสารบัญชี" }));
  await writeFile(join(rootDir, "config", "google-drive-token.json"), JSON.stringify({ access_token: "test-token", refresh_token: "test-refresh", expiresAt: Date.now() + 3_600_000 }));
  await writeFile(join(rootDir, transactionFolder, "data", "workflow-transaction.json"), JSON.stringify({ transactionNo, accountingMonth: "2026-09", folderPath: transactionFolder, completedAt, steps: [{ stepId: "expense", documentKind: "expense_request" }] }));
  await writeFile(join(rootDir, requestFolder, "data", "submission.json"), JSON.stringify({ requestNo: "REQ-2026-09-0001", accountingMonth: "2026-09", transactionNo, folderPath: requestFolder, requestTitle: "ค่าใช้จ่ายจริง", paymentTargetName: "ร้านค้า", workflowStepId: "expense", totals: { amountBeforeVat: "100.00", vatAmount: "7.00", grossAmount: "107.00", withholdingTax: "0.00", netPayment: "107.00" } }));
  const indexLogic = await import("../forms/document-index.logic.js");
  indexLogic.default.indexDocument(rootDir, { documentKind: "workflow_transaction", documentNo: transactionNo, accountingMonth: "2026-09", folderPath: transactionFolder });
  indexLogic.default.indexDocument(rootDir, { documentKind: "expense_request", documentNo: "REQ-2026-09-0001", accountingMonth: "2026-09", folderPath: requestFolder, transactionNo });
  return { transactionNo, transactionFolder };
}

test("POST workflow Sheets sync uses real loopback fetch, ignores hostile body, and resyncs one parent row", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-sheets-http-"));
  const logPath = join(rootDir, "fetch.log");
  const { transactionNo, transactionFolder } = await seedSheetsSyncTransaction(rootDir);
  const child = spawnLocalServer(rootDir, { fetchMode: "success", fetchLog: logPath });
  try {
    const port = await waitForServerPort(child); const baseUrl = `http://127.0.0.1:${port}`;
    const first = await requestJsonOk(baseUrl, `/api/workflow-transactions/${transactionNo}/sync-sheets`, { method: "POST", body: JSON.stringify({ accountingMonth: "1999-01", sourceKey: "evil", amount: "999999" }) });
    assert.equal(first.sourceKey, "workflow_transaction:TXN-2026-09-0001");
    assert.equal(first.sourceDocumentNo, "REQ-2026-09-0001");
    assert.equal(first.rowNumber, 2);
    const second = await requestJsonOk(baseUrl, `/api/workflow-transactions/${transactionNo}/sync-sheets`, { method: "POST", body: JSON.stringify({}) });
    assert.equal(second.sourceKey, first.sourceKey);
    assert.equal(second.rowNumber, 2);
    const refreshed = await requestJsonOk(baseUrl, `/api/workflow-transactions/${transactionNo}/refresh`, { method: "POST", body: JSON.stringify({ regeneratePacket: false }) });
    assert.equal(refreshed.sheetSync?.syncStatus, "synced", "the automatic page refresh must keep the persisted Sheets result in its response");
    assert.equal(refreshed.sheetSync?.spreadsheetUrl, first.spreadsheetUrl);
    const transactionPayload = JSON.parse(await readFile(join(rootDir, transactionFolder, "data", "workflow-transaction.json"), "utf8"));
    assert.equal(transactionPayload.sheetSync?.syncStatus, "synced", "the Sheets result must live in the durable transaction payload");
    const calls = (await readFile(logPath, "utf8")).trim().split("\n").map(JSON.parse);
    assert.ok(calls.some((call) => call.method === "POST" && call.url.includes(":append")));
    assert.equal(calls.filter((call) => call.method === "POST" && decodeURIComponent(call.url).includes(":append")).length, 1, "only the first sync appends the parent row");
    assert.ok(calls.some((call) => call.method === "PUT" && decodeURIComponent(call.url).includes("A2:N2")), "the resync updates row 2 instead of appending");
  } finally { await stopServer(child); await rm(rootDir, { recursive: true, force: true }); }
});

test("POST workflow Sheets sync returns 409 without a parent mutation when child rows conflict", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-sheets-conflict-"));
  const logPath = join(rootDir, "fetch.log"); const { transactionNo } = await seedSheetsSyncTransaction(rootDir);
  const child = spawnLocalServer(rootDir, { fetchMode: "conflict", fetchLog: logPath });
  try {
    const port = await waitForServerPort(child); const baseUrl = `http://127.0.0.1:${port}`;
    const result = await requestJson(baseUrl, `/api/workflow-transactions/${transactionNo}/sync-sheets`, { method: "POST", body: JSON.stringify({}) });
    assert.equal(result.status, 409); assert.equal(result.body.code, "workflow_child_sheet_rows_exist");
    const calls = (await readFile(logPath, "utf8")).trim().split("\n").map(JSON.parse);
    assert.ok(calls.every((call) => call.method === "GET"));
  } finally { await stopServer(child); await rm(rootDir, { recursive: true, force: true }); }
});

test("POST workflow Sheets sync rejects pre-completion with zero Google calls", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-sheets-precomplete-"));
  const logPath = join(rootDir, "fetch.log"); const { transactionNo } = await seedSheetsSyncTransaction(rootDir, { completedAt: "" });
  const child = spawnLocalServer(rootDir, { fetchMode: "success", fetchLog: logPath });
  try {
    const port = await waitForServerPort(child); const result = await requestJson(`http://127.0.0.1:${port}`, `/api/workflow-transactions/${transactionNo}/sync-sheets`, { method: "POST", body: JSON.stringify({}) });
    assert.equal(result.status, 400); assert.match(result.body.error, /ต้องปิดงาน Workflow/);
    assert.equal(existsSync(logPath), false, "the completion guard must run before Google fetch");
  } finally { await stopServer(child); await rm(rootDir, { recursive: true, force: true }); }
});

test("POST workflow Sheets sync maps filesystem containment failures without exposing its workspace path", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-sheets-path-http-"));
  const outside = await mkdtemp(join(tmpdir(), "sweet-house-workflow-sheets-path-outside-"));
  let child;
  try {
    const { transactionNo, transactionFolder } = await seedSheetsSyncTransaction(rootDir);
    const dataDir = join(rootDir, transactionFolder, "data");
    const transactionJson = await readFile(join(dataDir, "workflow-transaction.json"));
    await rm(dataDir, { recursive: true, force: true });
    await writeFile(join(outside, "workflow-transaction.json"), transactionJson);
    await symlink(outside, dataDir);
    child = spawnLocalServer(rootDir);
    const port = await waitForServerPort(child); const baseUrl = `http://127.0.0.1:${port}`;
    const result = await requestJson(baseUrl, `/api/workflow-transactions/${transactionNo}/sync-sheets`, { method: "POST", body: JSON.stringify({}) });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "workflow_sheet_sync_failed");
    assert.equal(JSON.stringify(result.body).includes(rootDir), false);
    assert.equal(JSON.stringify(result.body).includes(outside), false);
  } finally { if (child) await stopServer(child); await rm(rootDir, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test("GET /api/workflow-document-types exposes registered document kinds over HTTP", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;
    const result = await requestJsonOk(baseUrl, "/api/workflow-document-types");
    assert.equal(result.documentTypes.length, Object.keys(workflowLogic.DOCUMENT_TYPE_DEFINITIONS).length);
    for (const type of result.documentTypes) {
      assert.ok(type.documentKind);
      assert.ok(type.label);
    }
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("GET/POST /api/workflow-templates lists defaults and lets a client edit sync toggle and steps, but not server-owned fields", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const list = await requestJsonOk(baseUrl, "/api/workflow-templates");
    assert.equal(list.templates.length, 6);
    const target = list.templates.find((t) => t.templateId === "stock_no_tax_invoice_company_bank");
    assert.ok(target);
    const originalCreatedAt = target.createdAt;

    const saved = await requestJsonOk(baseUrl, "/api/workflow-templates", {
      method: "POST",
      body: JSON.stringify({
        templateId: target.templateId,
        name: "ชื่อใหม่ที่แก้ไขผ่าน HTTP",
        syncGoogleDrive: true,
        documentSteps: [
          { documentKind: "purchase_order" },
          { documentKind: "payment_voucher" },
        ],
        // Attempted forgery: none of these fields may be set by the client.
        active: false,
        createdAt: "2000-01-01T00:00:00.000Z",
        syncGoogleSheets: true,
      }),
    });

    assert.equal(saved.name, "ชื่อใหม่ที่แก้ไขผ่าน HTTP", "name is client-settable");
    assert.equal(saved.syncGoogleDrive, true, "syncGoogleDrive toggle is client-settable");
    assert.deepEqual(saved.documentSteps.map((step) => step.documentKind), ["purchase_order", "payment_voucher"], "documentSteps is client-settable");
    assert.equal(saved.active, true, "active must stay server-owned, not forced to false by the client");
    assert.notEqual(saved.createdAt, "2000-01-01T00:00:00.000Z", "createdAt must stay server-owned, not forgeable");
    assert.equal(saved.createdAt, originalCreatedAt, "createdAt must be inherited from the existing record");
    assert.equal("syncGoogleSheets" in saved, false, "the workflow layer never gets a syncGoogleSheets toggle");

    const reloaded = await requestJsonOk(baseUrl, "/api/workflow-templates");
    const reloadedTarget = reloaded.templates.find((t) => t.templateId === target.templateId);
    assert.equal(reloadedTarget.active, true);
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("POST /api/workflow-templates rejects a missing templateId with a Thai error", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;
    const result = await requestJson(baseUrl, "/api/workflow-templates", {
      method: "POST",
      body: JSON.stringify({ name: "ไม่มีรหัส" }),
    });
    assert.equal(result.ok, false);
    assert.match(result.body.error, /รหัส/);
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("GET /api/workflow-transactions/next is not swallowed by the /:transactionNo route", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    // If "/next" were swallowed by the generic /:transactionNo GET handler,
    // this would 404 with "transaction not found" instead of returning the
    // next sequence number.
    const result = await requestJsonOk(baseUrl, "/api/workflow-transactions/next?accountingMonth=2026-09");
    assert.deepEqual(result, { sequence: "1", transactionNo: "TXN-2026-09-0001" });
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("GET /api/workflow-transactions/next rejects a malformed accountingMonth with a Thai error", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;
    const result = await requestJson(baseUrl, "/api/workflow-transactions/next?accountingMonth=2026/09");
    assert.equal(result.ok, false);
    assert.match(result.body.error, /เดือนบัญชี/);
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("POST /api/workflow-transactions starts a transaction from only templateId/accountingMonth/title, and GET lists/fetches it", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await startTransactionOverHttp(baseUrl, {
      // Attempted forgery: the client only supplies templateId/accountingMonth/title;
      // none of these other fields may steer the server's own identifiers.
      transactionNo: "TXN-2026-09-9999",
      sequence: "9999",
      folderPath: "../../../../tmp/escaped-via-workflow-transaction",
      status: "completed",
    });

    assert.equal(txn.transactionNo, "TXN-2026-09-0001", "server must compute the real transaction number, ignoring the client's forged one");
    assert.equal(txn.status, "in_progress", "status must be server-derived, not the client's forged completed");
    assert.ok(txn.folderPath.startsWith("documents/2026/09/workflow-transactions/"), `folderPath must be server-derived, got ${txn.folderPath}`);
    assert.equal(txn.steps[0].workflowStatus, "not_started");
    assert.equal(txn.steps[1].workflowStatus, "blocked");

    const fetched = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}`);
    assert.equal(fetched.transactionNo, txn.transactionNo);

    const list = await requestJsonOk(baseUrl, "/api/workflow-transactions");
    assert.deepEqual(list.transactions.map((t) => t.transactionNo), [txn.transactionNo]);

    const missing = await requestJson(baseUrl, "/api/workflow-transactions/TXN-2026-09-9999");
    assert.equal(missing.status, 404);
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("POST /api/workflow-transactions rejects a malformed accountingMonth with a Thai error", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;
    const result = await requestJson(baseUrl, "/api/workflow-transactions", {
      method: "POST",
      body: JSON.stringify({ templateId: "stock_no_tax_invoice_company_bank", accountingMonth: "September", title: "x" }),
    });
    assert.equal(result.ok, false);
    assert.match(result.body.error, /เดือนบัญชี/);
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("POST refresh and start-document enforce strict template order, and self-refresh before checking", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await startTransactionOverHttp(baseUrl);
    // Steps: purchase_order (query-string route already), substitute_receipt
    // (bare route), payment_voucher (query-string route), goods_receipt.
    const [poStep, receiptStep, voucherStep] = txn.steps;

    // The current (first) step must be startable, and its URL must stay
    // well-formed even though /workflow-document?documentKind=... already
    // carries a query string.
    const poOpen = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/start-document/${poStep.stepId}`, {
      method: "POST",
    });
    assert.equal((poOpen.url.match(/\?/g) || []).length, 1, `url must not contain two "?": ${poOpen.url}`);
    const poParsed = new URL(poOpen.url, baseUrl);
    assert.equal(poParsed.pathname, "/workflow-document");
    assert.equal(poParsed.searchParams.get("documentKind"), "purchase_order");
    assert.equal(poParsed.searchParams.get("transactionNo"), txn.transactionNo);
    assert.equal(poParsed.searchParams.get("workflowTemplateId"), txn.workflowTemplateId);
    assert.equal(poParsed.searchParams.get("workflowStepId"), poStep.stepId);
    assert.equal(poParsed.searchParams.get("returnTo"), `/workflow-transaction?transactionNo=${txn.transactionNo}`);

    const draft = await requestJsonOk(baseUrl, "/api/workflow-documents", {
      method: "POST",
      body: workflowDocumentFormData({
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: poStep.stepId,
      }),
    });
    const resumed = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/start-document/${poStep.stepId}`, {
      method: "POST",
    });
    const resumedUrl = new URL(resumed.url, baseUrl);
    assert.equal(resumedUrl.searchParams.get("documentNo"), draft.documentNo, "ดำเนินการต่อต้องเปิดเอกสาร draft เดิม");

    await requestJsonOk(baseUrl, `/api/workflow-documents/purchase_order/${draft.documentNo}/submit`, { method: "POST", body: JSON.stringify({}) });
    await requestJsonOk(baseUrl, `/api/workflow-documents/purchase_order/${draft.documentNo}/approve`, { method: "POST", body: JSON.stringify({}) });
    await requestJsonOk(baseUrl, `/api/workflow-documents/purchase_order/${draft.documentNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "คุณต้า" }),
    });

    // A locked step (payment_voucher, step index 2) must be refused even
    // though it is a real step in the template.
    const lockedAttempt = await requestJson(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/start-document/${voucherStep.stepId}`, {
      method: "POST",
    });
    assert.equal(lockedAttempt.ok, false, "a locked step must be refused server-side");
    assert.match(lockedAttempt.body.error, /[ก-๙]/, "refusal must be a Thai error message");

    // A crafted, entirely unknown stepId must also be refused.
    const unknownAttempt = await requestJson(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/start-document/not-a-real-step`, {
      method: "POST",
    });
    assert.equal(unknownAttempt.ok, false);

    // The resumed purchase order was completed above without ever calling
    // /refresh. start-document must refresh first so the newly-completed step
    // unlocks substitute_receipt immediately.

    const receiptOpen = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/start-document/${receiptStep.stepId}`, {
      method: "POST",
    });
    assert.equal((receiptOpen.url.match(/\?/g) || []).length, 1, `url for a route with no built-in query string must still be well-formed: ${receiptOpen.url}`);
    const receiptParsed = new URL(receiptOpen.url, baseUrl);
    assert.equal(receiptParsed.pathname, "/substitute-receipt");
    assert.equal(receiptParsed.searchParams.get("transactionNo"), txn.transactionNo);
    assert.equal(receiptParsed.searchParams.get("workflowStepId"), receiptStep.stepId);
    assert.equal(receiptParsed.searchParams.get("returnTo"), `/workflow-transaction?transactionNo=${txn.transactionNo}`);
    assert.equal(
      receiptParsed.searchParams.get("receiptType"),
      "stock_purchase",
      "start-document must carry the template's declared receiptType so the form can lock the field",
    );

    // Explicit /refresh must also reflect the same, now-persisted, progress.
    const refreshed = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, {
      method: "POST",
    });
    assert.equal(refreshed.steps[0].workflowStatus, "completed");
    assert.equal(refreshed.steps[1].workflowStatus, "not_started");
    assert.equal(refreshed.steps[2].workflowStatus, "blocked");
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("workflow document PDFs include configured company tax ID for every lightweight document kind", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-company-pdf-"));
  const child = spawnLocalServer(rootDir);
  const company = {
    legalName: "หจก.สวีทเฮาส์ เดซี่",
    taxId: "0103569007277",
    branch: "สำนักงานใหญ่",
    address: "500 หมู่ 10 กรุงเทพฯ",
  };
  const kinds = [
    "purchase_order",
    "payment_voucher",
    "cash_spend_declaration",
    "payee_acknowledgement",
    "goods_receipt",
  ];

  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;
    await companySettingsLogic.saveCompanySettings({ rootDir, ...company });

    for (const documentKind of kinds) {
      const saved = await requestJsonOk(baseUrl, "/api/workflow-documents", {
        method: "POST",
        body: workflowDocumentFormData({
          documentKind,
          title: `ทดสอบ PDF ${documentKind}`,
          businessPurpose: "ทดสอบข้อมูลบริษัทใน PDF",
        }),
      });
      const record = await serverLogic.getWorkflowDocument(rootDir, documentKind, saved.documentNo);
      const pdfText = await extractPdfText(join(rootDir, record.folderPath, "pdf", `01_${documentKind}.pdf`));
      assert.match(pdfText, /0103569007277/, `${documentKind}: PDF ต้องแสดงเลขประจำตัวผู้เสียภาษีของบริษัท`);
      assert.match(pdfText, /หจก\.สวีทเฮาส์ เดซี่/, `${documentKind}: PDF ต้องแสดงชื่อนิติบุคคล`);
    }
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("opening a legacy workflow PDF refreshes missing company settings before serving it", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-legacy-company-pdf-"));
  const child = spawnLocalServer(rootDir);
  const company = {
    legalName: "หจก.สวีทเฮาส์ เดซี่",
    taxId: "0103569007277",
    branch: "สำนักงานใหญ่",
    address: "500 หมู่ 10 กรุงเทพฯ",
  };

  try {
    const legacyPayload = workflowDocumentLogic.buildWorkflowDocumentPayload({
      documentKind: "purchase_order",
      accountingMonth: "2026-09",
      documentDate: "2026-09-26",
      title: "เอกสารเก่าก่อนตั้งค่าบริษัท",
      requesterName: "คุณต้า",
      payeeName: "ร้านค้าตัวอย่าง",
      businessPurpose: "ทดสอบ regenerate PDF",
      lines: [{ description: "สินค้าเก่า", quantity: "1", unitCost: "100" }],
    });
    await serverLogic.saveWorkflowDocument({ rootDir, payload: legacyPayload });
    await companySettingsLogic.saveCompanySettings({ rootDir, ...company });

    const legacyRecord = await serverLogic.getWorkflowDocument(rootDir, "purchase_order", legacyPayload.documentNo);
    const legacyPdfPath = join(rootDir, legacyRecord.folderPath, "pdf", "01_purchase_order.pdf");
    const legacyPdfText = await extractPdfText(legacyPdfPath);
    assert.match(legacyPdfText, /กรุณาระบุเลขประจำตัวผู้เสียภาษี/);

    const port = await waitForServerPort(child);
    const response = await fetch(`http://localhost:${port}/workflow-documents/purchase_order/${legacyPayload.documentNo}/pdf/01_purchase_order.pdf`);
    assert.equal(response.ok, true);
    const downloadedPdfPath = join(rootDir, "downloaded-legacy-purchase-order.pdf");
    await writeFile(downloadedPdfPath, Buffer.from(await response.arrayBuffer()));
    const refreshedPdfText = await extractPdfText(downloadedPdfPath);
    assert.match(refreshedPdfText, /0103569007277/);
    assert.doesNotMatch(refreshedPdfText, /กรุณาระบุเลขประจำตัวผู้เสียภาษี/);

    const refreshedRecord = await serverLogic.getWorkflowDocument(rootDir, "purchase_order", legacyPayload.documentNo);
    assert.deepEqual(refreshedRecord.payload.company, company);
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("start-document carries the general_expense receiptType declared by an expense template's substitute_receipt step", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await startTransactionOverHttp(baseUrl, { templateId: "director_expense_transfer", title: "เบิกค่าใช้จ่ายทดสอบ receiptType" });
    const receiptStep = txn.steps[1];
    assert.equal(receiptStep.documentKind, "substitute_receipt");

    // Step 0 (expense_request) is the current step, so it must be started
    // and completed first before substitute_receipt (step 1) unlocks.
    const expenseFormData = new FormData();
    expenseFormData.append("payload", JSON.stringify({
      accountingMonth: "2026-09",
      requestTitle: "เบิกค่าใช้จ่ายทดสอบ",
      requestType: "reimbursement",
      requesterName: "เจ้าของ",
      businessPurpose: "ทดสอบ receiptType",
      paymentTargetName: "เจ้าของ",
      transactionNo: txn.transactionNo,
      workflowTemplateId: txn.workflowTemplateId,
      workflowStepId: txn.steps[0].stepId,
      expenseLines: [{
        date: "2026-09-05",
        category: "ค่าส่ง/ขนส่ง",
        description: "ค่าใช้จ่ายทดสอบ",
        vendor: "ผู้ขายทดสอบ",
        amountBeforeVat: "100",
        vatAmount: "7",
        withholdingTax: "0",
      }],
    }));
    expenseFormData.append("evidence_businessEvidence", new Blob(["evidence"], { type: "text/plain" }), "evidence.txt");
    const expenseSubmitted = await requestJsonOk(baseUrl, "/api/expense-requests", { method: "POST", body: expenseFormData });
    await requestJsonOk(baseUrl, `/api/expense-requests/${expenseSubmitted.requestNo}/approve`, {
      method: "POST",
      body: JSON.stringify({ approvedBy: "เจ้าของ" }),
    });
    await requestJsonOk(baseUrl, `/api/expense-requests/${expenseSubmitted.requestNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });

    const receiptOpen = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/start-document/${receiptStep.stepId}`, {
      method: "POST",
    });
    const receiptParsed = new URL(receiptOpen.url, baseUrl);
    assert.equal(
      receiptParsed.searchParams.get("receiptType"),
      "general_expense",
      "director_expense_transfer's substitute_receipt step declares general_expense",
    );
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("start-document does not carry a receiptType param for a substitute_receipt step whose template never declared one, and a later template edit never touches a running transaction's snapshot", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    // A custom template whose substitute_receipt step never declares a
    // receiptType -- exactly the shape a template persisted to disk before
    // this feature shipped will have.
    await requestJsonOk(baseUrl, "/api/workflow-templates", {
      method: "POST",
      body: JSON.stringify({
        templateId: "custom_no_receipt_type",
        name: "Custom no receiptType",
        documentSteps: [
          { documentKind: "purchase_order" },
          { documentKind: "substitute_receipt" },
        ],
      }),
    });

    const txn = await startTransactionOverHttp(baseUrl, { templateId: "custom_no_receipt_type", title: "ทดสอบ template ไม่มี receiptType" });

    // Editing the live template *after* the transaction started must never
    // change what a running transaction's start-document URL carries -- the
    // snapshot on the transaction record is authoritative, not the live
    // template.
    await requestJsonOk(baseUrl, "/api/workflow-templates", {
      method: "POST",
      body: JSON.stringify({
        templateId: "custom_no_receipt_type",
        name: "Custom no receiptType",
        documentSteps: [
          { documentKind: "purchase_order" },
          { documentKind: "substitute_receipt", receiptType: "general_expense" },
        ],
      }),
    });

    await submitAndCompletePurchaseOrder(baseUrl, txn);
    const receiptStep = txn.steps[1];
    const receiptOpen = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/start-document/${receiptStep.stepId}`, {
      method: "POST",
    });
    const receiptParsed = new URL(receiptOpen.url, baseUrl);
    assert.equal(
      receiptParsed.searchParams.has("receiptType"),
      false,
      "no receiptType param must be sent when the snapshotted template step never declared one, even though the live template was edited afterward to declare one",
    );
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveSubstituteReceiptSubmission rejects a receiptType that disagrees with the workflow step's snapshotted template", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    // stock_no_tax_invoice_company_bank's substitute_receipt step (step-002)
    // declares "stock_purchase". Submitting "general_expense" against that
    // step must be refused server-side -- locking the UI select is not
    // enforcement, a crafted request can still submit any value.
    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "stock_no_tax_invoice_company_bank",
      accountingMonth: "2026-09",
      title: "ทดสอบปฏิเสธ receiptType ที่ไม่ตรงกับ workflow",
    });
    const receiptStepId = txn.steps[1].stepId;

    await assert.rejects(
      serverLogic.saveSubstituteReceiptSubmission({
        rootDir,
        payload: {
          accountingMonth: "2026-09",
          receiptDate: "2026-09-05",
          receiptTitle: "ทดสอบ receiptType ผิด",
          receiptType: "general_expense",
          payeeName: "ผู้ขายทดสอบ",
          businessPurpose: "ทดสอบ",
          transactionNo: txn.transactionNo,
          workflowTemplateId: txn.workflowTemplateId,
          workflowStepId: receiptStepId,
          lines: [{ description: "รายการทดสอบ", quantity: "1", unitCost: "100" }],
        },
        uploads: [{ evidenceKey: "paymentSlip", originalName: "slip.jpg", type: "image/jpeg", buffer: Buffer.from("slip") }],
      }),
      (error) => {
        assert.match(error.message, /[ก-๙]/, "refusal must be a Thai error message");
        return true;
      },
    );

    // The matching receiptType must still be accepted -- this is not simply
    // refusing every substitute_receipt submission inside a workflow.
    const accepted = await serverLogic.saveSubstituteReceiptSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        receiptDate: "2026-09-05",
        receiptTitle: "ทดสอบ receiptType ถูกต้อง",
        receiptType: "stock_purchase",
        payeeName: "ผู้ขายทดสอบ",
        businessPurpose: "ทดสอบ",
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: receiptStepId,
        lines: [{ stockSkuId: "1", sku: "TEST-SKU", description: "รายการทดสอบ", quantity: "1", unitCost: "100" }],
      },
      uploads: [{ evidenceKey: "paymentSlip", originalName: "slip.jpg", type: "image/jpeg", buffer: Buffer.from("slip") }],
    });
    assert.ok(accepted.receiptNo, "a matching receiptType must be accepted normally");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("saveSubstituteReceiptSubmission does not enforce receiptType when the snapshotted template step never declared one", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-"));
  try {
    const template = await serverLogic.saveWorkflowTemplate({
      rootDir,
      template: {
        templateId: "custom_unenforced_receipt",
        name: "Custom unenforced",
        documentSteps: [
          { documentKind: "purchase_order" },
          { documentKind: "substitute_receipt" },
        ],
      },
    });
    assert.equal(template.documentSteps[1].receiptType, undefined, "sanity check: this template really has no declared receiptType");

    const txn = await serverLogic.startWorkflowTransaction({
      rootDir,
      templateId: "custom_unenforced_receipt",
      accountingMonth: "2026-09",
      title: "ทดสอบไม่มีการบังคับ receiptType",
    });
    const receiptStepId = txn.steps[1].stepId;

    const submitted = await serverLogic.saveSubstituteReceiptSubmission({
      rootDir,
      payload: {
        accountingMonth: "2026-09",
        receiptDate: "2026-09-05",
        receiptTitle: "ทดสอบ",
        receiptType: "general_expense",
        payeeName: "ผู้ขายทดสอบ",
        businessPurpose: "ทดสอบ",
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: receiptStepId,
        lines: [{ description: "รายการทดสอบ", quantity: "1", unitCost: "100" }],
      },
      uploads: [{ evidenceKey: "paymentSlip", originalName: "slip.jpg", type: "image/jpeg", buffer: Buffer.from("slip") }],
    });
    assert.ok(submitted.receiptNo, "with no declared receiptType on the template step, any receiptType value must be accepted");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("GET prefill route surfaces payee/purpose/lines groups from a completed sibling document", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await startTransactionOverHttp(baseUrl);
    await submitAndCompletePurchaseOrder(baseUrl, txn);

    const prefill = await requestJsonOk(
      baseUrl,
      `/api/workflow-transactions/${txn.transactionNo}/prefill?documentKind=substitute_receipt&stepId=${txn.steps[1].stepId}`,
    );
    assert.equal(prefill.context.payee.name, "ร้านค้าตัวอย่าง");
    assert.deepEqual(prefill.availableGroups.slice().sort(), ["lines", "payee", "purpose"]);

    const mismatched = await requestJson(
      baseUrl,
      `/api/workflow-transactions/${txn.transactionNo}/prefill?documentKind=payment_voucher&stepId=${txn.steps[0].stepId}`,
    );
    assert.equal(mismatched.ok, false, "a documentKind that does not match the step must be refused");
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("GET workflow-transaction file route enforces the section/traversal guard and 404s cleanly", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await startTransactionOverHttp(baseUrl);

    // getWorkflowTransactionFile() only allows section "pdf" — no packet PDF
    // exists yet, so there is nothing to assert a successful fetch against.
    // This route must be wired faithfully to what the guard actually does today.
    const badSection = await fetch(`${baseUrl}/api/workflow-transactions/${txn.transactionNo}/files/data/workflow-transaction.json`);
    assert.equal(badSection.status, 404);

    const traversal = await fetch(`${baseUrl}/api/workflow-transactions/${txn.transactionNo}/files/pdf/..%2Fdata%2Fworkflow-transaction.json`);
    assert.equal(traversal.status, 404);

    const notFound = await fetch(`${baseUrl}/api/workflow-transactions/${txn.transactionNo}/files/pdf/does-not-exist.pdf`);
    assert.equal(notFound.status, 404);
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("GET .../files/pdf/:fileName downloads the generated packet PDF", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await requestJsonOk(baseUrl, "/api/workflow-transactions", {
      method: "POST",
      body: JSON.stringify({
        templateId: "director_expense_cash",
        accountingMonth: "2026-09",
        title: "ทดสอบดาวน์โหลด packet",
      }),
    });
    await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });

    const download = await fetch(`${baseUrl}/api/workflow-transactions/${txn.transactionNo}/files/pdf/${encodeURIComponent("99_ชุดรวมเอกสาร_workflow-transaction.pdf")}`);
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition") || "", /^attachment;/);
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("GET workflow-transaction detail carries the packet in its own pdfFiles, distinct from child documents', with a URL that really serves the PDF", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await requestJsonOk(baseUrl, "/api/workflow-transactions", {
      method: "POST",
      body: JSON.stringify({
        templateId: "director_expense_cash",
        accountingMonth: "2026-09",
        title: "ทดสอบ pdfFiles ของธุรกรรม",
      }),
    });

    // Refresh is what actually generates the packet on disk.
    await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });

    // The bug under test: a later, plain GET (not the refresh response) must
    // also carry the transaction's own pdfFiles — the page loads via GET,
    // not via refresh, so refresh alone attaching pdfFiles is not enough.
    const detail = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}`);

    const packetFile = (detail.pdfFiles || []).find(
      (file) => file.name === "99_ชุดรวมเอกสาร_workflow-transaction.pdf",
    );
    assert.ok(packetFile, "the transaction detail response must carry the packet in its own pdfFiles");

    // The transaction's own pdfFiles must stay distinct from every child
    // document's pdfFiles — a regression that mixed the two, or minted a
    // child document's URL for the packet (or vice versa), must fail here
    // even though the field is merely present.
    for (const doc of detail.childDocuments || []) {
      for (const file of doc.pdfFiles || []) {
        assert.notEqual(
          file.url,
          packetFile.url,
          "a child document's own PDF must not share the packet's download URL",
        );
      }
    }

    // Assert on the actually served response, not just the field: the URL
    // must resolve through getWorkflowTransactionFile to real PDF bytes, not
    // a 404 or an HTML/JSON error page that happens to return 200.
    const download = await fetch(`${baseUrl}${packetFile.url}`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("content-type"), "application/pdf");
    const bytes = Buffer.from(await download.arrayBuffer());
    assert.equal(bytes.subarray(0, 5).toString("latin1"), "%PDF-", "the served body must be a real PDF, not JSON/HTML");
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

function packetFilePath(rootDir, txn) {
  return join(rootDir, txn.folderPath, "pdf", WORKFLOW_PACKET_PDF_FILE_NAME);
}

// Item 5 (HTTP layer): a page load (POST .../refresh with
// { regeneratePacket: false }, exactly what forms/workflow.logic.browser.js
// sends on load) and POST .../start-document must never spawn the packet's
// Python subprocess — proven here by asserting no packet file ever lands on
// disk from either call, on a transaction that has never had one generated.
// A plain POST .../refresh (no body — what the "รีเฟรชสถานะ" button sends)
// must still regenerate it, same as before this change.
test("POST refresh with regeneratePacket:false and POST start-document never create the packet PDF on disk; a plain POST refresh still does", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await startTransactionOverHttp(baseUrl, { title: "ทดสอบไม่สร้าง packet ตอนโหลดหน้า" });
    const packetPath = packetFilePath(rootDir, txn);

    assert.equal(existsSync(packetPath), false, "sanity check: no packet exists yet right after starting the transaction");

    // Simulates the transaction page's self-refresh on load.
    const lightRefreshed = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, {
      method: "POST",
      body: JSON.stringify({ regeneratePacket: false }),
    });
    assert.equal(existsSync(packetPath), false, "a page-load-style refresh (regeneratePacket:false) must not spawn the packet generator");
    assert.equal(
      lightRefreshed.pdfFiles.some((file) => file.name === WORKFLOW_PACKET_PDF_FILE_NAME),
      false,
    );

    // Simulates clicking "เปิดเอกสาร" on the first (current) step.
    await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/start-document/${txn.steps[0].stepId}`, {
      method: "POST",
    });
    assert.equal(existsSync(packetPath), false, "start-document's self-refresh must not spawn the packet generator either");

    // The explicit refresh button (plain POST, no body) must still regenerate it.
    const fullRefreshed = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, {
      method: "POST",
    });
    assert.equal(existsSync(packetPath), true, "an explicit refresh (no regeneratePacket override) must still generate the packet");
    assert.ok(fullRefreshed.pdfFiles.some((file) => file.name === WORKFLOW_PACKET_PDF_FILE_NAME));
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

// Item 5 (freshness guarantee): the packet is only ever regenerated on an
// explicit refresh or on completion, never on page load/start-document (see
// the test above) — so the guarantee that a downloaded packet reflects the
// transaction's *current* state rests entirely on those two call sites
// actually regenerating it every time, with real content that changes.
// Proven end-to-end here: download the packet before completing a step,
// download it again after completing the step and explicitly refreshing,
// and assert the extracted text actually differs and reflects the new state
// (not just that a byte changed somewhere, e.g. a timestamp).
test("the packet PDF is regenerated on explicit refresh and reflects the transaction's current state when downloaded", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await startTransactionOverHttp(baseUrl, { title: "ทดสอบความสดของ packet" });
    const packetUrl = `/api/workflow-transactions/${txn.transactionNo}/files/pdf/${encodeURIComponent(WORKFLOW_PACKET_PDF_FILE_NAME)}`;

    // Explicit refresh while the first step (purchase_order) is still not
    // started — generates the packet reflecting that state.
    await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });

    const beforeResponse = await fetch(`${baseUrl}${packetUrl}`);
    assert.equal(beforeResponse.status, 200);
    const beforeBuffer = Buffer.from(await beforeResponse.arrayBuffer());
    const beforePath = join(rootDir, "packet-before.pdf");
    await writeFile(beforePath, beforeBuffer);
    const beforeText = await extractPdfText(beforePath);
    assert.match(beforeText, /ยังไม่เริ่ม/, "packet must show the first step as not started before it is completed");
    assert.doesNotMatch(beforeText, /เสร็จสิ้น/, "packet must not already claim any step is completed");

    // Change the transaction: complete the first step's document.
    await submitAndCompletePurchaseOrder(baseUrl, txn);

    // Explicit refresh again — must regenerate the packet with the new state.
    await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });

    const afterResponse = await fetch(`${baseUrl}${packetUrl}`);
    assert.equal(afterResponse.status, 200);
    const afterBuffer = Buffer.from(await afterResponse.arrayBuffer());
    const afterPath = join(rootDir, "packet-after.pdf");
    await writeFile(afterPath, afterBuffer);
    const afterText = await extractPdfText(afterPath);
    assert.match(afterText, /เสร็จสิ้น/, "packet must reflect the now-completed step");

    assert.notEqual(afterBuffer.equals(beforeBuffer), true, "the downloaded packet bytes must actually change after the transaction changes");
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The workflow progress page (forms/workflow-transaction.html) has one job:
// show every child document's PDF and raw evidence links in one place. That
// requires the transaction detail response itself to carry those documents —
// GET /api/workflow-transactions/:transactionNo and POST .../refresh must
// both attach a `childDocuments` array with working pdfFiles/rawFiles URLs,
// for every document kind a template can reference. An earlier task on this
// branch shipped a six-entry table with only one entry actually asserted, so
// every one of the seven kinds gets its own real HTTP fetch below, not just a
// shared assertion helper trusted to cover all of them.
// ---------------------------------------------------------------------------

const ALL_DOCUMENT_KINDS = [
  "purchase_order",
  "payment_voucher",
  "cash_spend_declaration",
  "payee_acknowledgement",
  "goods_receipt",
  "expense_request",
  "substitute_receipt",
];

async function buildTransactionWithEveryDocumentKind(rootDir, baseUrl, { captureResponse } = {}) {
  const capture = captureResponse || (() => {});
  await requestJsonOk(baseUrl, "/api/workflow-templates", {
    method: "POST",
    body: JSON.stringify({
      templateId: "all_kinds_test_template",
      name: "ทดสอบทุกประเภทเอกสาร",
      documentSteps: ALL_DOCUMENT_KINDS.map((documentKind) => ({ documentKind })),
    }),
  });

  const txn = await startTransactionOverHttp(baseUrl, {
    templateId: "all_kinds_test_template",
    title: "ทดสอบเอกสารครบทุกประเภท",
  });
  assert.equal(txn.steps.length, ALL_DOCUMENT_KINDS.length);

  // The five lightweight kinds all go through the generic workflow-document
  // shell: submit, then complete.
  const lightweightKinds = ALL_DOCUMENT_KINDS.slice(0, 5);
  for (let i = 0; i < lightweightKinds.length; i += 1) {
    const documentKind = lightweightKinds[i];
    const formData = new FormData();
    formData.append("payload", JSON.stringify({
      documentKind,
      transactionNo: txn.transactionNo,
      workflowTemplateId: txn.workflowTemplateId,
      workflowStepId: txn.steps[i].stepId,
      accountingMonth: "2026-09",
      documentDate: "2026-09-06",
      title: `เอกสารทดสอบ ${documentKind}`,
      requesterName: "คุณต้า",
      payeeName: "ร้านค้าตัวอย่าง",
      businessPurpose: "ทดสอบ transaction detail รวมเอกสาร",
      lines: [{ description: "รายการทดสอบ", quantity: "1", unitCost: "10" }],
    }));
    formData.append("evidence_evidence", new Blob([`evidence-for-${documentKind}`], { type: "text/plain" }), "evidence.txt");

    const created = await requestJsonOk(baseUrl, "/api/workflow-documents", { method: "POST", body: formData });
    capture(`${documentKind} submission`, created);
    await requestJsonOk(baseUrl, `/api/workflow-documents/${documentKind}/${created.documentNo}/submit`, { method: "POST", body: JSON.stringify({}) });
    await requestJsonOk(baseUrl, `/api/workflow-documents/${documentKind}/${created.documentNo}/approve`, { method: "POST", body: JSON.stringify({}) });
    const completed = await requestJsonOk(baseUrl, `/api/workflow-documents/${documentKind}/${created.documentNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "คุณต้า" }),
    });
    capture(`${documentKind} complete`, completed);
    if (captureResponse) {
      const repeated = await requestJsonOk(baseUrl, `/api/workflow-documents/${documentKind}/${created.documentNo}/complete`, {
        method: "POST",
        body: JSON.stringify({ completedBy: "คุณต้า" }),
      });
      capture(`${documentKind} repeat complete`, repeated);
    }
  }

  // expense_request: its own dedicated submission route. A PDF is generated
  // at submission time, before any approval.
  const expenseFormData = new FormData();
  expenseFormData.append("payload", JSON.stringify({
    accountingMonth: "2026-09",
    requestTitle: "เบิกค่าใช้จ่ายทดสอบ",
    requestType: "reimbursement",
    requesterName: "คุณต้า",
    businessPurpose: "ทดสอบ transaction detail",
    paymentTargetName: "คุณต้า",
    transactionNo: txn.transactionNo,
    workflowTemplateId: txn.workflowTemplateId,
    workflowStepId: txn.steps[5].stepId,
    expenseLines: [{
      date: "2026-09-05",
      category: "ค่าส่ง/ขนส่ง",
      description: "ค่าใช้จ่ายทดสอบ",
      vendor: "ผู้ขายทดสอบ",
      amountBeforeVat: "100",
      vatAmount: "7",
      withholdingTax: "0",
    }],
  }));
  expenseFormData.append("evidence_businessEvidence", new Blob(["evidence-for-expense_request"], { type: "text/plain" }), "evidence.txt");
  const expenseSubmitted = await requestJsonOk(baseUrl, "/api/expense-requests", { method: "POST", body: expenseFormData });
  capture("expense_request submission", expenseSubmitted);
  const expenseApproved = await requestJsonOk(baseUrl, `/api/expense-requests/${expenseSubmitted.requestNo}/approve`, {
    method: "POST",
    body: JSON.stringify({ approvedBy: "เจ้าของ" }),
  });
  capture("expense_request approve", expenseApproved);
  // Completed over its real HTTP route (Important 2 fix) — an expense_request
  // step could never leave in_progress before this route was wired.
  const expenseCompleted = await requestJsonOk(baseUrl, `/api/expense-requests/${expenseSubmitted.requestNo}/complete`, {
    method: "POST",
    body: JSON.stringify({ completedBy: "บัญชี" }),
  });
  capture("expense_request complete", expenseCompleted);
  if (captureResponse) {
    const expenseRepeated = await requestJsonOk(baseUrl, `/api/expense-requests/${expenseSubmitted.requestNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });
    capture("expense_request repeat complete", expenseRepeated);
  }

  // substitute_receipt: its own dedicated submission, approval, and explicit
  // completion routes. Native completed is required before the workflow step
  // can count as completed.
  const receiptFormData = new FormData();
  receiptFormData.append("payload", JSON.stringify({
    accountingMonth: "2026-09",
    receiptDate: "2026-09-05",
    receiptTitle: "ใบรับรองแทนใบเสร็จทดสอบ",
    receiptType: "general_expense",
    payeeName: "ผู้ขายทดสอบ",
    businessPurpose: "ทดสอบ transaction detail",
    transactionNo: txn.transactionNo,
    workflowTemplateId: txn.workflowTemplateId,
    workflowStepId: txn.steps[6].stepId,
    lines: [{ description: "ค่าใช้จ่ายทดสอบ", quantity: "1", unitCost: "107" }],
  }));
  receiptFormData.append("evidence_paymentSlip", new Blob(["slip"], { type: "text/plain" }), "slip.txt");
  const receiptSubmitted = await requestJsonOk(baseUrl, "/api/substitute-receipts", { method: "POST", body: receiptFormData });
  capture("substitute_receipt submission", receiptSubmitted);
  const receiptApproved = await requestJsonOk(baseUrl, `/api/substitute-receipts/${receiptSubmitted.receiptNo}/approve`, {
    method: "POST",
    body: JSON.stringify({ approvedBy: "บัญชี" }),
  });
  capture("substitute_receipt approve", receiptApproved);
  const receiptCompleted = await requestJsonOk(baseUrl, `/api/substitute-receipts/${receiptSubmitted.receiptNo}/complete`, {
    method: "POST",
    body: JSON.stringify({ completedBy: "บัญชี" }),
  });
  capture("substitute_receipt complete", receiptCompleted);
  if (captureResponse) {
    const receiptRepeated = await requestJsonOk(baseUrl, `/api/substitute-receipts/${receiptSubmitted.receiptNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });
    capture("substitute_receipt repeat complete", receiptRepeated);
  }

  return txn;
}

function assertNoPrivateAbsolutePathKeys(value, label, location = "response") {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoPrivateAbsolutePathKeys(entry, label, `${location}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;

  for (const [key, nested] of Object.entries(value)) {
    assert.notEqual(key, "absolutePath", `${label}: ${location} must omit absolutePath`);
    assert.notEqual(key, "absoluteFolderPath", `${label}: ${location} must omit absoluteFolderPath`);
    assertNoPrivateAbsolutePathKeys(nested, label, `${location}.${key}`);
  }
}

test("every document action JSON response recursively omits private absolute path keys", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;
    const responses = [];
    const txn = await buildTransactionWithEveryDocumentKind(rootDir, baseUrl, {
      captureResponse: (label, body) => responses.push({ label, body }),
    });

    const { product } = await requestJsonOk(baseUrl, "/api/inventory/products", {
      method: "POST",
      body: JSON.stringify({ productCode: "PATH-GUARD", name: "สินค้าทดสอบ path guard", category: "เสื้อ" }),
    });
    const { stockSku } = await requestJsonOk(baseUrl, "/api/inventory/stock-skus", {
      method: "POST",
      body: JSON.stringify({
        productId: product.id,
        sku: "PATH-GUARD-ONE",
        color: "ขาว",
        size: "M",
        defaultUnitCost: "10",
      }),
    });
    const stockReceiptFormData = new FormData();
    stockReceiptFormData.append("payload", JSON.stringify({
      accountingMonth: "2026-09",
      receiptDate: "2026-09-06",
      receiptTitle: "ข้อความ absolutePath และ absoluteFolderPath ต้องไม่ถูกลบ",
      receiptType: "stock_purchase",
      payeeName: "ผู้ขายทดสอบ",
      businessPurpose: "ทดสอบ receive-stock response",
      lines: [{
        stockSkuId: String(stockSku.id),
        sku: stockSku.sku,
        description: "สินค้าทดสอบ",
        quantity: "1",
        unitCost: "10",
      }],
    }));
    stockReceiptFormData.append("evidence_paymentSlip", new Blob(["stock-slip"], { type: "text/plain" }), "stock-slip.txt");
    const stockReceiptSubmitted = await requestJsonOk(baseUrl, "/api/substitute-receipts", {
      method: "POST",
      body: stockReceiptFormData,
    });
    responses.push({ label: "stock substitute_receipt submission", body: stockReceiptSubmitted });
    const stockReceiptApproved = await requestJsonOk(baseUrl, `/api/substitute-receipts/${stockReceiptSubmitted.receiptNo}/approve`, {
      method: "POST",
      body: JSON.stringify({ approvedBy: "บัญชี" }),
    });
    responses.push({ label: "stock substitute_receipt approve", body: stockReceiptApproved });
    const stockReceived = await requestJsonOk(baseUrl, `/api/substitute-receipts/${stockReceiptSubmitted.receiptNo}/receive-stock`, {
      method: "POST",
      body: JSON.stringify({ receivedDate: "2026-09-07", receivedBy: "คลัง" }),
    });
    responses.push({ label: "stock substitute_receipt receive-stock", body: stockReceived });

    for (const { label, body } of responses) {
      assertNoPrivateAbsolutePathKeys(body, label);
    }
    assert.equal(responses.length, 26, "all seven submissions/completions/repeats plus approve and receive-stock actions must be checked");
    const literalValueResponse = await requestJsonOk(baseUrl, "/api/workflow-templates", {
      method: "POST",
      body: JSON.stringify({
        templateId: "reserved_key_string_test",
        name: "ข้อความ absolutePath และ absoluteFolderPath ต้องไม่ถูกลบ",
        documentSteps: [{ documentKind: "purchase_order" }],
      }),
    });
    assert.equal(literalValueResponse.name, "ข้อความ absolutePath และ absoluteFolderPath ต้องไม่ถูกลบ");
    assert.ok(stockReceiptApproved.pdfFiles[0].name, "public PDF metadata must keep its name");
    assert.ok(stockReceiptApproved.pdfFiles[0].path, "public PDF metadata must keep its relative path");
    assert.ok(stockReceiptApproved.pdfFiles[0].url, "public PDF metadata must keep its download URL");
    const pdfDownload = await fetch(`${baseUrl}${stockReceiptApproved.pdfFiles[0].url}`);
    assert.equal(pdfDownload.status, 200, "a returned PDF URL must still download successfully");
    assert.match(pdfDownload.headers.get("content-type") || "", /application\/pdf/);

    const detail = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}`);
    assertNoPrivateAbsolutePathKeys(detail, "workflow transaction detail");
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

async function assertDetailCarriesEveryChildDocument(baseUrl, detail, txn) {
  assert.ok(Array.isArray(detail.childDocuments), "response must carry a childDocuments array");
  assert.equal(detail.childDocuments.length, ALL_DOCUMENT_KINDS.length, "every started document kind must appear");

  for (let i = 0; i < ALL_DOCUMENT_KINDS.length; i += 1) {
    const documentKind = ALL_DOCUMENT_KINDS[i];
    const doc = detail.childDocuments.find((entry) => entry.documentKind === documentKind);
    assert.ok(doc, `${documentKind}: must appear in childDocuments`);
    assert.equal(doc.workflowStepId, txn.steps[i].stepId, `${documentKind}: workflowStepId must match its step`);
    assert.ok(doc.documentNo, `${documentKind}: must carry its own document number`);
    assert.ok(doc.status, `${documentKind}: must carry its native status`);

    assert.ok(Array.isArray(doc.pdfFiles) && doc.pdfFiles.length >= 1, `${documentKind}: must carry at least one pdfFiles entry, not null`);
    const pdfFile = doc.pdfFiles[0];
    assert.ok(pdfFile.url, `${documentKind}: pdfFiles[0] must carry a url`);
    const pdfResponse = await fetch(`${baseUrl}${pdfFile.url}`);
    assert.equal(pdfResponse.status, 200, `${documentKind}: pdfFiles[0].url must actually serve the PDF`);

    assert.ok(Array.isArray(doc.rawFiles) && doc.rawFiles.length >= 1, `${documentKind}: must carry at least one rawFiles entry`);
    const rawFile = doc.rawFiles[0];
    assert.ok(rawFile.url, `${documentKind}: rawFiles[0] must carry a url`);
    const rawResponse = await fetch(`${baseUrl}${rawFile.url}`);
    assert.equal(rawResponse.status, 200, `${documentKind}: rawFiles[0].url must actually serve the raw file`);
  }
}

test("GET workflow-transaction detail carries every child document's pdfFiles/rawFiles with working URLs, for all seven document kinds", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await buildTransactionWithEveryDocumentKind(rootDir, baseUrl);

    const detail = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}`);
    await assertDetailCarriesEveryChildDocument(baseUrl, detail, txn);
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("POST workflow-transaction refresh carries the same childDocuments shape as the detail route", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await buildTransactionWithEveryDocumentKind(rootDir, baseUrl);

    const refreshed = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, {
      method: "POST",
    });
    await assertDetailCarriesEveryChildDocument(baseUrl, refreshed, txn);

    // All lightweight steps plus expense_request/substitute_receipt were
    // completed, so strict template order must show every step completed.
    for (const step of refreshed.steps) {
      assert.equal(step.workflowStatus, "completed", `${step.documentKind}: expected completed after every child document was finished`);
    }
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("POST .../complete refuses until every step is done, then completes and surfaces a sync_failed Drive status without hitting the network", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const template = await requestJsonOk(baseUrl, "/api/workflow-templates", {
      method: "POST",
      body: JSON.stringify({
        templateId: `single_step_http_${Date.now()}`,
        name: "ทดสอบ complete ผ่าน HTTP",
        syncGoogleDrive: true,
        documentSteps: [{ documentKind: "payment_voucher" }],
      }),
    });

    const txn = await startTransactionOverHttp(baseUrl, { templateId: template.templateId });

    const refused = await requestJson(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });
    assert.equal(refused.ok, false, "must refuse completion while the step is incomplete");

    const submitted = await requestJsonOk(baseUrl, "/api/workflow-documents", {
      method: "POST",
      body: workflowDocumentFormData({
        documentKind: "payment_voucher",
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: txn.steps[0].stepId,
      }),
    });
    await requestJsonOk(baseUrl, `/api/workflow-documents/payment_voucher/${submitted.documentNo}/submit`, { method: "POST", body: JSON.stringify({}) });
    await requestJsonOk(baseUrl, `/api/workflow-documents/payment_voucher/${submitted.documentNo}/approve`, { method: "POST", body: JSON.stringify({}) });
    await requestJsonOk(baseUrl, `/api/workflow-documents/payment_voucher/${submitted.documentNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "คุณต้า" }),
    });
    await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });

    // syncGoogleDrive is true on this template, so /complete auto-syncs using
    // the real uploadFolderToGoogleDrive — but this rootDir has no Google
    // Drive config, so it fails fast (no network call) with a clear
    // sync_failed status rather than throwing past completion.
    const completed = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });
    assert.equal(completed.status, "completed");
    assert.equal(completed.driveSync.syncStatus, "sync_failed");
    assert.ok(completed.driveSync.error, "a failed sync must carry a Thai-surfaceable error message");

    // The manual sync route must also stay callable post-completion and
    // fail the same safe way.
    const manualSync = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/sync-drive`, {
      method: "POST",
    });
    assert.equal(manualSync.syncStatus, "sync_failed");
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Important 2 repro: completeExpenseRequest/completeSubstituteReceipt were
// implemented, exported, and unit-tested, but neither had an HTTP route (no
// import, no route, no UI control for expense_request), so an expense_request
// step could never leave in_progress and start-document refused every step
// after it forever. Every completion test elsewhere in this file drives a
// synthetic single-step payment_voucher template (see completeSingleStepTransaction
// above) — this is the one test that drives a REAL shipped template
// (director_expense_transfer: expense_request -> substitute_receipt ->
// payment_voucher, one of five of the six shipped templates that contain an
// expense_request step) end to end purely over HTTP, through each document's
// own real route, the way an actual user would.
// ---------------------------------------------------------------------------
test("director_expense_transfer (a real shipped template) completes end to end purely over HTTP", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const txn = await startTransactionOverHttp(baseUrl, {
      templateId: "director_expense_transfer",
      title: "เบิกค่าส่งเจ้าของ ทดสอบผ่าน HTTP ทั้งกระบวนการ",
    });
    assert.deepEqual(txn.steps.map((step) => step.documentKind), ["expense_request", "substitute_receipt", "payment_voucher"]);

    // Step 1: expense_request — its own dedicated submission route, then
    // approve, then the newly-wired complete route. All three over HTTP.
    const expenseFormData = new FormData();
    expenseFormData.append("payload", JSON.stringify({
      accountingMonth: "2026-09",
      requestTitle: "เบิกค่าส่งเจ้าของ",
      requestType: "reimbursement",
      requesterName: "เจ้าของ",
      businessPurpose: "เบิกค่าส่ง",
      paymentTargetName: "เจ้าของ",
      transactionNo: txn.transactionNo,
      workflowTemplateId: txn.workflowTemplateId,
      workflowStepId: txn.steps[0].stepId,
      expenseLines: [{
        date: "2026-09-05",
        category: "ค่าส่ง/ขนส่ง",
        description: "ค่าส่งสินค้า",
        vendor: "ขนส่งตัวอย่าง",
        amountBeforeVat: "100",
        vatAmount: "7",
        withholdingTax: "0",
      }],
    }));
    expenseFormData.append("evidence_businessEvidence", new Blob(["evidence"], { type: "text/plain" }), "evidence.txt");
    const expenseSubmitted = await requestJsonOk(baseUrl, "/api/expense-requests", { method: "POST", body: expenseFormData });

    await requestJsonOk(baseUrl, `/api/expense-requests/${expenseSubmitted.requestNo}/approve`, {
      method: "POST",
      body: JSON.stringify({ approvedBy: "เจ้าของ" }),
    });
    const expenseCompleted = await requestJsonOk(baseUrl, `/api/expense-requests/${expenseSubmitted.requestNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });
    assert.equal(expenseCompleted.status, "completed");

    const afterExpense = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });
    assert.equal(afterExpense.steps[0].workflowStatus, "completed", "expense_request step must be completed after its own /complete route");
    assert.equal(afterExpense.steps[1].workflowStatus, "not_started", "substitute_receipt step must now be unblocked");

    // Step 2: substitute_receipt — its own dedicated submission route, then
    // approve, then explicitly complete. Approval alone remains in progress
    // and keeps the payment voucher blocked.
    const receiptFormData = new FormData();
    receiptFormData.append("payload", JSON.stringify({
      accountingMonth: "2026-09",
      receiptDate: "2026-09-05",
      receiptTitle: "ใบรับรองแทนใบเสร็จค่าส่ง",
      receiptType: "general_expense",
      payeeName: "ขนส่งตัวอย่าง",
      businessPurpose: "ค่าส่ง",
      transactionNo: txn.transactionNo,
      workflowTemplateId: txn.workflowTemplateId,
      workflowStepId: txn.steps[1].stepId,
      lines: [{ description: "ค่าส่งสินค้า", quantity: "1", unitCost: "107" }],
    }));
    receiptFormData.append("evidence_paymentSlip", new Blob(["slip"], { type: "text/plain" }), "slip.txt");
    const receiptSubmitted = await requestJsonOk(baseUrl, "/api/substitute-receipts", { method: "POST", body: receiptFormData });

    await requestJsonOk(baseUrl, `/api/substitute-receipts/${receiptSubmitted.receiptNo}/approve`, {
      method: "POST",
      body: JSON.stringify({ approvedBy: "บัญชี" }),
    });
    const afterReceiptApproval = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });
    assert.equal(afterReceiptApproval.steps[1].workflowStatus, "in_progress", "approved substitute_receipt must remain in progress");
    assert.equal(afterReceiptApproval.steps[2].workflowStatus, "blocked", "payment_voucher must remain blocked until explicit receipt completion");

    const receiptCompleted = await requestJsonOk(baseUrl, `/api/substitute-receipts/${receiptSubmitted.receiptNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });
    assert.equal(receiptCompleted.status, "completed");

    const afterReceipt = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });
    assert.equal(afterReceipt.steps[1].workflowStatus, "completed");
    assert.equal(afterReceipt.steps[2].workflowStatus, "not_started", "payment_voucher step must now be unblocked");

    // Step 3: payment_voucher — the generic workflow-document shell — create
    // then complete, both over its own real routes.
    const voucherSubmitted = await requestJsonOk(baseUrl, "/api/workflow-documents", {
      method: "POST",
      body: workflowDocumentFormData({
        documentKind: "payment_voucher",
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: txn.steps[2].stepId,
      }),
    });
    await requestJsonOk(baseUrl, `/api/workflow-documents/payment_voucher/${voucherSubmitted.documentNo}/submit`, { method: "POST", body: JSON.stringify({}) });
    await requestJsonOk(baseUrl, `/api/workflow-documents/payment_voucher/${voucherSubmitted.documentNo}/approve`, { method: "POST", body: JSON.stringify({}) });
    await requestJsonOk(baseUrl, `/api/workflow-documents/payment_voucher/${voucherSubmitted.documentNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });

    const afterVoucher = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });
    assert.equal(afterVoucher.steps[2].workflowStatus, "completed");
    assert.equal(afterVoucher.status, "completed", "every step done must already report the transaction itself as completed");

    // And the transaction can actually be closed out through its own route.
    const completedTransaction = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });
    assert.equal(completedTransaction.status, "completed");
    assert.ok(completedTransaction.completedAt);
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

// Smaller-item repro: every pdfFiles/rawFiles entry attached to the
// workflow-transaction GET/refresh/complete responses used to still carry the
// server's own absolute filesystem path, leaking it to any client. Fixed by
// omitAbsolutePathsFromWorkflowTransactionResponse in local-server.mjs,
// applied to all three routes (never to the expense-request or
// substitute-receipt routes, which are out of scope for this fix).
test("GET/refresh/complete workflow-transaction routes never leak absolutePath on any pdfFiles/rawFiles entry", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-http-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;

    const template = await requestJsonOk(baseUrl, "/api/workflow-templates", {
      method: "POST",
      body: JSON.stringify({
        templateId: `single_step_leak_${Date.now()}`,
        name: "ทดสอบไม่ให้รั่วไหล path ของเซิร์ฟเวอร์",
        syncGoogleDrive: false,
        documentSteps: [{ documentKind: "payment_voucher" }],
      }),
    });
    const txn = await startTransactionOverHttp(baseUrl, { templateId: template.templateId });
    const created = await requestJsonOk(baseUrl, "/api/workflow-documents", {
      method: "POST",
      body: workflowDocumentFormData({
        documentKind: "payment_voucher",
        transactionNo: txn.transactionNo,
        workflowTemplateId: txn.workflowTemplateId,
        workflowStepId: txn.steps[0].stepId,
      }),
    });
    await requestJsonOk(baseUrl, `/api/workflow-documents/payment_voucher/${created.documentNo}/submit`, { method: "POST", body: JSON.stringify({}) });
    await requestJsonOk(baseUrl, `/api/workflow-documents/payment_voucher/${created.documentNo}/approve`, { method: "POST", body: JSON.stringify({}) });
    await requestJsonOk(baseUrl, `/api/workflow-documents/payment_voucher/${created.documentNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "คุณต้า" }),
    });

    const detail = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}`);
    assert.equal(JSON.stringify(detail).includes("absolutePath"), false, "GET detail must never leak absolutePath");
    assert.ok(detail.pdfFiles.length > 0 || detail.childDocuments.some((doc) => doc.pdfFiles.length > 0), "sanity: this transaction must actually have files to check");

    const refreshed = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });
    assert.equal(JSON.stringify(refreshed).includes("absolutePath"), false, "POST refresh must never leak absolutePath");

    const completed = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "คุณต้า" }),
    });
    assert.equal(JSON.stringify(completed).includes("absolutePath"), false, "POST complete must never leak absolutePath");
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Workflow Drive sync reaches every child document through that document's
// OWN standalone sync action (syncExpenseRequestToDrive,
// syncSubstituteReceiptToDrive, syncWorkflowDocumentToDrive), then uploads the
// transaction folder. Before this, syncWorkflowTransactionToDrive uploaded
// only the transaction folder (packet PDF + summary) and none of the child
// documents' own PDFs or evidence files ever reached Drive.
//
// uploadFolderToGoogleDrive is NOT idempotent -- every call creates a new
// Drive file for every file in the folder, it never looks for an existing one
// (see tests/google-drive.logic.test.mjs) -- so a document already in Drive
// is never uploaded again by the workflow, and a retry re-attempts only what
// failed.
// ---------------------------------------------------------------------------

// A completed transaction whose children are lightweight documents, one per
// step, built through the real save/complete/refresh/complete functions.
async function completeMultiStepTransaction(rootDir, documentKinds = ["purchase_order", "payment_voucher", "goods_receipt"]) {
  const template = await serverLogic.saveWorkflowTemplate({
    rootDir,
    template: {
      templateId: "multi_step_drive_test",
      name: "ทดสอบซิงก์หลายเอกสาร",
      syncGoogleDrive: false,
      documentSteps: documentKinds.map((documentKind) => ({ documentKind })),
    },
  });
  const txn = await serverLogic.startWorkflowTransaction({
    rootDir,
    templateId: template.templateId,
    accountingMonth: "2026-09",
    title: "ทดสอบซิงก์หลายเอกสาร",
  });

  const children = [];
  for (let index = 0; index < documentKinds.length; index += 1) {
    const documentKind = documentKinds[index];
    const { documentNo } = await serverLogic.getNextWorkflowDocumentInfo(rootDir, documentKind, "2026-09");
    const payload = workflowDocumentLogic.buildWorkflowDocumentPayload({
      documentKind,
      documentNo,
      accountingMonth: "2026-09",
      documentDate: "2026-09-06",
      title: `เอกสาร ${documentKind}`,
      requesterName: "คุณต้า",
      payeeName: "ร้านค้า",
      businessPurpose: "ทดสอบ",
      lines: [{ description: "ค่าใช้จ่าย", quantity: "1", unitCost: "100" }],
      transactionNo: txn.transactionNo,
      workflowTemplateId: template.templateId,
      workflowStepId: txn.steps[index].stepId,
    });
    await serverLogic.saveWorkflowDocument({ rootDir, payload });
    await serverLogic.submitWorkflowDocument({ rootDir, documentKind, documentNo });
    await serverLogic.approveWorkflowDocument({ rootDir, documentKind, documentNo });
    await serverLogic.completeWorkflowDocument({ rootDir, documentKind, documentNo, completedBy: "บัญชี" });
    children.push(await serverLogic.getWorkflowDocument(rootDir, documentKind, documentNo));
  }

  const skipPacket = async () => {};
  await serverLogic.refreshWorkflowTransaction({ rootDir, transactionNo: txn.transactionNo, packetGenerator: skipPacket });
  const transaction = await serverLogic.completeWorkflowTransaction({
    rootDir,
    transactionNo: txn.transactionNo,
    completedBy: "บัญชี",
    packetGenerator: skipPacket,
  });
  return { transaction, children };
}

// Records each workflow manifest handed to the uploader and can fail by the
// new shared workflow drive path.
function recordingDriveUploader({ failDrivePaths = [], failMessage = "quota exceeded", onUpload } = {}) {
  const calls = [];
  const uploader = async (options) => {
    calls.push(options);
    if (onUpload) await onUpload(options);
    if (failDrivePaths.includes(options.drivePath)) throw new Error(failMessage);
    const id = `drive-${calls.length}`;
    return {
      driveFolderId: id,
      driveFolderUrl: `https://drive.google.com/drive/folders/${id}`,
      drivePath: `base/${options.drivePath}`,
      uploadedFileCount: options.files?.length || 0,
    };
  };
  return { uploader, calls };
}

async function readChildDriveSyncMetadata(rootDir, folderPath) {
  return JSON.parse(await readFile(join(rootDir, folderPath, "data", "drive-sync.json"), "utf8"));
}

test("the workflow's per-kind Drive sync dispatch covers every document kind a template can reference", () => {
  assert.deepEqual(
    Object.keys(serverLogic.DOCUMENT_DRIVE_SYNC_ACTIONS).sort(),
    Object.keys(workflowLogic.DOCUMENT_TYPE_DEFINITIONS).sort(),
  );
});

test("a failed workflow bundle records one failed root and a retry replaces it", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-drive-"));
  try {
    const { transaction, children } = await completeMultiStepTransaction(rootDir);
    const [purchaseOrder, paymentVoucher, goodsReceipt] = children;

    const first = recordingDriveUploader({ failDrivePaths: ["2026/09/TXN-2026-09-0001 - ทดสอบซิงก์หลายเอกสาร"] });
    const partial = await serverLogic.syncWorkflowTransactionToDrive({
      rootDir,
      transactionNo: transaction.transactionNo,
      driveUploader: first.uploader,
    });

    assert.equal(first.calls.length, 1);
    assert.equal(first.calls[0].drivePath, "2026/09/TXN-2026-09-0001 - ทดสอบซิงก์หลายเอกสาร");
    assert.equal(partial.syncStatus, "sync_failed", "one child failing must not report plain success");
    assert.equal(partial.error, "quota exceeded");
    assert.deepEqual(partial.documents.map((doc) => [doc.documentKind, doc.documentNo, doc.syncStatus]), [
      ["purchase_order", purchaseOrder.documentNo, "sync_failed"],
      ["payment_voucher", paymentVoucher.documentNo, "sync_failed"],
      ["goods_receipt", goodsReceipt.documentNo, "sync_failed"],
    ]);
    const failedEntry = partial.documents[0];
    assert.equal(failedEntry.error, "quota exceeded");
    assert.match(failedEntry.message, /Google Drive/);
    assert.match(failedEntry.message, /quota exceeded/);
    assert.equal(partial.transactionFolder.syncStatus, "sync_failed");
    assert.ok(partial.message.includes(paymentVoucher.documentNo));
    assert.equal(partial.syncedDocumentCount, 0);
    assert.equal(partial.totalDocumentCount, 3);

    const persisted = await serverLogic.getWorkflowTransaction(rootDir, transaction.transactionNo);
    assert.deepEqual(persisted.driveSync, partial, "the per-document result must be persisted on the transaction");
    await assert.rejects(() => readChildDriveSyncMetadata(rootDir, paymentVoucher.folderPath));

    const second = recordingDriveUploader();
    const retried = await serverLogic.syncWorkflowTransactionToDrive({
      rootDir,
      transactionNo: transaction.transactionNo,
      driveUploader: second.uploader,
    });

    assert.equal(second.calls.length, 1);
    assert.equal(second.calls[0].drivePath, "2026/09/TXN-2026-09-0001 - ทดสอบซิงก์หลายเอกสาร");
    assert.equal(retried.syncStatus, "synced");
    assert.equal(retried.error, undefined);
    assert.deepEqual(
      retried.documents.map((doc) => [doc.documentNo, doc.syncStatus]),
      [[purchaseOrder.documentNo, "synced"], [paymentVoucher.documentNo, "synced"], [goodsReceipt.documentNo, "synced"]],
    );
    assert.equal(retried.transactionFolder.syncStatus, "synced");
    assert.equal(retried.driveFolderUrl, retried.transactionFolder.driveFolderUrl, "the transaction's own Drive link stays where the page already reads it");

    const third = recordingDriveUploader();
    const again = await serverLogic.syncWorkflowTransactionToDrive({
      rootDir,
      transactionNo: transaction.transactionNo,
      driveUploader: third.uploader,
    });
    assert.deepEqual(third.calls, [], "once the v2 bundle is in Drive, pressing sync again must not duplicate any file");
    assert.equal(again.syncStatus, "synced");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("a workflow bundle failure names the root folder and retry uploads the bundle", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-drive-"));
  try {
    const { transaction, children } = await completeMultiStepTransaction(rootDir, ["purchase_order", "payment_voucher"]);

    const first = recordingDriveUploader({ failDrivePaths: ["2026/09/TXN-2026-09-0001 - ทดสอบซิงก์หลายเอกสาร"] });
    const partial = await serverLogic.syncWorkflowTransactionToDrive({ rootDir, transactionNo: transaction.transactionNo, driveUploader: first.uploader });
    assert.equal(first.calls.length, 1);
    assert.equal(partial.syncStatus, "sync_failed");
    assert.equal(partial.transactionFolder.syncStatus, "sync_failed");
    assert.ok(partial.message.includes(transaction.transactionNo), "the message must name the transaction folder as what failed");
    assert.ok(partial.documents.every((doc) => doc.syncStatus === "sync_failed"));

    const second = recordingDriveUploader();
    const retried = await serverLogic.syncWorkflowTransactionToDrive({ rootDir, transactionNo: transaction.transactionNo, driveUploader: second.uploader });
    assert.equal(second.calls.length, 1);
    assert.equal(retried.syncStatus, "synced");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("a standalone child sync does not affect the workflow bundle location", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-drive-"));
  try {
    const { transaction, children } = await completeMultiStepTransaction(rootDir);
    const [purchaseOrder, paymentVoucher, goodsReceipt] = children;

    const ownSync = await serverLogic.syncWorkflowDocumentToDrive({
      rootDir,
      documentKind: purchaseOrder.documentKind,
      documentNo: purchaseOrder.documentNo,
      now: () => "2026-09-10T08:00:00.000Z",
      driveUploader: async () => ({
        driveFolderId: "own-po",
        driveFolderUrl: "https://drive.google.com/drive/folders/own-po",
        drivePath: "base/own-po",
        uploadedFileCount: 2,
      }),
    });

    const recorder = recordingDriveUploader();
    const result = await serverLogic.syncWorkflowTransactionToDrive({
      rootDir,
      transactionNo: transaction.transactionNo,
      driveUploader: recorder.uploader,
    });

    assert.equal(recorder.calls.length, 1);
    assert.equal(recorder.calls[0].drivePath, "2026/09/TXN-2026-09-0001 - ทดสอบซิงก์หลายเอกสาร");
    const purchaseOrderEntry = result.documents.find((doc) => doc.documentNo === purchaseOrder.documentNo);
    assert.equal(purchaseOrderEntry.syncStatus, "synced");
    assert.equal(purchaseOrderEntry.syncStatus, "synced");
    assert.equal(purchaseOrderEntry.driveFolderUrl, result.driveFolderUrl);
    assert.deepEqual(await readChildDriveSyncMetadata(rootDir, purchaseOrder.folderPath), ownSync);
    assert.equal(result.syncStatus, "synced");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("syncWorkflowTransactionToDrive bundles every one of the seven document kinds under one root", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-drive-all-"));
  const child = spawnLocalServer(rootDir);
  let serverStopped = false;
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;
    const txn = await buildTransactionWithEveryDocumentKind(rootDir, baseUrl);
    await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });
    await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });
    await stopServer(child);
    serverStopped = true;

    const transaction = await serverLogic.getWorkflowTransaction(rootDir, txn.transactionNo);
    const childDocuments = await serverLogic.findWorkflowChildDocuments(rootDir, txn.transactionNo);
    assert.equal(childDocuments.length, ALL_DOCUMENT_KINDS.length);

    const recorder = recordingDriveUploader({
      onUpload: async () => {},
    });
    const result = await serverLogic.syncWorkflowTransactionToDrive({
      rootDir,
      transactionNo: txn.transactionNo,
      driveUploader: recorder.uploader,
    });

    assert.equal(recorder.calls.length, 1, "all workflow files must use one upload manifest");
    assert.equal(recorder.calls[0].drivePath, `2026/09/${transaction.transactionNo} - ${transaction.title}`);
    assert.equal(recorder.calls[0].layoutVersion, 2);
    assert.ok(recorder.calls[0].files.some((file) => file.relativePath === "99_ชุดรวมเอกสาร_workflow-transaction.pdf"));
    for (const doc of childDocuments) {
      const documentNo = doc.documentNo || doc.requestNo || doc.receiptNo;
      assert.ok(recorder.calls[0].files.some((file) => file.relativePath.startsWith(`${documentNo}__`)), doc.documentKind);
    }

    assert.equal(result.syncStatus, "synced");
    assert.deepEqual(result.documents.map((doc) => doc.documentKind), ALL_DOCUMENT_KINDS, "reported in template step order");
    assert.ok(result.documents.every((doc) => doc.syncStatus === "synced" && doc.documentNo));
    assert.equal(result.transactionFolder.syncStatus, "synced");
    assert.ok(result.documents.every((doc) => doc.driveFolderUrl === result.driveFolderUrl));
  } finally {
    if (!serverStopped) await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("syncing a completed transaction with no Google Drive credentials names every child document in Thai over the real route, without throwing", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-workflow-drive-nocreds-"));
  const child = spawnLocalServer(rootDir);
  try {
    const port = await waitForServerPort(child);
    const baseUrl = `http://localhost:${port}`;
    const txn = await buildTransactionWithEveryDocumentKind(rootDir, baseUrl);
    await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/refresh`, { method: "POST" });
    await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/complete`, {
      method: "POST",
      body: JSON.stringify({ completedBy: "บัญชี" }),
    });

    const result = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}/sync-drive`, { method: "POST" });

    assert.equal(result.syncStatus, "sync_failed");
    assert.equal(result.error, "Google Drive is not configured");
    assert.deepEqual(result.documents.map((doc) => doc.documentKind), ALL_DOCUMENT_KINDS);
    for (const doc of result.documents) {
      assert.equal(doc.syncStatus, "sync_failed", doc.documentKind);
      assert.ok(doc.documentNo, `${doc.documentKind}: must carry its own document number`);
      assert.match(doc.message, /ยังไม่ได้ตั้งค่า Google Drive/, `${doc.documentKind}: must say, in Thai, why it failed`);
      assert.ok(result.message.includes(doc.documentNo), `${doc.documentKind}: the transaction's message must name ${doc.documentNo}`);
    }
    assert.equal(result.transactionFolder.syncStatus, "sync_failed");
    assert.equal(result.syncedDocumentCount, 0);
    assert.doesNotMatch(JSON.stringify(result), /absolutePath|absoluteFolderPath/);
    assert.equal(JSON.stringify(result).includes(rootDir), false, "must not leak the server's filesystem path");

    const detail = await requestJsonOk(baseUrl, `/api/workflow-transactions/${txn.transactionNo}`);
    assert.equal(detail.driveSync.syncStatus, "sync_failed");
    assert.equal(detail.driveSync.documents.length, ALL_DOCUMENT_KINDS.length, "the per-document result must survive a reload");
  } finally {
    await stopServer(child);
    await rm(rootDir, { recursive: true, force: true });
  }
});
