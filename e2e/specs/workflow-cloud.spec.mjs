import { expect } from "@playwright/test";
import { test } from "../fixtures/playwright.fixture.mjs";
import { WorkflowTransactionsPage, WorkflowTransactionPage } from "../pages/workflow.page.mjs";
import { WorkflowDocumentPage } from "../pages/workflow-document.page.mjs";
import { ExpenseRequestPage } from "../pages/expense-request.page.mjs";
import { checkCompletedStockCostVoucher, checkStockCostPaymentVoucher } from "../pages/stock-cost-payment-voucher.flow.mjs";
import { configureSigning, REVIEWER } from "../fixtures/signing.fixture.mjs";
import { createTestSession } from "../fixtures/auth.fixture.mjs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pdfText } from "../fixtures/pdf-text.mjs";

const require = createRequire(import.meta.url);
const { canonicalHash, stableSourceKey } = require("../../forms/data-backend.logic.js");
const workflowLogic = require("../../forms/workflow.logic.js");


async function openCloudWorkflow(page, transactionNo) {
  const openingRefresh = page.waitForResponse((response) => response.url().endsWith(`/api/workflow-transactions/${encodeURIComponent(transactionNo)}/refresh`) && response.request().method() === "POST");
  await page.goto(`/workflow-transaction?transactionNo=${encodeURIComponent(transactionNo)}`);
  await expect(page.locator("#transactionNumber")).toHaveText(transactionNo);
  await openingRefresh;
}

