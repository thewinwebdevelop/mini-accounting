import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";
import { createE2EEnvironment } from "../fixtures/app-server.fixture.mjs";
import { createTestSession, sessionCookie } from "../fixtures/auth.fixture.mjs";

const SECRET = "e2e-test-session-secret-012345678901234567890123";
const pdfText = bytes => execFileSync(process.env.SWEET_HOUSE_PYTHON || "python3", ["-c",
  "import io,sys; from pypdf import PdfReader; sys.stdout.buffer.write('\\n'.join(p.extract_text() or '' for p in PdfReader(io.BytesIO(sys.stdin.buffer.read())).pages).encode())"],
{ input: bytes, encoding: "utf8" });

// The setting applies to the whole app, so this test has its own.
let app;
test.beforeEach(async ({}, info) => { app = await createE2EEnvironment({ workerIndex: info.workerIndex }); });
test.afterEach(async () => { await app?.stop(); });

async function open(browser, persona) {
  const context = await browser.newContext({ baseURL: app.baseUrl });
  await context.addCookies([{ ...sessionCookie(createTestSession({ ...app.users[persona], secret: SECRET })), url: app.baseUrl }]);
  return context.newPage();
}
const origin = () => ({ origin: new URL(app.baseUrl).origin });
const post = (page, url, data = {}) => page.request.post(url, { headers: origin(), data });
const detail = async (page, no) => (await page.request.get(`/api/expense-requests/${no}`)).json();
const printed = async (page, no) => pdfText(await (await page.request.get((await detail(page, no)).pdfFiles[0].url)).body());

test("the owner names approvers, only they approve, and the printed name stays with the document", async ({ browser }) => {
  test.setTimeout(120000);
  const [first, second] = app.manifest.documents.map(document => document.documentNo);
  const owner = await open(browser, "owner");
  const accounting = await open(browser, "accounting");
  const admin = await open(browser, "admin");

  // Nobody but the owner sees or changes the setting, not even an admin.
  const refused = admin.waitForResponse(response => response.url().endsWith("/api/document-approvers"));
  await admin.goto("/company-settings");
  expect((await refused).status()).toBe(403);
  await expect(admin.locator("#companySettingsForm")).toBeVisible();
  await expect(admin.locator("#approverPanel")).toBeHidden();
  expect((await post(admin, "/api/document-approvers", { revision: 0, approver: null })).status()).toBe(403);
  expect((await post(admin, "/api/company-positions", { revision: 0, label: "x" })).status()).toBe(403);

  await owner.goto("/company-settings");
  await expect(owner.locator("#approverList")).toContainText("ยังไม่ได้กำหนดผู้อนุมัติ");
  const form = owner.locator("#approverForm");
  const cancel = owner.getByRole("button", { name: "ยกเลิกการแก้ไข" });
  await expect(cancel).toBeHidden();
  await form.getByLabel("ชื่อ-นามสกุลที่พิมพ์ในเอกสาร").fill("สมชาย ทดสอบ");
  await owner.locator('#positionForm [name="label"]').fill("ผู้จัดการทดสอบ");
  await owner.getByRole("button", { name: "เพิ่มตำแหน่ง" }).click();
  await expect(owner.locator("#positionList")).toContainText("ผู้จัดการทดสอบ");
  await expect(form.getByLabel("ชื่อ-นามสกุลที่พิมพ์ในเอกสาร")).toHaveValue("สมชาย ทดสอบ");
  await expect(owner.locator('#positionOptions option[value="ผู้จัดการทดสอบ"]')).toHaveCount(1);
  await form.getByLabel("ตำแหน่งที่พิมพ์ในเอกสาร").fill("ผู้จัดการทดสอบ");
  await form.locator('[name="userId"]').selectOption("accounting-1");
  await expect(form.locator('option[value="employee-a"]')).toHaveCount(0);
  await expect(form.locator('[name="documentKinds"]')).toHaveCount(7);
  await form.getByRole("button", { name: "บันทึกผู้อนุมัติ" }).click();
  await expect(owner.locator("#approverMessage")).toHaveText("เลือกประเภทเอกสารอย่างน้อย 1 ประเภท");
  await form.getByLabel("ใบเบิก").check();
  await form.locator('[name="startDate"]').fill("2026-01-01");
  await form.getByRole("button", { name: "บันทึกผู้อนุมัติ" }).click();
  await expect(owner.locator("#approverMessage")).toHaveText("บันทึกผู้อนุมัติแล้ว");

  await owner.reload();
  const card = owner.locator(".approver");
  await expect(card).toHaveCount(1);
  for (const text of ["สมชาย ทดสอบ", "ตำแหน่ง ผู้จัดการทดสอบ", "บัญชี Accounting", "ตั้งแต่ 2026-01-01 ไม่มีวันสิ้นสุด"]) await expect(card).toContainText(text);
  await expect(owner.locator("#approverHistory li")).toHaveCount(2);
  await expect(owner.locator("#approverHistory li").first()).toContainText("Owner: เพิ่มผู้อนุมัติ: สมชาย ทดสอบ");
  const overflow = await owner.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  // The role alone is no longer enough.
  const denied = await post(owner, `/api/expense-requests/${first}/approve`);
  expect(denied.status()).toBe(403);
  expect((await denied.json()).error).toContain("ไม่ใช่ผู้มีสิทธิ์อนุมัติ");
  expect((await detail(owner, first)).payload.status).toBe("pending_approval");

  expect((await post(accounting, `/api/expense-requests/${first}/approve`)).status()).toBe(200);
  const snapshot = { userId: "accounting-1", name: "สมชาย ทดสอบ", position: "ผู้จัดการทดสอบ" };
  expect((await detail(owner, first)).payload).toMatchObject({ status: "approved", approvedBy: "Accounting", approverSnapshot: snapshot });
  const text = await printed(owner, first);
  expect(text).toContain("(สมชาย ทดสอบ)");
  expect(text).toContain("ตำแหน่ง: ผู้จัดการทดสอบ");
  expect(text).not.toContain("accounting-1");

  // A second approver, then a new name for the first one.
  await form.getByLabel("ชื่อ-นามสกุลที่พิมพ์ในเอกสาร").fill("เจ้าของ ทดสอบ");
  await form.getByLabel("ตำแหน่งที่พิมพ์ในเอกสาร").fill("ตำแหน่งสอง");
  await form.locator('[name="userId"]').selectOption("owner-1");
  await form.getByLabel("ใบเบิก").check();
  await form.locator('[name="startDate"]').fill("2026-01-01");
  await form.getByRole("button", { name: "บันทึกผู้อนุมัติ" }).click();
  await expect(card).toHaveCount(2);
  await owner.getByRole("button", { name: "แก้ไข สมชาย ทดสอบ" }).click();
  await expect(cancel).toBeVisible();
  await form.getByLabel("ชื่อ-นามสกุลที่พิมพ์ในเอกสาร").fill("ชื่อใหม่ ทดสอบ");
  await form.getByRole("button", { name: "บันทึกผู้อนุมัติ" }).click();
  await expect(card.first()).toContainText("ชื่อใหม่ ทดสอบ");

  // Approving again and completing both draw the PDF again. The locked name stays.
  expect((await post(accounting, `/api/expense-requests/${first}/approve`)).status()).toBe(200);
  expect((await post(accounting, `/api/expense-requests/${first}/complete`)).status()).toBe(200);
  expect((await detail(owner, first)).payload).toMatchObject({ status: "completed", approverSnapshot: snapshot });
  const redrawn = await printed(owner, first);
  expect(redrawn).toContain("(สมชาย ทดสอบ)");
  expect(redrawn).not.toContain("ชื่อใหม่");

  // Without an approver the role decides again and the name stays blank.
  for (const name of ["ชื่อใหม่ ทดสอบ", "เจ้าของ ทดสอบ"]) {
    owner.once("dialog", dialog => dialog.accept());
    await owner.getByRole("button", { name: `ลบ ${name}` }).click();
    await expect(owner.getByRole("button", { name: `ลบ ${name}` })).toHaveCount(0);
  }
  expect((await post(admin, `/api/expense-requests/${second}/approve`)).status()).toBe(200);
  expect((await detail(owner, second)).payload.approverSnapshot).toBeUndefined();
  expect(await printed(owner, second)).not.toContain("ตำแหน่ง:");
  for (const page of [owner, accounting, admin]) await page.context().close();
});

