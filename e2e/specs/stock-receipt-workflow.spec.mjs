import { expect } from "@playwright/test";
import { test } from "../fixtures/playwright.fixture.mjs";
import { InventoryPage } from "../pages/inventory.page.mjs";
import { SubstituteReceiptPage } from "../pages/substitute-receipt.page.mjs";
import { WorkflowTemplatePage, WorkflowTransactionsPage, WorkflowTransactionPage } from "../pages/workflow.page.mjs";

test("a stock purchase closes its receipt on payment and adds stock when the goods receipt is approved", async ({ ownerPage: page, localApp }, testInfo) => {
  test.setTimeout(120_000);
  const inventory = new InventoryPage(page, localApp);
  const receipt = new SubstituteReceiptPage(page, null, { runId: localApp.runId, workerIndex: testInfo.workerIndex });
  const [sku] = await receipt.ensureStockSku();
  const quantity = async () => (await inventory.stockCard(sku.id)).balance.quantityOnHand;
  const start = await quantity();

  const templates = new WorkflowTemplatePage(page);
  await templates.open();
  const template = await templates.editSteps([
    { documentKind: "substitute_receipt", receiptType: "stock_purchase" },
    { documentKind: "goods_receipt" },
  ]);
  await templates.save();
  const list = new WorkflowTransactionsPage(page);
  await list.open();
  const { transactionNo } = await list.createTransaction({ template, month: "2026-10", title: "Stock received on goods receipt" });
  const transaction = new WorkflowTransactionPage(page, transactionNo);
  await expect(page.locator("#documentChecklist, .checklist-item").filter({ hasText: "เพิ่มสต๊อกเมื่ออนุมัติ" }).first()).toBeVisible();

  // The substitute receipt records the payment only.
  await transaction.startCurrentStep();
  await receipt.fill({ receiptType: "stock_purchase", title: "Stock payment", vendor: "Fixture Supplies", quantity: "4", unitCost: "125" });
  await receipt.addEvidence("paymentSlip", "stock-slip.pdf", "%PDF-1.4 stock payment evidence");
  await receipt.saveDraft();
  await receipt.submit();
  await page.reload();
  await receipt.approve();
  await page.reload();
  await expect(page.locator("#receiptStatus")).toHaveText("อนุมัติแล้ว");
  await expect(page.locator("#receiveStock")).toBeHidden();
  await receipt.complete();
  await expect(page.locator("#stockBeforeCompleteDialog")).toBeHidden();
  expect(await quantity()).toBe(start);
  await transaction.open();
  await transaction.refresh();
  await expect(page.locator("#workflowProgress")).toContainText("จ่ายแล้ว รอรับของเข้าคลัง");

  // The goods receipt needs the SKU and the real arrival date.
  await transaction.startCurrentStep();
  const status = page.locator("#workflowDocumentStatus");
  const receivedDate = page.getByLabel("วันที่รับสินค้าจริง");
  await expect(page.locator("#goodsReceiptNotice")).toContainText("เพิ่มสต๊อกทันทีเมื่ออนุมัติ");
  // The paid items, SKU included, come over from the substitute receipt.
  await page.getByRole("button", { name: "ใช้ข้อมูลเดิม" }).click();
  await page.locator("#accountingMonth").fill("2026-10");
  await page.locator("#documentDate").fill("2026-10-09");
  await page.locator("#title").fill("Goods arrived");
  await page.locator("#businessPurpose").fill("Receive stock");
  const line = page.locator("#lineItems .line-item").first();
  await expect(line.locator('[name="stockSkuId"]')).toHaveValue(String(sku.id));
  await expect(line.locator('[name="quantity"]')).toHaveValue("4");
  await page.locator("#saveWorkflowDocument").click();
  await expect(status).toContainText("บันทึกเอกสาร");
  const documentNo = await page.locator("#documentNoPreview").textContent();
  await page.locator("#submitWorkflowDocument").click();
  await page.locator("#workflowReviewConfirm").click();
  await expect(status).toContainText("ระบุวันที่รับสินค้าจริง");
  await receivedDate.fill("2026-10-12");
  await page.locator("#saveWorkflowDocument").click();
  await expect(status).toContainText("บันทึกเอกสาร");

  // The saved date survives a reload for nested and flattened responses.
  await transaction.open();
  await transaction.refresh();
  await transaction.startCurrentStep();
  await expect(receivedDate).toHaveValue("2026-10-12");
  const apiPath = `/api/workflow-documents/goods_receipt/${documentNo}`;
  const saved = await (await page.request.get(apiPath)).json();
  const { payload = {}, ...record } = saved;
  await page.route(`**${apiPath}`, (route) => route.fulfill({ json: { ...record, ...payload } }));
  await page.reload();
  await expect(receivedDate).toHaveValue("2026-10-12");
  await expect(line.locator('[name="stockSkuId"]')).toHaveValue(String(sku.id));
  await page.unroute(`**${apiPath}`);
  await page.reload();
  await expect(receivedDate).toHaveValue("2026-10-12");

  await page.locator("#submitWorkflowDocument").click();
  await expect(page.locator("#workflowReviewDialog")).toContainText("2026-10-12");
  await page.locator("#workflowReviewConfirm").click();
  await expect(status).toContainText("ส่งเอกสาร");

  // Approving closes the document too. When that second call fails, the
  // approval stands and the complete button finishes the job.
  await page.route(`**${apiPath}/complete`, (route) => route.fulfill({ status: 503, json: { error: "คลังไม่ตอบสนอง" } }));
  await page.locator("#approveWorkflowDocument").click();
  await expect(page.locator("#workflowReviewDialog")).toContainText("เพิ่มสต๊อก");
  await page.locator("#workflowReviewConfirm").click();
  await expect(status).toContainText("อนุมัติแล้ว แต่ยังปิดเอกสารไม่สำเร็จ");
  expect(await quantity()).toBe(start);
  await page.unroute(`**${apiPath}/complete`);
  await page.locator("#completeWorkflowDocument").click();
  await expect(status).toContainText("รับสินค้าเข้าคลัง 1 รายการ");
  expect(await quantity()).toBe(start + 4);
  expect((await page.request.post(`${apiPath}/complete`, { data: {} })).ok()).toBe(true);
  expect(await quantity()).toBe(start + 4);

  await page.reload();
  await expect(page.locator("#goodsReceiptNotice")).toContainText("รับสินค้าเข้าคลังแล้ว 1 รายการ วันที่รับ 2026-10-12");
  await expect(receivedDate).toHaveValue("2026-10-12");
});