test.describe("workflow cloud runtime mocked", () => {
  test("starts a payment workflow from a template saved in Supabase", async ({ browser, cloudRuntime }) => {
    const ownerToken = createTestSession({
      ...cloudRuntime.users.owner,
      secret: "e2e-test-session-secret-012345678901234567890123",
    });
    const context = await browser.newContext({ baseURL: cloudRuntime.baseUrl });
    await context.addCookies([{ name: "sweet_house_session", value: ownerToken, url: cloudRuntime.baseUrl }]);
    try {
      const page = await context.newPage();
      const templateId = "cloud-shopee-cost-template";
      const name = "ชำระค่าสต๊อกเดิมจากยอดขาย Shopee";
      const saved = await page.request.post("/api/workflow-templates", {
        data: { templateId, name, documentSteps: [{ documentKind: "payment_voucher" }] },
      });
      expect(saved.ok()).toBeTruthy();

      const list = new WorkflowTransactionsPage(page);
      await list.open();
      await expect(page.locator("#startTemplateSelect").getByRole("option", { name, exact: true })).toBeAttached();
      const title = "ชำระต้นทุนรอบ Shopee";
      const transaction = await list.createTransaction({ template: templateId, month: "2026-09", title });
      await openCloudWorkflow(page, transaction.transactionNo);
      await expect(page.locator("#transactionTemplateName")).toHaveText(name);
      const detail = await new WorkflowTransactionPage(page, transaction.transactionNo).assertIdentity({
        transactionNo: transaction.transactionNo, title,
      });
      expect(detail.steps.map(step => step.documentKind)).toEqual(["payment_voucher"]);

      const missing = await page.request.post("/api/workflow-transactions", {
        data: { templateId: "unknown-cloud-template", accountingMonth: "2026-09", title },
      });
      expect(missing.status()).toBe(400);
      expect(await missing.json()).toMatchObject({ error: "ไม่พบ template ที่ระบุ" });
    } finally {
      await context.close();
    }
  });

  test("submitted voucher retains its evidence metadata in Supabase", async ({ browser, cloudRuntime }) => {
    const context = await browser.newContext({ baseURL: cloudRuntime.baseUrl });
    await context.addCookies([{ name: "sweet_house_session", value: cloudRuntime.sessionToken, url: cloudRuntime.baseUrl }]);
    try {
      const page = await context.newPage();
      const voucher = new WorkflowDocumentPage(page, "payment_voucher");
      await voucher.open();
      await voucher.fill({ title: "Cloud voucher", purpose: "Payment", vendor: "Fixture Supplies", beforeVat: "800", vatMode: "manual", vatAmount: "0", withholdingTax: "0" });
      await voucher.save();
      await page.locator('[name=evidence_evidence]').setInputFiles({
        name: "slip.png", mimeType: "image/png",
        buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAF0lEQVR4nGNkYPjPQAgwEVQxqmgAggAAzeIBF5UyoZcAAAAASUVORK5CYII=", "base64"),
      });
      await page.locator("#submitWorkflowDocument").click();
      await page.locator("#workflowReviewConfirm").click();
      await expect(page.locator("#workflowDocumentStatus")).toContainText("ตรวจอนุมัติแล้ว");
      const record = cloudRuntime.cloudState.documents.get(`document:payment_voucher:${voucher.documentNo}`);
      expect(record.payload.evidenceFiles.evidence).toMatchObject([{ originalName: "slip.png", storedName: "evidence_001.png" }]);
      await voucher.reload();
      await expect(page.locator("#existingEvidenceFiles")).toContainText("evidence_001.png");
      await expect(page.locator("#documentStatusPreview")).toHaveText("รอตรวจอนุมัติ");
    } finally { await context.close(); }
  });

  test("transaction list derives completed steps when the Supabase parent status is stale", async ({ browser, cloudRuntime }) => {
    const secret = "e2e-test-session-secret-012345678901234567890123";
    const ownerToken = createTestSession({ ...cloudRuntime.users.owner, secret });
    const context = await browser.newContext({ baseURL: cloudRuntime.baseUrl });
    await context.addCookies([{ name: "sweet_house_session", value: ownerToken, url: cloudRuntime.baseUrl }]);
    const page = await context.newPage();
    const template = {
      templateId: "stale-completed-list-test",
      name: "Stale completed list test",
      description: "E2E fixture",
      active: true,
      syncGoogleDrive: false,
      documentSteps: [{ stepId: "step-001", documentKind: "payment_voucher" }],
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    };
    const transaction = workflowLogic.buildWorkflowTransactionPayload({
      accountingMonth: "2026-11",
      title: "Stale completed transaction",
      ownerUserId: "owner-1",
      sequence: "9997",
      template,
    }, { now: () => "2026-11-18T00:00:00.000Z" });
    const parentKey = stableSourceKey("document", `workflow_transaction:${transaction.transactionNo}`);
    cloudRuntime.cloudState.documents.set(parentKey, {
      source_key: parentKey,
      document_kind: "workflow_transaction",
      document_no: transaction.transactionNo,
      owner_user_id: "owner-1",
      status: "in_progress",
      accounting_month: transaction.accountingMonth,
      folder_path: transaction.folderPath,
      payload: transaction,
      source_hash: canonicalHash(transaction),
      created_at: transaction.createdAt,
      updated_at: transaction.updatedAt,
    });
    const child = {
      documentKind: "payment_voucher",
      documentNo: "PV-2026-11-9997",
      transactionNo: transaction.transactionNo,
      workflowStepId: "step-001",
      status: "completed",
    };
    const childKey = stableSourceKey("document", `${child.documentKind}:${child.documentNo}`);
    cloudRuntime.cloudState.documents.set(childKey, {
      source_key: childKey,
      document_kind: child.documentKind,
      document_no: child.documentNo,
      owner_user_id: "owner-1",
      status: child.status,
      accounting_month: transaction.accountingMonth,
      folder_path: `${transaction.folderPath}/payment-vouchers/${child.documentNo}`,
      payload: child,
      source_hash: canonicalHash(child),
      created_at: transaction.createdAt,
      updated_at: transaction.updatedAt,
    });

    const list = new WorkflowTransactionsPage(page);
    await list.open();
    await page.locator("#transactionStatusFilter").selectOption("all");
    const row = page.locator("#transactionRows tr").filter({ hasText: transaction.transactionNo });
    await expect(row).toContainText("เสร็จสมบูรณ์");
    await expect(row).not.toContainText("กำลังดำเนินการ");
    await context.close();
  });

  test("cancelled workflow status survives a fresh app instance and appears in the transaction list", async ({ browser, cloudRuntime }) => {
    const secret = "e2e-test-session-secret-012345678901234567890123";
    const ownerToken = createTestSession({ ...cloudRuntime.users.owner, secret });
    const openAsOwner = async (runtime) => {
      const context = await browser.newContext({ baseURL: runtime.baseUrl });
      await context.addCookies([{ name: "sweet_house_session", value: ownerToken, url: runtime.baseUrl }]);
      return { context, page: await context.newPage() };
    };
    const first = await openAsOwner(cloudRuntime);
    const templateId = "cloud-cancel-persistence-test";
    const template = {
      templateId,
      name: "Cloud cancel persistence test",
      description: "E2E fixture",
      active: true,
      syncGoogleDrive: false,
      documentSteps: [{ stepId: "step-001", documentKind: "payment_voucher" }],
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    };
    const transaction = workflowLogic.buildWorkflowTransactionPayload({
      accountingMonth: "2026-11",
      title: "Cloud cancellation persistence",
      ownerUserId: "owner-1",
      sequence: "9998",
      template,
    }, { now: () => "2026-11-18T00:00:00.000Z" });
    const sourceKey = stableSourceKey("document", `workflow_transaction:${transaction.transactionNo}`);
    cloudRuntime.cloudState.documents.set(sourceKey, {
      source_key: sourceKey,
      document_kind: "workflow_transaction",
      document_no: transaction.transactionNo,
      owner_user_id: "owner-1",
      status: transaction.status,
      accounting_month: transaction.accountingMonth,
      folder_path: transaction.folderPath,
      payload: transaction,
      source_hash: canonicalHash(transaction),
      created_at: transaction.createdAt,
      updated_at: transaction.updatedAt,
    });

    const detail = new WorkflowTransactionPage(first.page, transaction.transactionNo);
    const openingRefresh = first.page.waitForResponse((response) => response.url().endsWith(`/api/workflow-transactions/${transaction.transactionNo}/refresh`) && response.request().method() === "POST");
    await first.page.goto(`/workflow-transaction?transactionNo=${encodeURIComponent(transaction.transactionNo)}`);
    await expect(first.page.locator("#transactionNumber")).toHaveText(transaction.transactionNo);
    await openingRefresh;
    const cancelResponse = await detail.cancelWithConfirmationResponse();
    expect([200, 202]).toContain(cancelResponse.statusCode);
    expect(["cancelled", "cancellation_pending"]).toContain(cancelResponse.body.status);
    expect(cloudRuntime.cloudState.documents.get(sourceKey)?.payload?.status).toBe(cancelResponse.body.status);
    await first.context.close();

    const restarted = await cloudRuntime.restartApp();
    const reopened = await openAsOwner(restarted);
    const list = new WorkflowTransactionsPage(reopened.page);
    await list.open();
    await reopened.page.locator("#transactionStatusFilter").selectOption("all");
    const row = reopened.page.locator("#transactionRows tr").filter({ hasText: transaction.transactionNo });
    const displayedStatus = cancelResponse.body.status === "cancelled" ? "ยกเลิกแล้ว" : "รอดำเนินการยกเลิก";
    await expect(row).toContainText(displayedStatus);
    await expect(row).not.toContainText("กำลังดำเนินการ");
    await row.getByRole("link", { name: "เปิดธุรกรรม" }).click();
    await expect(reopened.page.locator("#workflowProgress")).toContainText(displayedStatus);
    await expect(reopened.page.locator("#cancellationSummary")).toBeVisible();
    expect(await new WorkflowTransactionPage(reopened.page, transaction.transactionNo).detail()).toMatchObject({ status: cancelResponse.body.status });
    await reopened.context.close();
    await restarted.stop();
  });

  test("closed workflow status survives a fresh app instance and page reload", async ({ browser, cloudRuntime }) => {
    const secret = "e2e-test-session-secret-012345678901234567890123";
    const ownerToken = createTestSession({ ...cloudRuntime.users.owner, secret });
    const openAsOwner = async (runtime) => {
      const context = await browser.newContext({ baseURL: runtime.baseUrl });
      await context.addCookies([{ name: "sweet_house_session", value: ownerToken, url: runtime.baseUrl }]);
      return { context, page: await context.newPage() };
    };
    const first = await openAsOwner(cloudRuntime);
    const templateId = "cloud-close-persistence-test";
    const template = {
      templateId,
      name: "Cloud close persistence test",
      description: "E2E fixture",
      active: true,
      syncGoogleDrive: false,
      documentSteps: [{ stepId: "step-001", documentKind: "payment_voucher" }],
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    };
    const transaction = workflowLogic.buildWorkflowTransactionPayload({
      accountingMonth: "2026-11",
      title: "Cloud close persistence",
      ownerUserId: "owner-1",
      sequence: "9999",
      template,
    }, { now: () => "2026-11-18T00:00:00.000Z" });
    const sourceKey = stableSourceKey("document", `workflow_transaction:${transaction.transactionNo}`);
    cloudRuntime.cloudState.documents.set(sourceKey, {
      source_key: sourceKey,
      document_kind: "workflow_transaction",
      document_no: transaction.transactionNo,
      owner_user_id: "owner-1",
      status: transaction.status,
      accounting_month: transaction.accountingMonth,
      folder_path: transaction.folderPath,
      payload: transaction,
      source_hash: canonicalHash(transaction),
      created_at: transaction.createdAt,
      updated_at: transaction.updatedAt,
    });
    const workflow = new WorkflowTransactionPage(first.page, transaction.transactionNo);
    const openingRefresh = first.page.waitForResponse((response) => response.url().endsWith(`/api/workflow-transactions/${transaction.transactionNo}/refresh`) && response.request().method() === "POST");
    await first.page.goto(`/workflow-transaction?transactionNo=${encodeURIComponent(transaction.transactionNo)}`);
    await expect(first.page.locator("#transactionNumber")).toHaveText(transaction.transactionNo);
    await openingRefresh;
    await workflow.startCurrentStep();
    await workflow.completeCurrentChild({ title: "Cloud closed voucher" });
    const returnRefresh = first.page.waitForResponse((response) => response.url().endsWith(`/api/workflow-transactions/${transaction.transactionNo}/refresh`) && response.request().method() === "POST");
    await workflow.returnToTransaction();
    await returnRefresh;
    await workflow.refresh();
    const closeResponse = first.page.waitForResponse((response) => response.url().endsWith(`/api/workflow-transactions/${transaction.transactionNo}/complete`) && response.request().method() === "POST");
    await first.page.locator("#completeTransactionButton").click();
    const response = await closeResponse;
    expect(response.ok()).toBeTruthy();
    const closed = await response.json();
    await expect(first.page.locator("#transactionStatus")).toContainText("ปิดงานธุรกรรมเรียบร้อยแล้ว");
    expect(closed.status).toBe("completed");
    expect(closed.completedAt).toBeTruthy();
    expect(cloudRuntime.cloudState.documents.get(sourceKey)?.payload?.completedAt).toBeTruthy();
    expect(cloudRuntime.cloudState.documents.get(sourceKey)?.status).toBe("completed");
    // Simulate a workflow whose financial entry was synced by a prior instance.
    const saved = cloudRuntime.cloudState.documents.get(sourceKey);
    const spreadsheetUrl = "https://docs.google.com/spreadsheets/d/cloud-sheet/edit";
    const payload = { ...saved.payload, sheetSync: {
      syncStatus: "synced", sourceKey: `workflow_transaction:${transaction.transactionNo}`,
      sourceDocumentKind: "expense_request", sourceDocumentNo: "REQ-2026-11-9999",
      spreadsheetId: "cloud-sheet", spreadsheetUrl, sheetName: transaction.accountingMonth,
      rowNumber: 4, syncedAt: closed.completedAt, updatedAt: closed.completedAt,
    } };
    cloudRuntime.cloudState.documents.set(sourceKey, { ...saved, payload, source_hash: canonicalHash(payload) });
    await openCloudWorkflow(first.page, transaction.transactionNo);
    await expect(first.page.locator("#sheetSyncStatus")).toContainText("REQ-2026-11-9999");
    // This isolated runtime has no Google credentials. Its failed Drive result
    // must survive reopening just as a successful upload does.
    await first.page.locator("#syncDriveButton").click();
    await expect(first.page.locator("#driveSyncStatus")).toContainText("ซิงก์ Google Drive ไม่สำเร็จ");
    const driveStatus = await first.page.locator("#driveSyncStatus").innerText();
    await openCloudWorkflow(first.page, transaction.transactionNo);
    await expect(first.page.locator("#driveSyncStatus")).toHaveText(driveStatus);
    await expect(first.page.locator("#sheetSyncStatus")).toContainText("REQ-2026-11-9999");
    await expect(first.page.locator("#sheetSyncLink")).toHaveAttribute("href", spreadsheetUrl);

    cloudRuntime.cloudState.driveCredentials = {
      "google-drive-config": { clientId: "fixture", clientSecret: "fixture", driveBasePath: "workflow" },
      "google-drive-token": { access_token: "fixture", refresh_token: "fixture", expiresAt: Date.now() + 3600000 },
    };
    await first.page.locator("#syncDriveButton").click();
    await expect(first.page.locator("#driveSyncStatus")).toHaveText("ซิงก์ Google Drive สำเร็จแล้ว");
    const driveLink = first.page.locator("#workflowDriveFolderLink");
    await expect(driveLink).toHaveAttribute("href", /^https:\/\/drive\.google\.com\/drive\/folders\/fixture-folder-/);
    const createdFolders = cloudRuntime.mock.requests.filter(r => r.provider === "google" && r.method === "POST" && r.path === "/drive/v3/files");
    expect(createdFolders.map(r => JSON.parse(r.body).name).slice(0,5))
      .toEqual(["workflow", "2569", "02 รายจ่าย", "เอกสารจากเว็บ", "11"]);
    const driveUrl = await driveLink.getAttribute("href");
    await first.context.close();

    const restarted = await cloudRuntime.restartApp();
    const reopened = await openAsOwner(restarted);
    const reloaded = new WorkflowTransactionPage(reopened.page, transaction.transactionNo);
    const list = new WorkflowTransactionsPage(reopened.page);
    await list.open();
    await reopened.page.locator("#transactionStatusFilter").selectOption("all");
    const row = reopened.page.locator("#transactionRows tr").filter({ hasText: "Cloud close persistence" });
    await expect(row).toContainText("เสร็จสมบูรณ์");
    await expect(row).not.toContainText("กำลังดำเนินการ");
    await row.getByRole("link", { name: "เปิดธุรกรรม" }).click();
    await expect(reopened.page.locator("#completeTransactionButton")).toHaveText("ปิดงานธุรกรรมแล้ว");
    expect(await reloaded.detail()).toMatchObject({ status: "completed", completedAt: closed.completedAt });
    await openCloudWorkflow(reopened.page, transaction.transactionNo);
    await expect(reopened.page.locator("#driveSyncStatus")).toHaveText("ซิงก์ Google Drive สำเร็จแล้ว");
    await expect(reopened.page.locator("#workflowDriveFolderLink")).toHaveAttribute("href", driveUrl);
    await expect(reopened.page.locator("#sheetSyncLink")).toHaveAttribute("href", spreadsheetUrl);
    await reopened.context.close();
    await restarted.stop();
  });

  test("reuses a durable allocation after save failure, allocates a new key, and materializes after restart", async ({ browser, cloudRuntime }) => {
    const pageContext = async (baseUrl, user) => {
      const context = await browser.newContext({ baseURL: baseUrl });
      await context.addCookies([{ name: "sweet_house_session", value: user, url: baseUrl }]);
      return { context, page: await context.newPage() };
    };
    const key = "cloud-workflow-retry-key";
    const token = cloudRuntime.sessionToken;
    const first = await pageContext(cloudRuntime.baseUrl, token);
    const list = new WorkflowTransactionsPage(first.page);
    await list.open();
    const templateId = await list.firstTemplateId();
    cloudRuntime.mock.scriptResponse({ method: "POST", endpoint: "/rest/v1/documents", type: "drop-after-persist" });
    const failed = await list.createTransaction({ template: templateId, month: "2026-10", title: "Cloud durable retry", idempotencyKey: key, expectFailure: true });
    expect(failed.status).toBeGreaterThanOrEqual(400);
    const reservation = cloudRuntime.cloudState.reservations.get(key);
    expect(reservation?.transactionNo).toBeTruthy();
    const retried = await list.createTransaction({ template: templateId, month: "2026-10", title: "Cloud durable retry", idempotencyKey: key });
    expect(retried.transactionNo).toBe(reservation.transactionNo);
    expect(retried.url).toBe(`${cloudRuntime.baseUrl}workflow-transaction?transactionNo=${reservation.transactionNo}`);
    const retryPage = new WorkflowTransactionPage(first.page, retried.transactionNo);
    await openCloudWorkflow(first.page, retried.transactionNo);
    await retryPage.assertIdentity({ transactionNo: retried.transactionNo, title: "Cloud durable retry" });
    await list.open();
    const newKey = await list.createTransaction({ template: templateId, month: "2026-10", title: "Cloud second transaction", idempotencyKey: "cloud-workflow-new-key" });
    expect(newKey.transactionNo).not.toBe(retried.transactionNo);
    expect(cloudRuntime.cloudState.documents.has(`document:workflow_transaction:${retried.transactionNo}`)).toBeTruthy();
    expect(cloudRuntime.cloudState.documents.has(`document:workflow_transaction:${newKey.transactionNo}`)).toBeTruthy();
    await first.context.close();

    const restarted = await cloudRuntime.restartApp();
    const second = await pageContext(restarted.baseUrl, restarted.sessionToken);
    const detail = new WorkflowTransactionPage(second.page, retried.transactionNo);
    await openCloudWorkflow(second.page, retried.transactionNo);
    await detail.assertIdentity({ transactionNo: retried.transactionNo, title: "Cloud durable retry" });
    expect((await detail.detail()).folderPath).toContain(`/${retried.transactionNo}_`);

    const concurrentContext = await pageContext(restarted.baseUrl, restarted.sessionToken);
    const concurrentList = new WorkflowTransactionsPage(concurrentContext.page);
    await concurrentList.open();
    const secondList = new WorkflowTransactionsPage(second.page);
    await secondList.open();
    const [concurrent, concurrentB] = await Promise.all([
      concurrentList.createTransaction({ template: await concurrentList.firstTemplateId(), month: "2026-10", title: "Concurrent A", idempotencyKey: "concurrent-a" }),
      secondList.createTransaction({ template: await secondList.firstTemplateId(), month: "2026-10", title: "Concurrent B", idempotencyKey: "concurrent-b" }),
    ]);
    expect(concurrent.transactionNo).not.toBe(concurrentB.transactionNo);
    expect(cloudRuntime.cloudState.reservations.size).toBeGreaterThanOrEqual(4);
    await expect(concurrentContext.page).toHaveURL(new RegExp(`transactionNo=${concurrent.transactionNo}$`));
    await expect(second.page).toHaveURL(new RegExp(`transactionNo=${concurrentB.transactionNo}$`));
    await concurrentContext.context.close();
    await second.context.close();
    await restarted.stop();
  });
});

