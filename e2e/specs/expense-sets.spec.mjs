import { expect } from "@playwright/test";
import { test } from "../fixtures/playwright.fixture.mjs";
import { createE2EEnvironment } from "../fixtures/app-server.fixture.mjs";
import { createTestSession, sessionCookie } from "../fixtures/auth.fixture.mjs";
import { configureSigning } from "../fixtures/signing.fixture.mjs";
import { ExpenseRequestPage } from "../pages/expense-request.page.mjs";
import { SubstituteReceiptPage } from "../pages/substitute-receipt.page.mjs";
import { WorkflowDocumentPage } from "../pages/workflow-document.page.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAATElEQVR4nO3NsQHAMAzDMIf//+yu0QPMUOEBnN2dF3iyTmMRZnZrrMGrUmMNXpUaa/Cq1FiDV6XGGrwqNdbgVamxBq9KjTV41fw8/gCD6wNNCJl4CAAAAABJRU5ErkJggg==", "base64");
const pdf = (name) => ({ name, mimeType: "application/pdf", buffer: Buffer.from(`%PDF-1.4 ${name}`) });
const names = (files) => files.map((file) => file.name || file.originalName);

const pages = {
  expense_request: {
    input: '[data-evidence-card="receipt"] input[type=file]', list: '[data-evidence-card="receipt"] [data-file-list]', count: '[data-evidence-card="receipt"] [data-upload-count]', status: "#saveStatus",
    create: (page) => new ExpenseRequestPage(page), fill: { title: "หลายไฟล์", purpose: "ทดสอบ", vendor: "ร้านไฟล์", beforeVat: "100" }, save: (document) => document.saveDraft(), saveButton: "#saveDraft", endpoint: "**/api/expense-drafts", submitEndpoint: "/api/expense-requests",
  },
  substitute_receipt: {
    input: '[name="evidence_paymentSlip"]', list: '[data-picked-files-for="evidence_paymentSlip"]', count: '[data-picked-files-for="evidence_paymentSlip"] strong', status: "#substituteReceiptStatus",
    create: (page) => new SubstituteReceiptPage(page), fill: { receiptType: "general_expense", title: "หลายไฟล์", vendor: "ร้านไฟล์", quantity: "1", unitCost: "100" }, save: (document) => document.saveDraft(), saveButton: "#saveDraft", endpoint: "**/api/substitute-receipt-drafts", submitEndpoint: "/api/substitute-receipts",
  },
  payment_voucher: {
    input: '[name="evidence_evidence"]', list: '[data-picked-files-for="evidence_evidence"]', count: '[data-picked-files-for="evidence_evidence"] strong', status: "#workflowDocumentStatus",
    create: (page) => new WorkflowDocumentPage(page, "payment_voucher"), fill: { title: "หลายไฟล์", purpose: "ทดสอบ", vendor: "ร้านไฟล์", beforeVat: "100", vatMode: "manual", vatAmount: "0", withholdingTax: "0" }, save: (document) => document.save(), saveButton: "#saveWorkflowDocument", endpoint: "**/api/workflow-documents", submitEndpoint: "/api/workflow-documents",
  },
};

