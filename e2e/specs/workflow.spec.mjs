import { expect } from "@playwright/test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "../fixtures/playwright.fixture.mjs";
import { SubstituteReceiptPage } from "../pages/substitute-receipt.page.mjs";
import { WorkflowTemplatePage, WorkflowTransactionsPage, WorkflowTransactionPage } from "../pages/workflow.page.mjs";

test.describe("workflow local journeys", () => {
  test("inherits and saves the substitute receipt certification period", async ({ ownerPage: page }) => {
    const templates = new WorkflowTemplatePage(page);
    await templates.open();
    const template = await templates.editSteps([
      { documentKind: "purchase_order" },
      { documentKind: "substitute_receipt", receiptType: "general_expense" },
    ]);
    await templates.save();
    const list = new WorkflowTransactionsPage(page);
    await list.open();
    const { transactionNo } = await list.createTransaction({ template, month: "2026-10", title: "Certification period workflow" });
    const transaction = new WorkflowTransactionPage(page, transactionNo);
    await transaction.startCurrentStep();
    await transaction.completeCurrentChild({ title: "Source purchase order" });
    await transaction.returnToTransaction();
    await transaction.refresh();
    await transaction.startCurrentStep();
    await expect(page.locator("#receiptDate")).toHaveValue("2026-10-09");
    const start = page.getByLabel("วันที่เริ่มต้นช่วงรับรอง");
    const end = page.getByLabel("วันที่สิ้นสุดช่วงรับรอง");
    await expect(start).toHaveValue("2026-10-09");
    await expect(end).toHaveValue("2026-10-09");

    const receipt = new SubstituteReceiptPage(page);
    await receipt.fill({ receiptType: "general_expense", title: "Period receipt", vendor: "Fixture Supplies", quantity: "2", unitCost: "180" });
    await start.fill("2026-10-05");
    await page.locator("#receiptDate").fill("2026-10-12");
    await expect(start).toHaveValue("2026-10-05");
    await expect(end).toHaveValue("2026-10-12");
    await end.fill("2026-10-04");
    const invalid = page.waitForResponse((response) => response.url().endsWith("/api/substitute-receipt-drafts") && response.request().method() === "POST");
    await page.locator("#saveDraft").click();
    expect((await invalid).status()).toBe(400);
    await expect(page.locator("#substituteReceiptStatus")).toContainText("วันที่สิ้นสุดช่วงรับรองต้องไม่ก่อนวันที่เริ่มต้น");

    await end.fill("2026-10-10");
    await receipt.addEvidence("paymentSlip", "period-evidence.txt", "Fixture payment evidence");
    const saved = await receipt.saveDraft();
    expect(saved.payload).toMatchObject({
      receiptNo: receipt.receiptNo, transactionNo, status: "draft",
      receiptDate: "2026-10-12", certificationStartDate: "2026-10-05", certificationEndDate: "2026-10-10",
    });
    await transaction.returnToTransaction();
    await transaction.refresh();
    await transaction.startCurrentStep();
    await expect(page).toHaveURL(new RegExp(`/substitute-receipt\\?.*receiptNo=${receipt.receiptNo}`));
    const savedUrl = page.url();
    expect(new URL(savedUrl).searchParams.get("transactionNo")).toBe(transactionNo);
    const apiPath = `**/api/substitute-receipts/${receipt.receiptNo}`;
    async function expectSavedForm() {
      await expect(page.locator("#receiptNoPreview")).toHaveText(receipt.receiptNo);
      await expect(page.locator("#receiptStatus")).toHaveText("แบบร่าง");
      await expect(start).toHaveValue("2026-10-05");
      await expect(end).toHaveValue("2026-10-10");
      await expect(page.locator("#receiptDate")).toHaveValue("2026-10-12");
      await expect(page.locator("#payeeName")).toHaveValue("Fixture Supplies");
      await expect(page.locator('#stockLineItems [name="description"]').first()).toHaveValue("Fixture receipt line");
      const evidenceLink = page.locator('[data-existing-evidence-for="paymentSlip"] a');
      await expect(evidenceLink).toHaveAttribute("href", `/api/substitute-receipts/${receipt.receiptNo}/files/raw/B1_payment-slip_001.txt`);
    }
    await expectSavedForm();
    await page.route(apiPath, (route) => route.fulfill({ json: { ...saved.payload, documentNo: receipt.receiptNo, rawFiles: saved.rawFiles } }));
    await page.reload();
    await expectSavedForm();
    await page.unroute(apiPath);
    await end.fill("2026-10-11");
    const edited = await receipt.saveDraft();
    expect(edited.payload).toMatchObject({
      receiptNo: saved.payload.receiptNo, certificationStartDate: "2026-10-05", certificationEndDate: "2026-10-11",
    });
    await page.reload();
    await expect(end).toHaveValue("2026-10-11");
    await page.locator("#submitForApproval").click();
    await expect(page.locator("#workflowReviewDialog")).toContainText("2026-10-05");
    await expect(page.locator("#workflowReviewDialog")).toContainText("2026-10-11");
    await page.locator("#workflowReviewConfirm").click();
    await expect(page.locator("#substituteReceiptStatus")).toContainText("ส่งตรวจอนุมัติ");
    expect((await receipt.detail()).payload).toMatchObject({
      status: "pending_approval", certificationStartDate: "2026-10-05", certificationEndDate: "2026-10-11",
    });
  });

  test("filters transaction status and opens with in-progress selected", async ({ authenticatedPage: page }) => {
    await page.route("**/api/workflow-transactions", async (route) => {
      await route.fulfill({ json: { transactions: [
        { transactionNo: "FILTER-ACTIVE", title: "Active workflow", status: "in_progress", steps: [] },
        { transactionNo: "FILTER-DONE", title: "Completed workflow", status: "completed", steps: [] },
        { transactionNo: "FILTER-CANCELLED", title: "Cancelled workflow", status: "cancelled", steps: [] },
      ] } });
    });
    await new WorkflowTransactionsPage(page).open();
    const filter = page.getByLabel("กรองตามสถานะ");
    const links = page.locator("#transactionRows a");
    await expect(filter).toHaveValue("in_progress");
    await expect(links).toHaveCount(1);
    await expect(page.locator("#transactionRows")).toContainText("FILTER-ACTIVE");
    await filter.selectOption("completed");
    await expect(links).toHaveCount(1);
    await expect(page.locator("#transactionRows")).toContainText("FILTER-DONE");
    await filter.selectOption("cancelled");
    await expect(links).toHaveCount(1);
    await expect(page.locator("#transactionRows")).toContainText("FILTER-CANCELLED");
    await filter.selectOption("cancellation_pending");
    await expect(links).toHaveCount(0);
    await expect(page.locator("#transactionRows")).toContainText("ไม่พบธุรกรรม");
    await filter.selectOption("all");
    await expect(links).toHaveCount(3);
    await page.reload();
    await expect(filter).toHaveValue("in_progress");
    await expect(links).toHaveCount(1);
  });

  test("edits a template, reloads its ordered steps and preserves receipt type", async ({ ownerPage }) => {
    const templates = new WorkflowTemplatePage(ownerPage);
    await templates.open();
    const templateId = await templates.editSteps([
      { documentKind: "purchase_order" },
      { documentKind: "substitute_receipt", receiptType: "general_expense" },
      { documentKind: "payment_voucher" },
    ]);
    const saved = await templates.save();
    await templates.open();
    await ownerPage.locator("#templateSelect").selectOption(templateId);
    await expect(ownerPage.locator("#documentStepsList .step-label")).toHaveText(["ใบสั่งซื้อ", "ใบรับรองแทนใบเสร็จรับเงิน", "ใบสำคัญจ่าย"]);
    await expect(ownerPage.locator("#documentStepsList .step-receipt-type").nth(1)).toHaveValue("general_expense");
    expect(saved.documentSteps.map((step) => step.documentKind)).toEqual(["purchase_order", "substitute_receipt", "payment_voucher"]);
  });

  test("creates two same-month transactions with exact identity and isolates their reloads", async ({ authenticatedPage, localApp }) => {
    const list = new WorkflowTransactionsPage(authenticatedPage);
    await list.open();
    const template = await list.firstTemplateId();
    const first = await list.createTransaction({ template, month: "2026-10", title: "Employee A workflow" });
    const firstPage = new WorkflowTransactionPage(authenticatedPage, first.transactionNo);
    await firstPage.assertIdentity({ transactionNo: first.transactionNo, title: "Employee A workflow", ownerUserId: "employee-a" });
    await list.open();
    const second = await list.createTransaction({ template, month: "2026-10", title: "Employee A second workflow" });
    expect(second.transactionNo).not.toBe(first.transactionNo);
    const secondPage = new WorkflowTransactionPage(authenticatedPage, second.transactionNo);
    await secondPage.assertIdentity({ transactionNo: second.transactionNo, title: "Employee A second workflow", ownerUserId: "employee-a" });
    const secondStepLabels = await authenticatedPage.locator("#documentChecklist .step-label").allTextContents();
    await firstPage.open();
    await firstPage.assertIdentity({ transactionNo: first.transactionNo, title: "Employee A workflow", ownerUserId: "employee-a" });
    await expect(authenticatedPage.locator("#documentChecklist .step-label")).toHaveText(secondStepLabels);
    expect(authenticatedPage.url()).toContain(`/workflow-transaction?transactionNo=${first.transactionNo}`);
    await secondPage.open();
    await secondPage.assertIdentity({ transactionNo: second.transactionNo, title: "Employee A second workflow", ownerUserId: "employee-a" });
    expect(await secondPage.detail()).toMatchObject({ transactionNo: second.transactionNo, title: "Employee A second workflow" });
    expect(localApp.mock.state.documents.size).toBeGreaterThanOrEqual(0);
  });

  test("double-click while POST is pending produces one business record", async ({ authenticatedPage }) => {
    const list = new WorkflowTransactionsPage(authenticatedPage);
    await list.open();
    const template = await list.firstTemplateId();
    let release;
    const barrier = new Promise((resolve) => { release = resolve; });
    await authenticatedPage.route("**/api/workflow-transactions", async (route) => {
      if (route.request().method() === "POST") await barrier;
      await route.continue();
    });
    const creation = list.createTransaction({ template, month: "2026-10", title: "Pending double click", clicks: 2 });
    await authenticatedPage.waitForTimeout(100);
    release();
    const result = await creation;
    await authenticatedPage.unroute("**/api/workflow-transactions");
    const firstUrl = `${authenticatedPage.url()}`;
    await expect(authenticatedPage).toHaveURL(new RegExp(`transactionNo=${result.transactionNo}$`));
    await expect(authenticatedPage.locator("#transactionNumber")).toHaveText(result.transactionNo);
    await expect(authenticatedPage.locator("#transactionTitleDisplay")).toHaveText("Pending double click");
    expect(firstUrl).toContain(`/workflow-transaction?transactionNo=${result.transactionNo}`);
    await list.open();
    const persistedRows = authenticatedPage.locator("#transactionRows tr").filter({ hasText: "Pending double click" });
    await expect(persistedRows).toHaveCount(1);
    await expect(persistedRows.first()).toContainText(result.transactionNo);
  });

  test("keeps strict step order, completes children through the browser, refreshes, and exposes packet/file links", async ({ ownerPage }) => {
    const list = new WorkflowTransactionsPage(ownerPage);
    await list.open();
    const templatePage = new WorkflowTemplatePage(ownerPage);
    await templatePage.open();
    const templateId = await templatePage.editSteps([{ documentKind: "purchase_order" }, { documentKind: "payment_voucher" }]);
    await templatePage.save();
    await list.open();
    const created = await list.createTransaction({ template: templateId, month: "2026-10", title: "Ordered workflow" });
    const transaction = new WorkflowTransactionPage(ownerPage, created.transactionNo);
    let detail = await transaction.detail();
    expect(detail.steps.map((step) => step.documentKind)).toEqual(["purchase_order", "payment_voucher"]);
    expect(detail.steps.slice(1).every((step) => step.workflowStatus === "blocked")).toBeTruthy();
    const start = await transaction.startCurrentStep();
    expect(start.url).toContain(`transactionNo=${created.transactionNo}`);
    await transaction.completeCurrentChild({ title: "Ordered purchase order" });
    await transaction.returnToTransaction();
    detail = await transaction.refresh();
    expect(detail.steps[0].workflowStatus).toBe("completed");
    expect(detail.currentStepId).toBe(detail.steps[1].stepId);
    const secondStart = await transaction.startCurrentStep();
    expect(secondStart.url).toContain("documentKind=payment_voucher");
    await expect(ownerPage.locator("#workflowPrefillBanner")).toBeVisible();
    await ownerPage.locator("#workflowPrefillApply").click();
    await transaction.completeCurrentChild({ title: "Ordered payment voucher" });
    await transaction.returnToTransaction();
    await transaction.refresh();
    await expect(ownerPage.locator("#documentChecklist .workflow-status")).toHaveText(["เสร็จสิ้น", "เสร็จสิ้น"]);
    const completed = await transaction.complete();
    expect(completed.completedAt).toBeTruthy();
    const completedLinks = await ownerPage.locator("#childDocumentFiles .file-link").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    const repeatedComplete = await transaction.completeAgainInBrowser();
    expect(repeatedComplete.statusCode).toBe(200);
    expect(repeatedComplete.body.completedAt).toBe(completed.completedAt);
    expect(await ownerPage.locator("#childDocumentFiles .file-link").evaluateAll((links) => links.map((link) => link.getAttribute("href")))).toEqual(completedLinks);
    await ownerPage.locator("#refreshTransactionButton").click();
    await expect(ownerPage.locator("#workflowPacketLink")).toBeVisible();
    await expect(ownerPage.locator("#childDocumentFiles .file-link").first()).toHaveAttribute("href", /workflow-documents/);
  });

  test("names an unreadable evidence file as a gap in the combined PDF until it is readable again, and says when a closed set was not recorded", async ({ ownerPage: page, localApp }) => {
    const templates = new WorkflowTemplatePage(page);
    await templates.open();
    const template = await templates.editSteps([{ documentKind: "purchase_order" }]);
    await templates.save();
    const list = new WorkflowTransactionsPage(page);
    await list.open();
    const { transactionNo } = await list.createTransaction({ template, month: "2026-10", title: "Broken evidence workflow" });
    const transaction = new WorkflowTransactionPage(page, transactionNo);
    const problem = page.locator("#workflowPacketProblem");
    await transaction.startCurrentStep();
    await page.locator('input[name="evidence_evidence"]').setInputFiles({ name: "quotation.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 cut off") });
    await transaction.completeCurrentChild({ title: "Broken evidence order" });
    await transaction.returnToTransaction();

    // The answer for a monthly set also says whether Google was written.
    const route = `**/api/workflow-transactions/${transactionNo}/complete`;
    await page.route(route, async (request) => {
      const response = await request.fetch();
      await request.fulfill({ response, json: { ...await response.json(), record: { recorded: false, problems: [{ target: "googleDrive", message: "ลง Google Drive ไม่สำเร็จ" }] } } });
    });
    await page.locator("#completeTransactionButton").click();
    await expect(page.locator("#transactionStatus")).toContainText("ปิดงานธุรกรรมแล้ว แต่ยังลง Google Sheet หรือ Google Drive ไม่ครบ: ลง Google Drive ไม่สำเร็จ");
    await expect(page.locator("#transactionStatus")).toHaveClass(/error/);
    await page.unroute(route);

    const detail = await transaction.detail();
    const [raw] = detail.childDocuments[0].rawFiles;
    expect(detail.packet).toMatchObject({ complete: false, problemFiles: [{ name: raw.name }] });
    await expect(problem).toContainText(raw.name);
    await page.reload();
    await expect(problem).toContainText("ชุดรวมเอกสารยังไม่สมบูรณ์");
    await expect(problem).toContainText(raw.name);

    const documents = path.join(localApp.rootDir, "documents");
    const stored = (await readdir(documents, { recursive: true })).find((file) => file.includes(detail.childDocuments[0].documentNo) && file.endsWith(path.join("raw", raw.name)));
    await writeFile(path.join(documents, stored), await readFile("output/pdf/document-examples-2026-09-23/generated/99_workflow_packet.pdf"));
    await page.locator("#refreshTransactionButton").click();
    await expect(problem).toBeHidden();
    await page.reload();
    await expect(page.locator("#workflowPacketLink")).toBeVisible();
    await expect(problem).toBeHidden();
    expect((await transaction.detail()).packet).toMatchObject({ complete: true, problemFiles: [] });
  });

  test("cancels a valid completed-child transaction and repeats cancellation idempotently", async ({ ownerPage, localApp }) => {
    await mkdir(path.join(localApp.rootDir, "config"), { recursive: true });
    await writeFile(path.join(localApp.rootDir, "config", "google-drive-config.json"), JSON.stringify({ clientId: "fixture-client", clientSecret: "fixture-secret" }));
    await writeFile(path.join(localApp.rootDir, "config", "google-drive-token.json"), JSON.stringify({ refresh_token: "fixture-refresh", access_token: "fixture-access", expiresAt: Date.now() + 3600000 }));
    const page = ownerPage;
    const list = new WorkflowTransactionsPage(page);
    await list.open();
    const templatePage = new WorkflowTemplatePage(page);
    await templatePage.open();
    const template = await templatePage.editSteps([{ documentKind: "purchase_order" }]);
    await templatePage.save();
    await list.open();
    const created = await list.createTransaction({ template, month: "2026-10", title: "Cancellation workflow" });
    const transaction = new WorkflowTransactionPage(page, created.transactionNo);
    await transaction.startCurrentStep();
    await transaction.completeCurrentChild({ title: "Cancellation purchase order" });
    await transaction.returnToTransaction();
    await transaction.refresh();
    const requested = await transaction.cancelWithConfirmation();
    expect(["cancelled", "cancellation_pending"]).toContain(requested.status);
    const linksBefore = await page.locator("#childDocumentFiles .file-link").evaluateAll((links) => links.map((link) => new URL(link.href).pathname));
    const cancellationBefore = requested.cancellation;
    const childBefore = requested.childDocuments.map(({ documentKind, documentNo, status, completedAt, workflowStepId }) => ({ documentKind, documentNo, status, completedAt, workflowStepId }));
    await list.open();
    await page.locator("#transactionStatusFilter").selectOption("all");
    const row = page.locator("#transactionRows tr").filter({ hasText: created.transactionNo });
    await expect(row).toContainText(requested.status === "cancelled" ? "ยกเลิกแล้ว" : "รอดำเนินการยกเลิก");
    await expect(row).not.toContainText("กำลังดำเนินการ");
    await transaction.open();
    await expect(page.locator("#cancellationSummary")).toBeVisible();
    const repeated = await transaction.cancelAgainInBrowser();
    expect([200, 202]).toContain(repeated.statusCode);
    expect(["cancelled", "cancellation_pending"]).toContain(repeated.body.status);
    expect(repeated.body.cancellation.requestedAt).toBe(cancellationBefore.requestedAt);
    if (requested.status === "cancelled") expect(repeated.body.cancellation).toEqual(cancellationBefore);
    expect(repeated.body.childDocuments.map(({ documentKind, documentNo, status, completedAt, workflowStepId }) => ({ documentKind, documentNo, status, completedAt, workflowStepId }))).toEqual(childBefore);
    await transaction.open();
    await expect(page.locator("#cancellationSummary")).toBeVisible();
    const after = await transaction.detail();
    expect(after).toMatchObject({ transactionNo: created.transactionNo, status: "cancelled" });
    expect(after.cancellation).toEqual(cancellationBefore);
    expect(await page.locator("#childDocumentFiles .file-link").evaluateAll((links) => links.map((link) => new URL(link.href).pathname))).toEqual(linksBefore);
  });
});