test("the names, the account and the review are kept in Supabase, and the full number is not shown to others", async ({ browser, cloudRuntime }) => {
  test.setTimeout(150000);
  const pageOf = async (persona) => {
    const context = await browser.newContext({ baseURL: cloudRuntime.baseUrl });
    await context.addCookies([{ name: "sweet_house_session", value: createTestSession({ ...cloudRuntime.users[persona], secret: "e2e-test-session-secret-012345678901234567890123" }), url: cloudRuntime.baseUrl }]);
    return context.newPage();
  };
  const owner = await pageOf("owner");
  await configureSigning(owner, cloudRuntime.baseUrl);
  const request = new ExpenseRequestPage(owner);
  await request.open();
  await request.fill({ title: "Cloud signing", purpose: "Signing", vendor: "Fixture Supplies", beforeVat: "100" });
  await owner.locator("#requesterName").fill("Owner");
  await request.addEvidence("receipt", "cloud.pdf", "%PDF-1.4 cloud");
  await request.saveDraft();
  await request.submit();
  const stored = () => cloudRuntime.cloudState.documents.get(`document:expense_request:${request.requestNo}`).payload;
  expect(stored().signers.reviewer).toEqual({ userId: "accounting-1", name: REVIEWER.name, position: REVIEWER.position });
  expect(stored().requesterAccount).toMatchObject({ userId: "owner-1", last4: "1234" });
  expect(stored().submittedAt).toBeTruthy();

  const accounting = await pageOf("accounting");
  await accounting.goto(`/expense-request?requestNo=${request.requestNo}`);
  await accounting.getByRole("button", { name: "ตรวจแล้ว" }).click();
  await expect(accounting.locator("#signerStatus")).toContainText("· ตรวจแล้ว ");
  await accounting.reload();
  await expect(accounting.locator("#signerStatus")).toContainText("· ตรวจแล้ว ");
  await expect(accounting.locator("#signerAccount")).toContainText("0000001234");
  const { reviewedAt } = stored().signers.reviewer;
  expect(reviewedAt).toBeTruthy();

  // Saved without a change it is the same submission. A changed one is sent and reviewed again.
  const sentAt = stored().submittedAt;
  const save = async (title) => {
    await request.open();
    await expect(owner.locator("#saveStatus")).toContainText("โหลดใบเบิกจ่ายแล้ว");
    await owner.locator("#requestTitle").fill(title);
    const saved = owner.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/api/expense-requests"));
    await owner.locator("#saveDraft").click();
    expect((await saved).ok()).toBe(true);
  };
  await save("Cloud signing");
  expect(stored()).toMatchObject({ submittedAt: sentAt, signers: { reviewer: { reviewedAt } } });
  await save("Cloud signing changed");
  expect(stored().submittedAt > sentAt).toBe(true);
  expect(stored().signers.reviewer.reviewedAt).toBeUndefined();
  expect(stored().statusHistory.map((entry) => [entry.note, entry.previousSubmittedAt])).toEqual([["submitted", undefined], ["resubmitted", sentAt]]);
  await accounting.reload();
  await expect(accounting.locator("#requestTitle")).toHaveValue("Cloud signing changed");
  await accounting.getByRole("button", { name: "ตรวจแล้ว" }).click();
  await expect(accounting.locator("#signerStatus")).toContainText("· ตรวจแล้ว ");

  await request.approve();
  expect(stored()).toMatchObject({ signers: { reviewer: { name: REVIEWER.name, reviewedAt: expect.any(String) } }, requesterAccount: { last4: "1234" } });
  const text = pdfText(await (await owner.request.get((await request.detail()).pdfFiles[0].url)).body());
  for (const part of [REVIEWER.name, REVIEWER.position, "ลงท้าย 1234"]) expect(text).toContain(part);
  expect(text).not.toContain("0000001234");

  const employee = await pageOf("employeeA");
  const lists = await Promise.all(["/api/expense-requests", `/api/expense-requests/${request.requestNo}`].map(async (path) => (await employee.request.get(path)).text()));
  for (const body of lists) expect(body).not.toContain("0000001234");
  for (const page of [owner, accounting, employee]) await page.context().close();
});