for (const [kind, form] of Object.entries(pages)) {
  test(`${kind} adds files to the ones already chosen, deletes one and keeps the rest after reload`, async ({ authenticatedPage: page }) => {
    const document = form.create(page);
    await document.open();
    await document.fill(form.fill);
    const input = page.locator(form.input);
    await input.setInputFiles([pdf("a.pdf"), pdf("b.pdf"), pdf("c.pdf")]);
    await expect(page.locator(form.count)).toContainText("3 ไฟล์");
    await input.setInputFiles([pdf("d.pdf"), pdf("e.pdf")]);
    await expect(page.locator(form.count)).toContainText("5 ไฟล์");
    for (const name of ["a.pdf", "b.pdf", "c.pdf", "d.pdf", "e.pdf"]) await expect(page.locator(form.list)).toContainText(name);
    await page.getByRole("button", { name: "ลบไฟล์ b.pdf" }).click();
    await expect(page.locator(form.count)).toContainText("4 ไฟล์");

    // A save that fails names the file and keeps every chosen file for the next try.
    await page.route(form.endpoint, (route) => route.fulfill({ status: 503, json: { error: "บันทึกไฟล์ d.pdf ไม่สำเร็จ" } }), { times: 1 });
    await page.locator(form.saveButton).click();
    await expect(page.locator(form.status)).toContainText("d.pdf");
    await expect(page.locator(form.count)).toContainText("4 ไฟล์");

    const saved = await form.save(document);
    const stored = Object.values(saved.evidenceFiles || saved.payload?.evidenceFiles || {}).flat();
    expect(names(stored.map((file) => ({ name: file.originalName }))).sort()).toEqual(["a.pdf", "c.pdf", "d.pdf", "e.pdf"]);
    await document.reload?.();
    if (!document.reload) await document.open();
    for (const file of stored) await expect(page.locator("body")).toContainText(file.storedName);

    // A saved file leaves the draft at the next save. Until then it can be kept.
    const gone = stored.find((file) => file.originalName === "c.pdf").storedName;
    const removeButtons = page.getByRole("button", { name: /^ลบไฟล์/ });
    await expect(removeButtons).toHaveCount(4);
    await page.getByRole("button", { name: `ลบไฟล์ ${gone}` }).click();
    await expect(page.getByText("จะลบเมื่อบันทึก")).toHaveCount(1);
    await page.getByRole("button", { name: `ยกเลิกการลบไฟล์ ${gone}` }).click();
    await expect(removeButtons).toHaveCount(4);
    await page.getByRole("button", { name: `ลบไฟล์ ${gone}` }).click();
    await input.setInputFiles([pdf("f.pdf")]);
    await form.save(document);
    await document.reload?.();
    if (!document.reload) await document.open();
    await expect(removeButtons).toHaveCount(4);
    await expect(page.locator("body")).not.toContainText(gone);
    const after = await document.detail();
    const left = Object.values(after.evidenceFiles || after.payload?.evidenceFiles || {}).flat();
    expect(left.map((file) => file.originalName).sort()).toEqual(["a.pdf", "d.pdf", "e.pdf", "f.pdf"]);
    expect(new Set(left.map((file) => file.storedName)).size).toBe(4);
    expect(left.map((file) => file.storedName)).not.toContain(gone);

    // Once it is sent for approval its files stay, on the page and through the API.
    await document.submit();
    await document.reload?.();
    if (!document.reload) await document.open();
    await expect(page.locator("body")).toContainText(left[0].storedName);
    await expect(removeButtons).toHaveCount(0);
    const sent = await document.detail();
    const refused = await page.request.post(form.submitEndpoint, { multipart: { payload: JSON.stringify({ ...sent.payload, documentKind: kind, removedEvidenceFiles: [left[0].storedName] }) } });
    expect(refused.status()).toBe(409);
    expect((await refused.json()).error).toContain("เฉพาะเอกสารที่เป็นแบบร่าง");
    const kept = await document.detail();
    expect(Object.values(kept.evidenceFiles || kept.payload?.evidenceFiles || {}).flat()).toHaveLength(4);
  });
}