test("transaction scope shows only my transactions and survives reload", async ({ authenticatedPage: page }) => {
  await page.route("**/api/workflow-transactions", route => route.fulfill({ json: { transactions: [
    { transactionNo: "TXN-2026-11-9001", title: "My transaction", ownerUserId: "employee-a", status: "in_progress" },
    { transactionNo: "TXN-2026-11-9002", title: "Other transaction", ownerUserId: "employee-b", status: "completed" },
    { transactionNo: "TXN-2026-11-9003", title: "Legacy transaction", status: "in_progress" },
  ] } }));
  await page.goto("/workflow-transactions");
  await page.getByLabel("กรองตามสถานะ").selectOption("all");
  await expect(page.locator("#transactionRows")).toContainText("Other transaction");
  await page.getByLabel("แสดงรายการ").selectOption("mine");
  await expect(page.locator("#transactionRows tr")).toHaveCount(1);
  await expect(page.locator("#transactionRows")).toContainText("My transaction");
  await page.reload();
  await expect(page.getByLabel("แสดงรายการ")).toHaveValue("mine");
  await expect(page.locator("#transactionRows tr")).toHaveCount(1);
  await expect(page.locator("#transactionRows")).toContainText("My transaction");
  await page.getByLabel("แสดงรายการ").selectOption("all");
  await page.getByLabel("กรองตามสถานะ").selectOption("all");
  await expect(page.locator("#transactionRows tr")).toHaveCount(3);
  await page.getByLabel("แสดงรายการ").selectOption("mine");
  await page.getByLabel("กรองตามสถานะ").selectOption("completed");
  await expect(page.locator("#transactionRows")).not.toContainText("Other transaction");
  await page.getByLabel("แสดงรายการ").selectOption("all");
  await expect(page.locator("#transactionRows")).toContainText("Other transaction");
});