test("one approver covers every document kind, and goods enter the stock only after that approval", async ({ browser }, info) => {
  test.setTimeout(180000);
  const owner = await open(browser, "owner");
  const accounting = await open(browser, "accounting");
  const ok = async (page, url, options) => {
    const response = await page.request.post(url, { headers: origin(), ...options });
    expect(response.ok(), `${url}: ${await response.text()}`).toBe(true);
    return response.json();
  };

  await owner.goto("/company-settings");
  const form = owner.locator("#approverForm");
  const kinds = form.locator('[name="documentKinds"]');
  const count = owner.locator("#approverKindCount");
  await form.getByLabel("ชื่อ-นามสกุลที่พิมพ์ในเอกสาร").fill("สมชาย ทดสอบ");
  await form.getByLabel("ตำแหน่งที่พิมพ์ในเอกสาร").fill("ผู้จัดการทดสอบ");
  await form.locator('[name="userId"]').selectOption("accounting-1");
  await form.locator('[name="startDate"]').fill("2026-01-01");
  await expect(count).toHaveText("เลือก 0 จาก 7 ประเภท");
  // Every choice is one comfortable tap, also on a phone.
  for (const target of [...await form.locator("#approverKinds .check").all(), form.locator("#checkAllKinds"), form.locator("#clearKinds")]) {
    expect((await target.boundingBox()).height).toBeGreaterThanOrEqual(44);
  }
  await form.getByText("ใบสั่งซื้อ", { exact: true }).click();
  await expect(count).toHaveText("เลือก 1 จาก 7 ประเภท");
  await form.getByRole("button", { name: "เลือกทั้งหมด" }).click();
  await expect(count).toHaveText("เลือก 7 จาก 7 ประเภท");
  await form.getByRole("button", { name: "ล้าง", exact: true }).click();
  await expect(form.locator('[name="documentKinds"]:checked')).toHaveCount(0);
  await form.getByRole("button", { name: "เลือกทั้งหมด" }).click();
  await form.locator("fieldset").screenshot({ path: info.outputPath("approver-kinds.png") });
  expect(await owner.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await form.getByRole("button", { name: "บันทึกผู้อนุมัติ" }).click();
  await expect(owner.locator("#approverMessage")).toHaveText("บันทึกผู้อนุมัติแล้ว");
  await expect(kinds.first()).not.toBeChecked();
  await owner.getByRole("button", { name: "แก้ไข สมชาย ทดสอบ" }).click();
  await expect(count).toHaveText("เลือก 7 จาก 7 ประเภท");

  const { product } = await ok(owner, "/api/inventory/products", { data: { productCode: "APPROVER", name: "Approver fixture", category: "เสื้อ" } });
  const { stockSku } = await ok(owner, "/api/inventory/stock-skus", { data: { productId: product.id, sku: "APPROVER-M", defaultUnitCost: "100" } });
  const stock = async () => (await owner.request.get(`/api/inventory/stock-card?stockSkuId=${stockSku.id}`)).json();
  const transaction = await ok(owner, "/api/workflow-transactions", { data: { templateId: "stock_no_tax_invoice_company_bank", accountingMonth: "2026-10", title: "Approver fixture" } });
  const snapshot = { userId: "accounting-1", name: "สมชาย ทดสอบ", position: "ผู้จัดการทดสอบ" };

  for (const documentKind of ["purchase_order", "payment_voucher", "cash_spend_declaration", "payee_acknowledgement", "goods_receipt"]) {
    const isGoods = documentKind === "goods_receipt";
    const { documentNo } = await ok(owner, "/api/workflow-documents", { multipart: { payload: JSON.stringify({
      documentKind, accountingMonth: "2026-10", documentDate: "2026-10-09", title: "Approver fixture", businessPurpose: "ทดสอบผู้อนุมัติ",
      requesterName: "ผู้จัดทำ ทดสอบ", payeeName: "ผู้รับเงิน ทดสอบ", vendorName: "ผู้ขาย ทดสอบ",
      approverSnapshot: { userId: "x", name: "ชื่อปลอม", position: "x" },
      ...(isGoods && { receivedDate: "2026-10-12", transactionNo: transaction.transactionNo, workflowStepId: transaction.templateSnapshot.documentSteps.at(-1).stepId }),
      lines: [{ stockSkuId: isGoods ? String(stockSku.id) : "", sku: isGoods ? stockSku.sku : "", description: "รายการทดสอบ", quantity: "3", unitCost: "100", vatMode: "none" }],
    }) } });
    const api = `/api/workflow-documents/${documentKind}/${documentNo}`;
    const read = async () => (await owner.request.get(api)).json();
    await ok(owner, `${api}/submit`, { data: {} });

    const denied = await post(owner, `${api}/approve`);
    expect(denied.status(), documentKind).toBe(403);
    expect((await denied.json()).error).toContain("ไม่ใช่ผู้มีสิทธิ์อนุมัติ");
    // Closing the document cannot be used to go around the approver.
    expect((await post(owner, `${api}/complete`)).ok(), documentKind).toBe(false);
    expect((await read()).payload.status).toBe("pending_approval");
    expect((await read()).payload.approverSnapshot).toBeUndefined();

    if (isGoods) {
      const press = async page => {
        await page.goto(`/workflow-document?documentKind=${documentKind}&documentNo=${documentNo}`);
        await page.locator("#approveWorkflowDocument").click();
        await page.locator("#workflowReviewConfirm").click();
      };
      await press(owner);
      await expect(owner.locator("#workflowDocumentStatus")).toContainText("ไม่ใช่ผู้มีสิทธิ์อนุมัติ");
      expect((await stock()).movements).toHaveLength(0);
      await press(accounting);
      await expect(accounting.locator("#workflowDocumentStatus")).toContainText("รับสินค้าเข้าคลัง 1 รายการ");
      for (const action of ["approve", "complete", "complete"]) await post(accounting, `${api}/${action}`);
      const { balance, movements } = await stock();
      expect([Number(balance.quantityOnHand), movements.length]).toEqual([3, 1]);
    } else {
      await ok(accounting, `${api}/approve`, { data: {} });
    }
    const saved = await read();
    expect(saved.payload).toMatchObject({ status: isGoods ? "completed" : "approved", approverSnapshot: snapshot });
    const bytes = await (await owner.request.get(saved.pdfFiles[0].url)).body();
    await writeFile(info.outputPath(`${documentKind}.pdf`), bytes);
    const text = pdfText(bytes);
    expect(text).toMatch(/\(สมชาย ทดสอบ\)\s*ลงชื่อผู้อนุมัติ/);
    expect(text).toContain("ตำแหน่ง: ผู้จัดการทดสอบ");
    expect(text).not.toContain("ชื่อปลอม");
  }
  for (const page of [owner, accounting]) await page.context().close();
});