test("a possible repeat waits for the submitter and then warns the approver", async ({ browser, authenticatedPage: page, localApp }) => {
  const values = { title: "บิลแรก", purpose: "ทดสอบซ้ำ", vendor: "ร้านซ้ำ", beforeVat: "321" };
  const first = new ExpenseRequestPage(page);
  await first.open();
  await first.fill(values);
  await first.saveDraft();
  await first.submit();

  const second = new ExpenseRequestPage(page);
  await second.open();
  await second.fill({ ...values, title: "บิลที่สอง" });
  await second.saveDraft();
  await second.reload();
  const send = async () => {
    await page.locator("#submitRequest").click();
    await page.locator("#workflowReviewConfirm").click();
  };
  const dialog = page.getByRole("dialog", { name: "บิลนี้อาจเคยเบิกแล้ว" });
  await send();
  await expect(dialog).toContainText(first.requestNo);
  await dialog.getByRole("button", { name: "กลับไปตรวจสอบ" }).click();
  await expect(page.locator("#saveStatus")).toContainText("อาจเคยเบิกแล้ว");
  expect((await second.detail()).status).toBe("draft");
  await send();
  await dialog.getByRole("button", { name: "ไม่ซ้ำ ส่งต่อ" }).click();
  await expect(page.locator("#saveStatus")).toContainText("ส่งตรวจอนุมัติแล้ว");

  const accounting = await ExpenseRequestPage.accountingPage(browser, localApp);
  try {
    await new ExpenseRequestPage(accounting, second.requestNo).open();
    await expect(accounting.locator("#expenseDuplicateNotice")).toContainText(first.requestNo);
    await expect(accounting.locator("#approveRequest")).toBeVisible();
  } finally { await accounting.context().close(); }

  // Another seller is no repeat.
  const third = new ExpenseRequestPage(page);
  await third.open();
  await third.fill({ ...values, title: "คนละร้าน", vendor: "ร้านอื่น" });
  await page.locator('[name="lineVendor"]').first().fill("ร้านอื่น");
  await third.saveDraft();
  await third.submit();
  await expect(page.locator("#expenseDuplicateNotice")).toHaveCount(0);
});

test("a repeated substitute receipt waits for the submitter", async ({ authenticatedPage: page }) => {
  const open = async (title) => {
    const receipt = new SubstituteReceiptPage(page);
    await receipt.open();
    await receipt.fill({ receiptType: "general_expense", title, vendor: "ร้านรับรองซ้ำ", quantity: "1", unitCost: "432" });
    await page.locator("#requesterName").fill("Employee A");
    await page.locator("#businessPurpose").fill("ทดสอบซ้ำ");
    await receipt.addEvidence("paymentSlip", "slip.pdf", `%PDF-1.4 ${title}`);
    await receipt.saveDraft();
    return receipt;
  };
  const send = async () => {
    await page.locator("#submitForApproval").click();
    await page.locator("#workflowReviewConfirm").click();
  };
  const first = await open("ใบแรก");
  await send();
  await expect(page.locator("#substituteReceiptStatus")).toContainText("ส่งตรวจอนุมัติ");
  const second = await open("ใบที่สอง");
  const dialog = page.getByRole("dialog", { name: "บิลนี้อาจเคยเบิกแล้ว" });
  await send();
  await expect(dialog).toContainText(first.receiptNo);
  await dialog.getByRole("button", { name: "กลับไปตรวจสอบ" }).click();
  await expect(page.locator("#substituteReceiptStatus")).toContainText("อาจเคยเบิกแล้ว");
  expect((await second.detail()).status).toBe("draft");
  await send();
  await dialog.getByRole("button", { name: "ไม่ซ้ำ ส่งต่อ" }).click();
  await expect(page.locator("#substituteReceiptStatus")).toContainText("ส่งตรวจอนุมัติ");
  await page.goto(`/substitute-receipt?receiptNo=${second.receiptNo}`);
  await expect(page.locator("#expenseDuplicateNotice")).toContainText(first.receiptNo);
});