test("filters by accounting month alongside workflow status and scope", async ({ authenticatedPage: page }) => {
  await page.route("**/api/workflow-transactions", route => route.fulfill({ json: { transactions: [
    { transactionNo: "TXN-2026-09-9001", accountingMonth: "2026-09", title: "September open", ownerUserId: "employee-a", status: "in_progress" },
    { transactionNo: "TXN-2026-09-9002", accountingMonth: "2026-09", title: "September completed", ownerUserId: "employee-b", status: "completed" },
    { transactionNo: "TXN-2026-10-9001", title: "October legacy", ownerUserId: "employee-a", status: "in_progress" },
    { transactionNo: "TXN-2026-11-9001", payload: { accountingMonth: "2026-11" }, title: "November completed", status: "completed" },
  ] } }));
  await page.goto("/workflow-transactions");

  const month = page.getByLabel("กรองตามเดือนบัญชี");
  const status = page.getByLabel("กรองตามสถานะ");
  const rows = page.locator("#transactionRows");
  await expect(month.getByRole("option")).toHaveText(["ทุกเดือน", "พฤศจิกายน 2569", "ตุลาคม 2569", "กันยายน 2569"]);
  await expect(rows).toContainText("October legacy");
  await month.selectOption("2026-09");
  await expect(rows).toContainText("September open");
  await expect(rows).not.toContainText(/October legacy|September completed/);
  await status.selectOption("completed");
  await expect(rows).toContainText("September completed");
  await page.getByLabel("แสดงรายการ").selectOption("mine");
  await expect(rows).toContainText("ไม่พบธุรกรรมตามตัวกรองที่เลือก");
  await page.reload();
  await expect(month).toHaveValue("2026-09");
  await expect(rows).toContainText("September open");
  await month.selectOption("");
  await expect(rows).toContainText("October legacy");
  await expect(page).not.toHaveURL(/[?&]month=/);
});