test("approving a goods receipt adds the stock in one press, and cancelling the workflow takes it back", async ({ ownerPage: page, localApp }, testInfo) => {
  test.setTimeout(120_000);
  const inventory = new InventoryPage(page, localApp);
  const receipt = new SubstituteReceiptPage(page, null, { runId: localApp.runId, workerIndex: testInfo.workerIndex });
  const [sku] = await receipt.ensureStockSku();
  const quantity = async () => (await inventory.stockCard(sku.id)).balance.quantityOnHand;
  const start = await quantity();
  const post = async (route, options) => {
    const response = await page.request.post(route, options);
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  const { templates } = await (await page.request.get("/api/workflow-templates")).json();
  const template = await post("/api/workflow-templates", { data: { ...templates[0], templateId: `goods_${Date.now()}`, name: "Goods receipt fixture", documentSteps: [
    { stepId: "step-001", documentKind: "substitute_receipt", receiptType: "stock_purchase" },
    { stepId: "step-002", documentKind: "goods_receipt" },
  ] } });
  const { transactionNo } = await post("/api/workflow-transactions", { data: { templateId: template.templateId || template.template.templateId, accountingMonth: "2026-10", title: "One press" } });
  const { documentNo } = await post("/api/workflow-documents", { multipart: { payload: JSON.stringify({
    documentKind: "goods_receipt", accountingMonth: "2026-10", documentDate: "2026-10-09", receivedDate: "2026-10-12", title: "Goods arrived",
    businessPurpose: "Receive stock", transactionNo, workflowStepId: "step-002",
    lines: [{ stockSkuId: String(sku.id), sku: sku.sku, description: "Fixture stock", quantity: "3", unitCost: "100", vatMode: "none" }],
  }) } });
  await post(`/api/workflow-documents/goods_receipt/${documentNo}/submit`, { data: {} });

  await page.goto(`/workflow-document?documentKind=goods_receipt&documentNo=${documentNo}`);
  await expect(page.locator("#goodsReceiptNotice")).toContainText("เพิ่มสต๊อกทันทีเมื่ออนุมัติ");
  await page.locator("#title").fill("Changed but not saved");
  await page.locator("#approveWorkflowDocument").click();
  if (await page.locator("#workflowReviewDialog").isVisible()) await page.locator("#workflowReviewConfirm").click();
  await expect(page.locator("#workflowDocumentStatus")).toContainText("ยังไม่บันทึก");
  expect(await quantity()).toBe(start);

  await page.reload();
  await expect(page.locator("#title")).toHaveValue("Goods arrived");
  await page.locator("#approveWorkflowDocument").click();
  await page.locator("#workflowReviewConfirm").click();
  await expect(page.locator("#workflowDocumentStatus")).toContainText("รับสินค้าเข้าคลัง 1 รายการ");
  expect(await quantity()).toBe(start + 3);

  const transaction = new WorkflowTransactionPage(page, transactionNo);
  let cancelled = await transaction.cancelViaRequest();
  if (cancelled.statusCode === 202) cancelled = await transaction.cancelViaRequest();
  // Without a connected Google Sheet the cancellation stays pending on that
  // step only; the stock is already back.
  expect([200, 202]).toContain(cancelled.statusCode);
  expect(await quantity()).toBe(start);
});