test("a set shows its bills read-only, can be sent back, corrected and submitted again", async ({ ownerPage: page, localApp }) => {
  const call = async (data) => {
    const response = await page.request.post("/api/expense-assistant", { headers: { "x-expense-key": localApp.expenseKey }, data });
    return { status: response.status(), ...(await response.json()) };
  };
  const ok = async (data) => { const result = await call(data); expect(result.status, JSON.stringify(result).slice(0, 500)).toBeLessThan(300); return result; };
  const bill = (number, more = {}) => ({ documentNo: `SET-${number}`, vendorName: `ร้านชุด ${number}`, expenseDate: `2026-09-0${number}`, category: "ค่าส่ง/ขนส่ง", purpose: `ส่งของ ${number}`, amountBeforeVat: "100.00", vatAmount: "7.00", paidAmount: "107.00", ...more });
  const save = (batchId, number, more) => ok({ action: "set_save_bill", batchId, billId: String(number), bill: bill(number, more), files: [{ name: `set-${number}.png`, dataBase64: Buffer.concat([png, Buffer.from(String(number))]).toString("base64"), evidenceType: "receipt" }] });

  await configureSigning(page, localApp.baseUrl);
  const made = await ok({ action: "set_create", templateId: "director_expense_transfer", title: "งวดทดสอบ", accountingMonth: "2026-09", businessPurpose: "ค่าใช้จ่ายประจำเดือน", requesterName: "Owner" });
  const { batchId } = made;
  await save(batchId, 5);
  let set = await save(batchId, 6);
  set = await ok({ action: "set_create_draft", batchId, revision: set.revision, confirmManual: true });
  const request = new ExpenseRequestPage(page, set.steps[0].documentNo);
  await request.open();
  const table = page.locator("#expenseSetBills");
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await expect(table).toContainText("2026-09-05");
  await expect(table).toContainText("SET-6");
  // No file is attached to the request itself yet.
  await expect(table.locator("tbody tr td:last-child")).toHaveText(["-", "-"]);
  // The approver reads here which document shows the evidence, as in the PDFs.
  const evidence = page.locator("#expenseSetEvidence");
  await expect(evidence).toHaveText("หลักฐานแนบกับ: ใบรับรองแทนใบเสร็จรับเงิน 2 ไฟล์");
  const place = (billId, step) => call({ action: "set_arrange", batchId, moves: [{ billId, step }] });
  expect((await place("6", 1)).status).toBe(200);
  await request.reload();
  await expect(evidence).toHaveText("หลักฐานแนบกับ: ใบรับรองแทนใบเสร็จรับเงิน 1 ไฟล์ · ใบเบิกนี้ 1 ไฟล์ (A1-002)");
  await expect(table.locator("tbody tr td:last-child")).toHaveText(["-", "A1-002"]);
  await expect(page.locator("#saveDraft")).toBeHidden();
  await expect(page.locator("#submitRequest")).toBeHidden();
  await expect(page.locator("#addLine")).toBeHidden();

  await ok({ action: "prepare", batchId });
  await request.reload();
  await request.reject("บิล 6 ยอดผิด");
  // The draft is open again, but only for the set tools.
  await request.reload();
  await expect(page.locator("#submitRequest")).toBeHidden();
  await save(batchId, 6, { amountBeforeVat: "200.00", vatAmount: "14.00", paidAmount: "214.00" });
  await ok({ action: "prepare", batchId });
  await request.reload();
  await expect(table).toContainText("214.00");
  const detail = await request.detail();
  expect(detail.status).toBe("pending_approval");
  expect(detail.rejectionReason || detail.payload?.rejectionReason || "").toBe("");
  expect((await call({ action: "set_remove", batchId, billId: "6" })).status).toBe(409);
  expect((await place("6", 2)).status).toBe(409);
  await request.reload();
  await expect(evidence).toContainText("ใบเบิกนี้ 1 ไฟล์ (A1-002)");
});