test("stock cost voucher retains signed payment evidence in Supabase", async ({ browser, cloudRuntime }) => {
  const ownerToken = createTestSession({
    ...cloudRuntime.users.owner,
    secret: "e2e-test-session-secret-012345678901234567890123",
  });
  const context = await browser.newContext({ baseURL: cloudRuntime.baseUrl });
  await context.addCookies([{ name: "sweet_house_session", value: ownerToken, url: cloudRuntime.baseUrl }]);
  let documentNo;
  try {
    documentNo = await checkStockCostPaymentVoucher(await context.newPage());
  } finally {
    await context.close();
  }

  const restarted = await cloudRuntime.restartApp();
  const reopened = await browser.newContext({ baseURL: restarted.baseUrl });
  try {
    await reopened.addCookies([{ name: "sweet_house_session", value: ownerToken, url: restarted.baseUrl }]);
    const page = await reopened.newPage();
    await new WorkflowDocumentPage(page, "payment_voucher", documentNo).open();
    await checkCompletedStockCostVoucher(page);
  } finally {
    await reopened.close();
    await restarted.stop();
  }
});

test("completed payment voucher keeps late slip and fresh PDF across restart",async({browser,cloudRuntime})=>{
  const token=createTestSession({...cloudRuntime.users.owner,secret:"e2e-test-session-secret-012345678901234567890123"});
  const open=async app=>{
    const ctx=await browser.newContext({baseURL:app.baseUrl});
    await ctx.addCookies([{name:"sweet_house_session",value:token,url:app.baseUrl}]);
    return ctx.newPage();
  };
  const page=await open(cloudRuntime);
  const voucher=new WorkflowDocumentPage(page,"payment_voucher");
  try {
    await voucher.open();
    await voucher.fill({title:"Reimbursement",purpose:"Office",vendor:"Owner",beforeVat:"800",vatMode:"manual",vatAmount:"0",withholdingTax:"0"});
    await voucher.save();
    await voucher.submit();
    await voucher.reload();
    await page.locator("#approveWorkflowDocument").click();
    await page.locator("#workflowReviewConfirm").click();
    await expect(page.locator("#documentStatusPreview")).toHaveText("อนุมัติแล้ว");
    await page.locator("#completeWorkflowDocument").click();
    await expect(page.locator("#documentStatusPreview")).toHaveText("เสร็จสิ้น");
    await voucher.reload();
    await page.locator("#slipDate").fill("2026-01-02");
    await page.locator("#slipAmount").fill("800");
    await page.locator("#slipRef").fill("bank-42");
    await page.locator("#slipFile").setInputFiles({name:"proof.png",mimeType:"image/png",
      buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64")});
    await page.locator("#attachSlip").click();
    await expect(page.locator("#slipInfo")).toContainText("bank-42",{timeout:10000});
  } finally {await page.context().close()}
  const restarted=await cloudRuntime.restartApp();
  const next=await open(restarted);
  try {
    const saved=new WorkflowDocumentPage(next,"payment_voucher",voucher.documentNo);
    await saved.open();
    await next.reload();
    await expect(next.locator("#slipInfo")).toContainText("bank-42");
    await expect(next.locator("#existingEvidenceFiles a")).toHaveText("transferSlip_001.png");
    await expect(next.locator("#title")).toHaveValue("Reimbursement");
    // Only the voucher of a monthly set is dated by its slip.
    await expect(next.locator("#documentDate")).toHaveValue("2026-10-09");
    await expect(next.locator("#setDateHint")).toBeHidden();
    await expect(next.locator("#documentStatusPreview")).toHaveText("เสร็จสิ้น");
    const detail=await saved.detail();
    expect(detail.pdfFiles).toHaveLength(2);
    expect(detail.transferProof.amount).toBe("800.00");
    expect(detail.documentNo).toBe(voucher.documentNo);
  } finally {await next.context().close();await restarted.stop()}
});

test("expense MCP runs the whole loop, approves only the reviewed version and survives a restart",async({browser,cloudRuntime})=>{
  test.setTimeout(120000);
  const {cloudState}=cloudRuntime;
  const token=createTestSession({...cloudRuntime.users.owner,secret:"e2e-test-session-secret-012345678901234567890123"});
  const open=async app=>{
    const ctx=await browser.newContext({baseURL:app.baseUrl});
    await ctx.addCookies([{name:"sweet_house_session",value:token,url:app.baseUrl}]);
    return ctx.newPage();
  };
  const page=await open(cloudRuntime);
  let batchId,no,key,transactionNo,receipt;
  const raw=(p,app,body)=>p.request.post(`${app.baseUrl}api/expense-assistant`,{headers:{"x-expense-key":app.expenseKey},data:{batchId,...body}});
  const ok=async response=>{expect(response.status(),await response.text()).toBe(200);return response.json()};
  const call=async(body,app=cloudRuntime,p=page)=>ok(await raw(p,app,body));
  const approveBody=doc=>({action:"approve",documentNo:doc.documentNo,reviewToken:doc.reviewToken,netPayment:doc.netPayment,confirmApproval:true});
  const googleCalls=app=>app.mock.requests.filter(r=>r.provider==="google");
  // The company settings live in the cloud only. Every PDF must be rendered with them.
  const company={legalName:"หจก. ทดสอบ คลาวด์",taxId:"0503500000001",branch:"สำนักงานใหญ่",address:"1 ถนนทดสอบ เชียงใหม่"};
  cloudState.companySettings=[{setting_key:"default",legal_name:company.legalName,tax_id:company.taxId,branch:company.branch,address:company.address}];
  // Bytes after the PNG end marker keep the synthetic files distinct.
  const synthetic=n=>Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64"),Buffer.from([n])]).toString("base64");
  const storedFiles=doc=>Object.values(cloudState.documents.get(stableSourceKey("document",`${doc.documentKind}:${doc.documentNo}`)).payload.evidenceFiles||{}).flat().map(x=>x.originalName);
  const isPdf=async(doc,app,p)=>{
    expect(cloudState.documents.get(stableSourceKey("document",`${doc.documentKind}:${doc.documentNo}`)).payload.company).toMatchObject(company);
    for(const {fileName,sha256} of doc.pdfFiles){
      const file=await call({action:"pdf",documentNo:doc.documentNo,fileName,sha256},app,p);
      expect(Buffer.from(file.dataBase64,"base64").subarray(0,5).toString()).toBe("%PDF-");
    }
    expect(doc.pdfFiles.filter(f=>f.sendToOwner)).toHaveLength(1);
  };
  try {
    // The list follows the templates saved in the cloud, as the web does.
    const templates=async()=>(await ok(await page.request.get("/api/workflow-templates"))).templates;
    const closing=(await templates()).find(x=>x.templateId==="outsource_expense_cash");
    await ok(await page.request.post("/api/workflow-templates",{headers:{origin:new URL(cloudRuntime.baseUrl).origin},data:{...closing,name:"เงินสด (แก้ชื่อ)"}}));
    expect((await call({action:"catalog"})).templates.find(x=>x.templateId===closing.templateId).name).toBe("เงินสด (แก้ชื่อ)");
    // The web has no switch for this, so the stored record is closed directly.
    cloudState.documents.get(stableSourceKey("document",`workflow_template:${closing.templateId}`)).payload.active=false;
    const catalog=await call({action:"catalog"});
    expect([...catalog.templates,...catalog.webOnlyTemplates].map(x=>x.name).sort()).toEqual((await templates()).filter(x=>x.active!==false).map(x=>x.name).sort());
    expect(catalog.templates.map(x=>x.templateId).sort()).toEqual(["director_expense_cash","director_expense_transfer","outsource_expense_transfer"]);
    const imported=await call({action:"import",templateId:"director_expense_transfer",extraction:{fields:{accountingMonth:"2026-12",expenseDate:"2026-12-01",
      documentNo:"CLOUD-LOOP-1",vendorName:"Shop",description:"Office paper",requesterName:"Owner",businessPurpose:"Office"},
      lines:[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]},
      files:[{name:"invoice.png",evidenceType:"receipt",evidenceSteps:[1],dataBase64:synthetic(1)},{name:"driver-slip.png",evidenceType:"vendorPaymentSlip",evidenceSteps:[2],dataBase64:synthetic(2)}]});
    batchId=imported.batchId;
    expect(imported.evidence.map(x=>x.steps)).toEqual([[1],[2]]);
    const draft=await call({action:"draft",revision:imported.revision,documentNo:"CLOUD-LOOP-1",confirmManual:true});
    transactionNo=draft.transactionNo;
    no=draft.steps[0].documentNo;
    key=stableSourceKey("document",`expense_request:${no}`);

    const prepared=await call({action:"prepare"});
    const review=prepared.document;
    expect(prepared).toMatchObject({nextAction:"ask_owner_approval",totalSteps:3,completedSteps:0});
    expect(review).toMatchObject({documentNo:no,status:"pending_approval",netPayment:"107.00",canApprove:true});
    await isPdf(review,cloudRuntime,page);

    // Another person is the named approver: the credential's account may no longer approve.
    const named=(id,userId,name)=>({type:"approver",id,before:null,changedBy:"owner-1",changedAt:"2026-12-01T00:00:00.000Z",
      after:{userId,name,position:"ตำแหน่งทดสอบ",documentKinds:["expense_request"],startDate:"2026-01-01",endDate:""}});
    cloudState.approverRevisions=[named("a","accounting-1","บัญชี ทดสอบ")];
    expect((await call({action:"review"})).document).toMatchObject({canApprove:false,approvalBlocked:expect.stringContaining("ไม่ใช่ผู้มีสิทธิ์อนุมัติ")});
    expect((await raw(page,cloudRuntime,approveBody(review))).status()).toBe(403);
    expect(cloudState.documents.get(key).payload.status).toBe("pending_approval");
    cloudState.approverRevisions.push(named("b","owner-1","ชื่อจริง ผู้อนุมัติ"));

    // The account's current role decides, not the credential.
    const owner=cloudState.appUsers.get("owner-1");
    owner.app_user_roles={role_code:"employee"};
    expect((await raw(page,cloudRuntime,approveBody(review))).status()).toBe(403);
    owner.app_user_roles={role_code:"owner"};

    // Another instance saves between the check and the write: nothing may be overwritten.
    const documents=cloudState.documents;
    let raced=false;
    documents.get=name=>{
      const row=Map.prototype.get.call(documents,name);
      if(name===key && !raced){
        raced=true;
        const payload={...row.payload,paymentTargetName:"Edited Shop"};
        documents.set(key,{...row,payload,source_hash:canonicalHash(payload)});
      }
      return Map.prototype.get.call(documents,name);
    };
    const conflict=await raw(page,cloudRuntime,approveBody(review));
    delete documents.get;
    expect(raced).toBe(true);
    expect(conflict.status(),await conflict.text()).toBe(409);
    expect(documents.get(key).payload).toMatchObject({paymentTargetName:"Edited Shop",status:"pending_approval"});

    // The owner asks for a correction: same number, new version.
    const latest=(await call({action:"review"})).document;
    expect(latest).toMatchObject({paymentTargetName:"Edited Shop",status:"pending_approval"});
    const revised=(await call({action:"revise",documentNo:no,reviewToken:latest.reviewToken,reason:"Wrong shop",changes:{payeeName:"Real Shop"}})).document;
    expect(revised).toMatchObject({documentNo:no,paymentTargetName:"Real Shop",status:"pending_approval",canApprove:true});
    expect(revised.reviewToken).not.toBe(latest.reviewToken);
    await isPdf(revised,cloudRuntime,page);
    expect((await raw(page,cloudRuntime,approveBody(latest))).status()).toBe(409);

    const approved=await call(approveBody(revised));
    expect(approved.continueError).toBeUndefined();
    expect(approved).toMatchObject({approved:{documentNo:no,status:"completed",alreadyApproved:false},completedSteps:1,nextAction:"ask_owner_approval"});
    receipt=approved.document;
    expect(receipt).toMatchObject({documentKind:"substitute_receipt",status:"pending_approval",netPayment:"107.00",canApprove:true});
    expect([storedFiles({documentKind:"expense_request",documentNo:no}),storedFiles(receipt)]).toEqual([["invoice.png"],["driver-slip.png"]]);
    const payload=documents.get(key).payload;
    expect(payload).toMatchObject({status:"completed",totals:{grossAmount:"107.00",netPayment:"107.00"}});
    // The real name is stored next to the account name. Changing the setting later does not change it.
    expect(payload).toMatchObject({approvedBy:"Owner (ผ่าน AI/MCP)",approverSnapshot:{userId:"owner-1",name:"ชื่อจริง ผู้อนุมัติ",position:"ตำแหน่งทดสอบ"}});
    cloudState.approverRevisions.push({...named("b","owner-1","ชื่อใหม่"),before:{}});
    expect(documents.get(key).payload.approverSnapshot.name).toBe("ชื่อจริง ผู้อนุมัติ");
    expect(payload.statusHistory.filter(h=>h.toStatus==="approved")).toMatchObject([{via:"mcp",actorUserId:"owner-1",reviewToken:revised.reviewToken}]);

    await page.goto(`/workflow-transaction?transactionNo=${transactionNo}`);
    await page.reload();
    await expect(page.locator("body")).toContainText(no);
    await expect(page.locator("body")).toContainText(receipt.documentNo);
    expect(googleCalls(cloudRuntime)).toHaveLength(0);
  } finally {await page.context().close()}

  // The chat and the server are gone. The batch id alone is enough to go on.
  const restarted=await cloudRuntime.restartApp();
  const next=await open(restarted);
  try {
    const on=body=>call(body,restarted,next);
    const status=await on({action:"status"});
    expect(status).toMatchObject({completedSteps:1,nextAction:"ask_owner_approval",currentStep:{documentNo:receipt.documentNo}});
    const again=(await on({action:"review"})).document;
    expect(again.reviewToken).toBe(receipt.reviewToken);
    await isPdf(again,restarted,next);
    // No file was assigned to the voucher, so it waits for the refund slip.
    const waiting=await on(approveBody(receipt));
    expect(waiting).toMatchObject({completedSteps:2,nextAction:"prepare_step",currentStep:{status:"not_started"}});
    expect(waiting.document).toBeUndefined();
    expect(waiting.continueError).toBeUndefined();
    const added=await on({action:"evidence",files:[{name:"refund-slip.png",evidenceType:"reimbursementSlip",evidenceSteps:[3],dataBase64:synthetic(3)}]});
    expect(added.evidenceByStep.map(x=>x.files.map(y=>y.name))).toEqual([["invoice.png"],["driver-slip.png"],["refund-slip.png"]]);
    const voucher=await on({action:"prepare"});
    expect(storedFiles(voucher.document)).toEqual(["refund-slip.png"]);
    await isPdf(voucher.document,restarted,next);
    expect(voucher.document).toMatchObject({documentKind:"payment_voucher",status:"pending_approval",payeeName:"Owner",expenseVendorName:"Real Shop"});

    // Pretend an older release drew the voucher: old bytes, old version number.
    const voucherKey=stableSourceKey("document",`payment_voucher:${voucher.document.documentNo}`);
    const row=()=>cloudState.documents.get(voucherKey);
    const makeOutdated=()=>{
      const payload={...row().payload,pdfVersion:5};
      cloudState.documents.set(voucherKey,{...row(),payload,source_hash:canonicalHash(payload)});
      const name=voucher.document.pdfFiles[0].fileName;
      for(const file of [...cloudState.documentFiles.values(),...cloudState.storageMigrationRecords.values()].filter(x=>x.object_path?.endsWith(name)||x.source_key.includes(`/${name}`))){
        const entry=[...cloudState.storageObjects].find(([path])=>decodeURIComponent(path).endsWith(file.object_path));
        const old=Buffer.from("%PDF-old drawing");
        entry[1].body=old;
        for(const field of ["sha256","source_sha256"]) if(field in file) file[field]=createHash("sha256").update(old).digest("hex");
        if("byte_size" in file) file.byte_size=old.length;
      }
    };
    const pdfOnWeb=()=>new WorkflowDocumentPage(next,"payment_voucher",voucher.document.documentNo).pdfBody();
    const facts=({pdfVersion,...payload})=>payload;
    makeOutdated();
    const stale=(await on({action:"review"})).document;
    const waitingPayload=structuredClone(facts(row().payload));
    const redrawn=await pdfOnWeb();
    expect(redrawn.subarray(0,16).toString()).not.toBe("%PDF-old drawing");
    // A voucher waiting for approval gets the new layout: no tax invoice is claimed and the preparer is named.
    const voucherText=pdfText(redrawn);
    expect(voucherText).toContain("ผู้ขาย/ผู้ให้บริการ");
    expect(voucherText).not.toContain("ผู้ขายตามใบกำกับภาษี");
    expect(voucherText).toContain("(Owner)");
    expect(row().payload.pdfVersion).toBeGreaterThan(5);
    expect(facts(row().payload)).toEqual(waitingPayload);
    expect((await pdfOnWeb()).equals(redrawn)).toBe(true);
    // The owner reviewed another PDF, so that review no longer approves anything.
    expect((await raw(next,restarted,approveBody(stale))).status()).toBe(409);
    expect(row().payload.status).toBe("pending_approval");
    const current=(await on({action:"review"})).document;
    expect(current.reviewToken).not.toBe(stale.reviewToken);
    // No combined PDF before the workflow is closed, and the answer says why.
    const early=await raw(next,restarted,{action:"packet"});
    expect(early.status()).toBe(409);
    expect((await early.json()).error).toContain("ยังไม่ปิด (เสร็จ 2 จาก 3 ขั้น)");
    await isPdf(current,restarted,next);
    const end=await on(approveBody(current));
    expect(end.continueError).toBeUndefined();
    expect(end).toMatchObject({workflowStatus:"completed",completedSteps:3,nextAction:"ask_sync",googleSheet:"not_synced",googleDrive:"not_synced"});
    expect(googleCalls(restarted)).toHaveLength(0);
    // A finished voucher gets its new PDF without any change to what was approved.
    const finished=structuredClone(facts(row().payload));
    expect(finished.status).toBe("completed");
    makeOutdated();
    expect((await pdfOnWeb()).subarray(0,16).toString()).not.toBe("%PDF-old drawing");
    expect(row().payload.pdfVersion).toBeGreaterThan(5);
    expect(facts(row().payload)).toEqual(finished);
    const parent=()=>cloudState.documents.get(stableSourceKey("document",`workflow_transaction:${transactionNo}`));
    expect(parent()).toMatchObject({status:"completed"});

    // Only the destination the owner asked for.
    cloudState.driveCredentials={"google-drive-config":{clientId:"fixture",clientSecret:"fixture",driveBasePath:"workflow"},
      "google-drive-token":{access_token:"fixture",refresh_token:"fixture",expiresAt:Date.now()+3600000}};
    expect(await on({action:"sync_drive",confirmSync:true})).toMatchObject({googleDrive:"synced",googleSheet:"not_synced",nextAction:"ask_sync"});
    expect(googleCalls(restarted).some(r=>r.path.startsWith("/v4/spreadsheets"))).toBe(false);
    expect(await on({action:"sync_sheet",confirmSync:true})).toMatchObject({googleDrive:"synced",googleSheet:"synced",nextAction:"done"});
    expect(parent().payload).toMatchObject({driveSync:{syncStatus:"synced"},sheetSync:{syncStatus:"synced"}});

    await next.goto(`/workflow-transaction?transactionNo=${transactionNo}`);
    await next.reload();
    await expect(next.locator("#completeTransactionButton")).toHaveText("ปิดงานธุรกรรมแล้ว");
    await expect(next.locator("#driveSyncStatus")).toHaveText("ซิงก์ Google Drive สำเร็จแล้ว");
    const reopened=new ExpenseRequestPage(next,no);
    await reopened.open();
    await next.reload();
    const web=await reopened.detail();
    expect(web.payload||web).toMatchObject({status:"completed",approvedBy:"Owner (ผ่าน AI/MCP)",paymentTargetName:"Real Shop"});
  } finally {await next.context().close();await restarted.stop()}

  // A server that never made the combined PDF reads it back from the cloud.
  const fresh=await cloudRuntime.restartApp();
  const last=await open(fresh);
  try {
    const stored=()=>JSON.stringify([[...cloudState.documents],[...cloudState.documentFiles],[...cloudState.storageObjects].map(([path,x])=>[path,createHash("sha256").update(x.body).digest("hex")])]);
    const before=stored();
    const packet=await call({action:"packet"},fresh,last);
    expect(stored()).toBe(before);
    expect(googleCalls(fresh)).toHaveLength(0);
    const bytes=Buffer.from(packet.dataBase64,"base64");
    expect(packet).toMatchObject({batchId,transactionNo,fileName:"99_ชุดรวมเอกสาร_workflow-transaction.pdf",size:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")});
    const text=pdfText(bytes);
    for(const documentNo of [transactionNo,no,receipt.documentNo]) expect(text).toContain(documentNo);
    // The same file as the packet link on the page.
    await last.goto(`/workflow-transaction?transactionNo=${transactionNo}`);
    await last.reload();
    const href=await last.locator('a[href*="workflow-transaction.pdf"]').first().getAttribute("href");
    // The page link answered 404 once in about 40 runs right after the page loaded, so it may be asked again.
    let web;
    await expect(async()=>{web=await last.request.get(href);expect(web.status()).toBe(200)}).toPass({timeout:10000});
    expect((await web.body()).equals(bytes)).toBe(true);
  } finally {await last.context().close();await fresh.stop()}
});

test("automatic invoice workflow renders every PDF with the company saved in Supabase",async({browser,cloudRuntime})=>{
  test.setTimeout(90000);
  const {cloudState}=cloudRuntime;
  const company={legalName:"หจก. ทดสอบ อัตโนมัติ",taxId:"0503500000002",branch:"สำนักงานใหญ่",address:"2 ถนนทดสอบ เชียงใหม่"};
  cloudState.companySettings=[{setting_key:"default",legal_name:company.legalName,tax_id:company.taxId,branch:company.branch,address:company.address}];
  const context=await browser.newContext({baseURL:cloudRuntime.baseUrl});
  try {
    const token=createTestSession({...cloudRuntime.users.owner,secret:"e2e-test-session-secret-012345678901234567890123"});
    await context.addCookies([{name:"sweet_house_session",value:token,url:cloudRuntime.baseUrl}]);
    const page=await context.newPage();
    const imported=await page.request.post("/api/expense-assistant",{headers:{"x-expense-key":cloudRuntime.expenseKey},data:{action:"import",templateId:"director_expense_transfer",
      extraction:{fields:{accountingMonth:"2026-12",expenseDate:"2026-12-01",documentNo:"CLOUD-AUTO-1",vendorName:"Shop",description:"Office paper",requesterName:"Owner",businessPurpose:"Office"},
        lines:[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]},
      files:[{name:"invoice.png",dataBase64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}]}});
    expect(imported.status(),await imported.text()).toBe(200);
    const {batchId}=await imported.json();
    await page.goto(`/line-workflow-review?batchId=${batchId}`);
    await expect(page.locator("[name=vendorName]")).toHaveValue("Shop");
    await page.getByRole("button",{name:"บันทึกข้อมูล"}).click();
    await expect(page.locator("[data-status]")).toContainText("บันทึกแล้ว");
    await page.getByRole("button",{name:"ยืนยันและทำทุกขั้นตอนอัตโนมัติ",exact:true}).click();
    await expect(page.locator("[data-status]")).toContainText("ครบทุกขั้นตอน",{timeout:60000});
    await page.reload();
    const {batch}=await (await page.request.get(`/api/line-workflow-batches/${batchId}`)).json();
    expect(batch.state).toBe("completed");
    expect(batch.steps.map(s=>s.documentKind)).toEqual(["expense_request","substitute_receipt","payment_voucher"]);
    for(const step of batch.steps)
      expect(cloudState.documents.get(stableSourceKey("document",`${step.documentKind}:${step.documentNo}`)).payload).toMatchObject({status:"completed",company});
  } finally {await context.close()}
});

test("a cancelled bill can be imported again through MCP by a server that never saw it",async({browser,cloudRuntime})=>{
  test.setTimeout(120000);
  const token=createTestSession({...cloudRuntime.users.owner,secret:"e2e-test-session-secret-012345678901234567890123"});
  const open=async app=>{
    const ctx=await browser.newContext({baseURL:app.baseUrl});
    await ctx.addCookies([{name:"sweet_house_session",value:token,url:app.baseUrl}]);
    return ctx.newPage();
  };
  const raw=(p,app,data)=>p.request.post(`${app.baseUrl}api/expense-assistant`,{headers:{"x-expense-key":app.expenseKey},data});
  const ok=async(...args)=>{const r=await raw(...args);expect(r.status(),await r.text()).toBe(200);return r.json()};
  const bill=evidenceType=>({action:"import",templateId:"director_expense_transfer",extraction:{fields:{accountingMonth:"2026-12",expenseDate:"2026-12-01",
    documentNo:"CLOUD-AGAIN-1",vendorName:"Shop",description:"Office paper",requesterName:"Owner",businessPurpose:"Office"},
    lines:[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]},
    files:[{name:"invoice.png",evidenceType,dataBase64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}]});
  const draft=r=>({action:"draft",batchId:r.batchId,revision:r.revision,documentNo:r.documentNo,confirmManual:true});
  const page=await open(cloudRuntime);
  let first,old;
  try {
    first=await ok(page,cloudRuntime,bill());
    old=await ok(page,cloudRuntime,draft(first));
    expect((await raw(page,cloudRuntime,bill("otherEvidence"))).status()).toBe(409);
    const transaction=new WorkflowTransactionPage(page);
    await transaction.open(old.transactionNo);
    // With the monthly sheet reachable the cancellation finishes at once.
    cloudRuntime.cloudState.driveCredentials={"google-drive-config":{clientId:"fixture",clientSecret:"fixture",driveBasePath:"workflow"},
      "google-drive-token":{access_token:"fixture",refresh_token:"fixture",expiresAt:Date.now()+3600000}};
    expect(await transaction.cancelWithConfirmation()).toMatchObject({status:"cancelled"});
  } finally {await page.context().close()}
  const restarted=await cloudRuntime.restartApp();
  const next=await open(restarted);
  try {
    const again=await ok(next,restarted,bill("otherEvidence"));
    expect(again).toMatchObject({state:"needs_review",restartedFrom:{batchId:first.batchId,transactionNo:old.transactionNo}});
    const fresh=await ok(next,restarted,draft(again));
    expect(fresh.transactionNo).not.toBe(old.transactionNo);
    expect((await ok(next,restarted,bill("otherEvidence"))).transactionNo).toBe(fresh.transactionNo);
    await next.goto(again.reviewUrl);
    await next.reload();
    await expect(next.locator("[name=documentNo]")).toHaveValue("CLOUD-AGAIN-1");
    await expect(next.locator("#progress")).toContainText(fresh.steps[0].documentNo);
  } finally {await next.context().close();await restarted.stop()}
});

for(const restart of [false,true]) test(`a cancellation left pending finishes when repeated${restart?" on another server":""}, then the bill can be imported again`,async({browser,cloudRuntime})=>{
  test.setTimeout(120000);
  const token=createTestSession({...cloudRuntime.users.owner,secret:"e2e-test-session-secret-012345678901234567890123"});
  const {cloudState}=cloudRuntime;
  let app=cloudRuntime,page;
  const open=async()=>{
    const context=await browser.newContext({baseURL:app.baseUrl});
    await context.addCookies([{name:"sweet_house_session",value:token,url:app.baseUrl}]);
    page=await context.newPage();
  };
  const raw=data=>page.request.post(`${app.baseUrl}api/expense-assistant`,{headers:{"x-expense-key":app.expenseKey},data});
  const ok=async data=>{const r=await raw(data);expect(r.status(),await r.text()).toBe(200);return r.json()};
  const bill=(evidenceType)=>({action:"import",templateId:"director_expense_transfer",extraction:{fields:{accountingMonth:"2026-12",expenseDate:"2026-12-01",
    documentNo:"CLOUD-STUCK-1",vendorName:"Shop",description:"Office paper",requesterName:"Owner",businessPurpose:"Office"},
    lines:[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]},
    files:[{name:"invoice.png",evidenceType,dataBase64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}]});
  const draft=r=>({action:"draft",batchId:r.batchId,revision:r.revision,documentNo:r.documentNo,confirmManual:true});
  const row=(kind,no)=>cloudState.documents.get(`document:${kind}:${no}`);
  try {
    await open();
    const first=await ok(bill());
    const old=await ok(draft(first));
    const child=old.steps.find(step=>step.documentNo);
    const audits=()=>row(child.documentKind,child.documentNo).payload.statusHistory.filter(entry=>entry.parentCancellation);
    await new WorkflowTransactionPage(page).open(old.transactionNo);
    const cancel=()=>new WorkflowTransactionPage(page,old.transactionNo).cancelViaRequest();
    const untouched=structuredClone(row(child.documentKind,child.documentNo));
    // The monthly sheet is unreachable, so the first attempt stays pending.
    expect(await cancel()).toMatchObject({statusCode:202,body:{status:"cancellation_pending"}});
    expect(row(child.documentKind,child.documentNo).payload.status).toBe("cancelled");
    expect((await raw(bill("otherEvidence"))).status()).toBe(409);
    // Cancellations from before this fix left the document itself unchanged in the cloud.
    if(restart) cloudState.documents.set(`document:${child.documentKind}:${child.documentNo}`,untouched);
    if(restart) { await page.context().close(); app=await cloudRuntime.restartApp(); await open(); }
    const requestedAt=row("workflow_transaction",old.transactionNo).payload.cancellation.requestedAt;
    expect(await cancel()).toMatchObject({statusCode:202,body:{status:"cancellation_pending"}});
    cloudState.driveCredentials={"google-drive-config":{clientId:"fixture",clientSecret:"fixture",driveBasePath:"workflow"},
      "google-drive-token":{access_token:"fixture",refresh_token:"fixture",expiresAt:Date.now()+3600000}};
    for(const result of await Promise.all([cancel(),cancel()])) expect(result).toMatchObject({statusCode:200,body:{status:"cancelled",cancellation:{requestedAt,pendingEffects:[]}}});
    const settled=structuredClone([...cloudState.documents].map(([key,value])=>[key,value.source_hash]));
    // Pressing it once more changes nothing.
    expect(await cancel()).toMatchObject({statusCode:200,body:{status:"cancelled",cancellation:{requestedAt}}});
    expect([...cloudState.documents].map(([key,value])=>[key,value.source_hash])).toEqual(settled);
    expect(audits()).toHaveLength(1);
    const again=await ok(bill("otherEvidence"));
    expect(again).toMatchObject({state:"needs_review",restartedFrom:{batchId:first.batchId,transactionNo:old.transactionNo}});
    expect((await ok(draft(again))).transactionNo).not.toBe(old.transactionNo);
  } finally {await page?.context().close();if(app!==cloudRuntime) await app.stop()}
});

test("a monthly set is approved, pulled back and closed as a whole in Supabase, or not at all", async ({ browser, cloudRuntime }) => {
  test.setTimeout(150000);
  const { cloudState } = cloudRuntime;
  const token = createTestSession({ ...cloudRuntime.users.owner, secret: "e2e-test-session-secret-012345678901234567890123" });
  const open = async app => {
    const context = await browser.newContext({ baseURL: app.baseUrl });
    await context.addCookies([{ name: "sweet_house_session", value: token, url: app.baseUrl }]);
    return context.newPage();
  };
  let app = cloudRuntime;
  let page = await open(app);
  await configureSigning(page, app.baseUrl);
  const raw = data => page.request.post(`${app.baseUrl}api/expense-assistant`, { headers: { "x-expense-key": app.expenseKey }, data });
  const ok = async data => { const response = await raw(data); expect(response.status(), (await response.text()).slice(0, 800)).toBeLessThan(300); return response.json(); };
  const image = n => Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"), Buffer.from(String(n))]).toString("base64");

  const { batchId, refId } = await ok({ action: "set_create", templateId: "director_expense_transfer", title: "ชุดคลาวด์", accountingMonth: "2026-09", businessPurpose: "ค่าใช้จ่ายประจำเดือน", requesterName: "Owner" });
  let set;
  for (const n of [1, 2]) set = await ok({ action: "set_save_bill", batchId, billId: String(n), files: [{ name: `bill-${n}.png`, dataBase64: image(n), evidenceType: "receipt" }],
    bill: { documentNo: `CS-${n}`, vendorName: `ร้านคลาวด์ ${n}`, expenseDate: `2026-09-0${n}`, category: "ค่าส่ง/ขนส่ง", purpose: `ส่งของ ${n}`, amountBeforeVat: "100.00", vatAmount: "7.00", paidAmount: "107.00" } });
  await ok({ action: "set_create_draft", batchId, revision: set.revision, confirmManual: true });
  let prepared = await ok({ action: "prepare", batchId });
  const keyOf = doc => stableSourceKey("document", `${doc.documentKind}:${doc.documentNo}`);
  const [requestKey, certificateKey] = prepared.documents.map(keyOf);
  const voucherKey = keyOf({ documentKind: "payment_voucher", documentNo: prepared.voucherDraft.documentNo });
  const payload = key => cloudState.documents.get(key).payload;
  const states = () => [requestKey, certificateKey, voucherKey].map(key => payload(key).status);
  expect(states()).toEqual(["pending_approval", "pending_approval", "draft"]);

  // Another server changes the second document while both are being stored.
  const { documents } = cloudState;
  const raceOn = (key, change) => {
    let raced = false;
    documents.get = name => {
      const row = Map.prototype.get.call(documents, name);
      if (name === key && !raced) {
        raced = true;
        const next = { ...row.payload, ...change };
        documents.set(key, { ...row, payload: next, source_hash: canonicalHash(next) });
      }
      return Map.prototype.get.call(documents, name);
    };
    return () => { delete documents.get; expect(raced).toBe(true); };
  };
  const approval = () => ({ action: "set_approve", batchId, setReviewToken: prepared.approval.setReviewToken, netPayment: prepared.approval.netPayment, confirmApproval: true });
  let settle = raceOn(certificateKey, { title: "แก้จากอีกเครื่อง" });
  const conflict = await raw(approval());
  settle();
  expect(conflict.status(), await conflict.text()).toBe(409);
  expect(states()).toEqual(["pending_approval", "pending_approval", "draft"]);
  expect(payload(requestKey).approvedAt || "").toBe("");
  // What the owner saw is no longer what is stored, so the same approval stays refused.
  expect((await raw(approval())).status()).toBe(409);
  const certificate = prepared.documents[1];
  const changed = (await ok({ action: "review", batchId, documentNo: certificate.documentNo })).document;
  prepared = await ok({ action: "revise", batchId, documentNo: certificate.documentNo, reviewToken: changed.reviewToken, reason: "หัวข้อผิด", changes: { title: "หัวข้อถูกต้อง" } });
  await ok(approval());
  expect(states()).toEqual(["completed", "completed", "draft"]);

  // Pulled back before the transfer: the approved version stays readable on another server.
  const approvedNames = [...cloudState.documentFiles.values()].filter(f => f.document_source_key === requestKey).length;
  await ok({ action: "set_pull_back", batchId, reason: "ยอดบิลผิด", confirmNotTransferred: true });
  expect(states()).toEqual(["draft", "draft", "draft"]);
  expect([...cloudState.documentFiles.values()].filter(f => f.document_source_key === requestKey).length).toBeGreaterThan(approvedNames);
  await page.context().close();
  app = await cloudRuntime.restartApp();
  page = await open(app);
  prepared = await ok({ action: "prepare", batchId });
  expect(prepared.approval.refId).toBe(refId);
  const earlier = (await ok({ action: "review", batchId, documentNo: prepared.documents[0].documentNo })).document;
  expect(JSON.stringify(earlier)).toContain("v001_");
  await ok(approval());

  // The slip: wrong amount closes nothing, a race closes nothing, then it closes once.
  const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const slip = more => ({ action: "set_close", refId, payeeName: "Owner", amount: prepared.approval.netPayment, transferDate: today, bankReference: "CLOUD-BANK-1", files: [{ name: "slip.png", dataBase64: image("slip") }], ...more });
  const wrong = await ok(slip({ amount: "1.00" }));
  expect(wrong).toMatchObject({ closed: false, nextAction: "ask_owner_decision", slip: { status: "waiting" } });
  expect(payload(voucherKey).status).toBe("draft");
  settle = raceOn(voucherKey, { updatedAt: "2026-12-31T00:00:00.000Z" });
  const lost = await raw(slip());
  settle();
  expect(lost.status(), await lost.text()).toBe(409);
  expect(payload(voucherKey).status).toBe("draft");
  expect(payload(voucherKey).transferProof).toBeUndefined();
  expect(await ok(slip())).toMatchObject({ closed: true, workflowStatus: "completed" });
  expect(await ok(slip())).toMatchObject({ closed: true, alreadyClosed: true });
  expect(payload(voucherKey)).toMatchObject({ status: "completed", documentDate: today, paymentDate: today, transferProof: { reference: "CLOUD-BANK-1", amount: prepared.approval.netPayment } });

  const voucherPage = new WorkflowDocumentPage(page, "payment_voucher", prepared.voucherDraft.documentNo);
  await voucherPage.open();
  await voucherPage.reload();
  await expect(page.locator("#slipInfo")).toContainText("CLOUD-BANK-1");
  await expect(page.locator("#slipFields")).toBeHidden();
  await expect(page.locator("#documentDate")).toHaveValue(today);
  await expect(page.locator("#documentDate")).not.toBeEditable();
  expect(payload(certificateKey).receiptDate).toBe(today);
  expect(pdfText(await voucherPage.pdfBody())).toContain(refId);
  const request = new ExpenseRequestPage(page, prepared.documents[0].documentNo);
  await request.open();
  await request.reload();
  expect((await request.detail()).status).toBe("completed");
  await expect(page.locator("#expenseSetBills")).toContainText("CS-2");
  expect(app.mock.requests.filter(r => r.provider === "google")).toHaveLength(0);
  await page.context().close();
});