test("a set waits for the owner's decision after reload, and the web cannot close its voucher without the slip", async ({ ownerPage: page, localApp }) => {
  const call = async (data) => {
    const response = await page.request.post("/api/expense-assistant", { headers: { "x-expense-key": localApp.expenseKey }, data });
    return { ...(await response.json()), httpStatus: response.status() };
  };
  const ok = async (data) => { const result = await call(data); expect(result.httpStatus, JSON.stringify(result).slice(0, 500)).toBeLessThan(300); return result; };
  await configureSigning(page, localApp.baseUrl);
  const { batchId } = await ok({ action: "set_create", templateId: "director_expense_transfer", title: "ชุดรอเจ้าของ", accountingMonth: "2026-09", businessPurpose: "ค่าใช้จ่ายประจำเดือน", requesterName: "Owner" });
  const set = await ok({ action: "set_save_bill", batchId, billId: "1", files: [{ name: "one.png", dataBase64: png.toString("base64"), evidenceType: "receipt" }],
    bill: { documentNo: "WAIT-1", vendorName: "ร้านรอ", expenseDate: "2026-09-01", category: "ค่าส่ง/ขนส่ง", purpose: "ส่งของ", amountBeforeVat: "100.00", vatAmount: "7.00", paidAmount: "107.00" } });
  await ok({ action: "set_create_draft", batchId, revision: set.revision, confirmManual: true });
  const prepared = await ok({ action: "prepare", batchId });
  // The account behind this key is an employee, so the server decides nothing for it.
  const refused = await call({ action: "set_approve", batchId, setReviewToken: prepared.approval.setReviewToken, netPayment: prepared.approval.netPayment, confirmApproval: true });
  expect(refused).toMatchObject({ httpStatus: 403, code: "AUTH_FORBIDDEN" });
  const request = new ExpenseRequestPage(page, prepared.documents[0].documentNo);
  await request.open();
  await request.reload();
  expect((await request.detail()).status).toBe("pending_approval");

  // The server dates the certificate and the voucher: read-only on the web in both API shapes.
  const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const voucher = new WorkflowDocumentPage(page, "payment_voucher", prepared.voucherDraft.documentNo);
  const certificateNo = prepared.documents.find(d => d.documentKind === "substitute_receipt").documentNo;
  for (const [address, api, field, date] of [
    [`/substitute-receipt?receiptNo=${certificateNo}`, `/api/substitute-receipts/${certificateNo}`, "#receiptDate", today],
    [`/workflow-document?documentKind=payment_voucher&documentNo=${voucher.documentNo}`, `/api/workflow-documents/payment_voucher/${voucher.documentNo}`, "#documentDate", ""],
  ]) for (const flat of [false, true]) {
    if (flat) await page.route(`**${api}`, async route => {
      const response = await route.fetch(), { payload, ...record } = await response.json();
      await route.fulfill({ response, json: { ...payload, ...record } });
    });
    await page.goto(address);
    await page.reload();
    await expect(page.locator("#setDateHint")).toBeVisible();
    await expect(page.locator(field)).toHaveValue(date);
    await expect(page.locator(field)).not.toBeEditable();
    if (flat) await page.unroute(`**${api}`);
  }
  // Saving the draft leaves the date to the slip.
  await voucher.open();
  await expect(page.locator("#setDateHint")).toBeVisible();
  await voucher.save();
  await voucher.reload();
  await expect(page.locator("#documentDate")).toHaveValue("");
  await voucher.submit();
  await voucher.approve();
  const byHand = await page.request.post(`/api/workflow-documents/payment_voucher/${voucher.documentNo}/complete`, { data: {} });
  expect(byHand.status()).toBe(409);
  expect((await byHand.json()).error).toContain("ปิดด้วยสลิปโอนเงิน");
  await voucher.open();
  await voucher.reload();
  const saved = await voucher.detail();
  expect((saved.payload || saved).status).toBe("approved");
  expect((saved.payload || saved).transferProof).toBeUndefined();
  await expect(page.locator("#lateSlip")).toBeHidden();
});

// An approver applies to the whole app and stays there, so this test has its own.
const alone = test.extend({
  ownApp: async ({}, use, info) => {
    const app = await createE2EEnvironment({ workerIndex: info.workerIndex });
    try { await use(app); } finally { await app.stop(); }
  },
});
alone("the web warns before sending and before approving a set document while no approver is set", async ({ browser, ownApp }) => {
  const context = await browser.newContext({ baseURL: ownApp.baseUrl });
  await context.addCookies([{ ...sessionCookie(createTestSession({ ...ownApp.users.owner, secret: "e2e-test-session-secret-012345678901234567890123" })), url: ownApp.baseUrl }]);
  const page = await context.newPage();
  const ok = async (data) => {
    const response = await page.request.post("/api/expense-assistant", { headers: { "x-expense-key": ownApp.expenseKey }, data });
    const body = await response.json();
    expect(response.status(), JSON.stringify(body).slice(0, 500)).toBeLessThan(300);
    return body;
  };
  await configureSigning(page, ownApp.baseUrl);
  const { batchId } = await ok({ action: "set_create", templateId: "director_expense_transfer", title: "ชุดไม่มีผู้อนุมัติ", accountingMonth: "2026-09", businessPurpose: "ค่าใช้จ่ายประจำเดือน", requesterName: "Owner" });
  const set = await ok({ action: "set_save_bill", batchId, billId: "1", files: [{ name: "one.png", dataBase64: png.toString("base64"), evidenceType: "receipt" }],
    bill: { documentNo: "WARN-1", vendorName: "ร้านเตือน", expenseDate: "2026-09-01", category: "ค่าส่ง/ขนส่ง", purpose: "ส่งของ", amountBeforeVat: "100.00", vatAmount: "7.00", paidAmount: "107.00" } });
  await ok({ action: "set_create_draft", batchId, revision: set.revision, confirmManual: true });
  const prepared = await ok({ action: "prepare", batchId });
  const warning = page.locator("#workflowReviewDialog .workflow-review-warning");
  const expectWarning = async () => {
    await expect(warning).toContainText("ยังไม่ได้ตั้งผู้อนุมัติ");
    await expect(warning).toContainText("ช่องผู้อนุมัติใน PDF จะว่าง");
    await expect(warning.getByRole("link")).toHaveAttribute("href", "/company-settings");
  };
  const requestNo = prepared.documents[0].documentNo;
  const request = new ExpenseRequestPage(page, requestNo);
  const voucher = new WorkflowDocumentPage(page, "payment_voucher", prepared.voucherDraft.documentNo);

  await request.open();
  await page.locator("#approveRequest").click();
  await expectWarning();
  await page.keyboard.press("Escape");
  // The same from a flattened cloud record.
  const detailRoute = `**/api/expense-requests/${requestNo}`;
  await page.route(detailRoute, async (route) => {
    const response = await route.fetch();
    const { payload, ...record } = await response.json();
    await route.fulfill({ response, json: { ...record, ...payload } });
  });
  await request.reload();
  await page.locator("#approveRequest").click();
  await expectWarning();
  await page.keyboard.press("Escape");
  await page.unroute(detailRoute);

  await voucher.open();
  await page.locator("#submitWorkflowDocument").click();
  await expectWarning();
  await page.locator("#workflowReviewConfirm").click();
  await expect.poll(async () => { const saved = await voucher.detail(); return (saved.payload || saved).status; }).toMatch(/submitted|pending_approval/);

  // Once the owner sets an approver, the warning is gone.
  const { revision } = await (await page.request.get("/api/document-approvers")).json();
  const saved = await page.request.post("/api/document-approvers", { headers: { origin: ownApp.baseUrl }, data: { revision, approver: { userId: "owner-1", name: "ผู้อนุมัติ ตัวอย่าง", position: "กรรมการ", documentKinds: ["expense_request", "substitute_receipt", "payment_voucher"], startDate: "2026-01-01" } } });
  expect(saved.status(), await saved.text()).toBe(200);
  await request.reload();
  const checked = page.waitForResponse((response) => response.url().endsWith(`/api/expense-requests/${requestNo}`));
  await page.locator("#approveRequest").click();
  await checked;
  await expect(page.locator("#workflowReviewDialog")).toBeVisible();
  await expect(warning).toHaveCount(0);
  await context.close();
});
