import { test, expect } from "@playwright/test";
import { createE2EEnvironment } from "../fixtures/app-server.fixture.mjs";
import { createTestSession, sessionCookie } from "../fixtures/auth.fixture.mjs";
import { ExpenseRequestPage } from "../pages/expense-request.page.mjs";
import { WorkflowDocumentPage } from "../pages/workflow-document.page.mjs";
import { pdfText } from "../fixtures/pdf-text.mjs";

const SECRET = "e2e-test-session-secret-012345678901234567890123";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAATElEQVR4nO3NsQHAMAzDMIf//+yu0QPMUOEBnN2dF3iyTmMRZnZrrMGrUmMNXpUaa/Cq1FiDV6XGGrwqNdbgVamxBq9KjTV41fw8/gCD6wNNCJl4CAAAAABJRU5ErkJggg==", "base64");
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(new Date());

// The names apply to the whole app, so these tests have their own.
let app;
test.beforeEach(async ({}, info) => { app = await createE2EEnvironment({ workerIndex: info.workerIndex }); });
test.afterEach(async () => { await app?.stop(); });

async function open(browser, persona) {
  const context = await browser.newContext({ baseURL: app.baseUrl });
  await context.addCookies([{ ...sessionCookie(createTestSession({ ...app.users[persona], secret: SECRET })), url: app.baseUrl }]);
  return context.newPage();
}
const post = (page, url, data = {}) => page.request.post(url, { headers: { origin: new URL(app.baseUrl).origin }, data });
const payloadOf = async (page, no) => { const body = await (await page.request.get(`/api/expense-requests/${no}`)).json(); return { ...body, ...body.payload }; };
const printed = async (page, no) => pdfText(await (await page.request.get((await payloadOf(page, no)).pdfFiles[0].url)).body());

async function nameSigner(page, role, name, position, userId) {
  const form = page.locator("#signerForm");
  await form.locator('[name="role"]').selectOption(role);
  await form.locator('[name="name"]').fill(name);
  await form.locator('[name="position"]').fill(position);
  await form.locator('[name="userId"]').selectOption(userId);
  await form.locator('[name="startDate"]').fill("2026-01-01");
  await form.getByRole("button", { name: "บันทึกชื่อในเอกสาร" }).click();
}
async function fillAccount(page, accountNo) {
  await page.getByLabel("ธนาคาร", { exact: true }).fill("ธนาคารตัวอย่าง");
  await page.getByLabel("เลขที่บัญชี", { exact: true }).fill(accountNo);
  await page.getByLabel("ชื่อบัญชี", { exact: true }).fill("Owner");
  await page.getByRole("button", { name: "บันทึกบัญชีรับเงิน" }).click();
}

test("a monthly set waits for the names and the account, then the named reviewer confirms it on the web", async ({ browser }) => {
  test.setTimeout(180000);
  const owner = await open(browser, "owner");
  const accounting = await open(browser, "accounting");
  const call = async data => {
    const response = await owner.request.post("/api/expense-assistant", { headers: { "x-expense-key": app.expenseKey }, data });
    return { ...(await response.json()), code: response.status() };
  };
  const ok = async data => { const result = await call(data); expect(result.code, JSON.stringify(result).slice(0, 500)).toBeLessThan(300); return result; };
  const made = await ok({ action: "set_create", templateId: "director_expense_transfer", title: "งวดลงชื่อ", accountingMonth: "2026-09", businessPurpose: "ค่าใช้จ่ายประจำเดือน", requesterName: "Owner" });
  const { batchId, refId } = made;
  expect(refId).toBe("EXP20260901");
  const saved = await ok({ action: "set_save_bill", batchId, billId: "1", bill: { documentNo: "SIGN-1", vendorName: "ร้านลงชื่อ", expenseDate: "2026-09-05", category: "ค่าส่ง/ขนส่ง", purpose: "ส่งของ", amountBeforeVat: "100.00", vatAmount: "7.00", paidAmount: "107.00" },
    files: [{ name: "sign.png", dataBase64: png.toString("base64"), evidenceType: "receipt" }] });
  const draft = await ok({ action: "set_create_draft", batchId, revision: saved.revision, confirmManual: true });
  const requestNo = draft.steps[0].documentNo;
  expect((await owner.request.get(`/api/expense-drafts/${requestNo}`)).status()).toBe(200);
  const blocked = await call({ action: "prepare", batchId });
  expect(blocked.code).toBe(409);
  for (const part of ["ผู้ตรวจเอกสารบัญชี", "ผู้จ่ายเงิน", "Owner ยังไม่ได้กรอกบัญชีรับเงิน"]) expect(blocked.error).toContain(part);
  expect((await payloadOf(owner, requestNo)).status).toBe("draft");

  await owner.goto("/company-settings");
  await expect(owner.locator("#signerList")).toContainText("ยังไม่ได้กำหนดผู้ตรวจและผู้จ่ายเงิน");
  const message = owner.locator("#signerMessage");
  await nameSigner(owner, "reviewer", "ผู้ตรวจ ตัวอย่าง", "นักบัญชี", "accounting-1");
  await expect(message).toHaveText("บันทึกผู้ตรวจเอกสารบัญชีแล้ว");
  await expect(owner.locator('#signerForm [name="userId"] option[value="employee-a"]')).toHaveCount(0);
  await nameSigner(owner, "reviewer", "ผู้ตรวจ ซ้อน", "นักบัญชี", "owner-1");
  await expect(message).toContainText("ช่วงวันที่ซ้อนกับ");
  await nameSigner(owner, "payer", "ผู้จ่าย ตัวอย่าง", "การเงิน", "owner-1");
  await expect(message).toHaveText("บันทึกผู้จ่ายเงินแล้ว");
  await owner.reload();
  await expect(owner.locator(".signer")).toHaveCount(2);
  await expect(owner.locator("#signerList")).toContainText("ผู้ตรวจเอกสารบัญชี: ผู้ตรวจ ตัวอย่าง");
  await expect(owner.locator("#signerList")).toContainText("ผู้จ่ายเงิน: ผู้จ่าย ตัวอย่าง");
  await expect(owner.locator("#approverHistory")).toContainText("เพิ่มผู้จ่ายเงิน: ผู้จ่าย ตัวอย่าง");
  expect(await owner.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

  await owner.goto("/user-profile");
  const accountMessage = owner.locator("#paymentAccountMessage");
  await expect(accountMessage).toContainText("ยังไม่ได้กรอกบัญชีรับเงิน");
  await fillAccount(owner, "123");
  await expect(accountMessage).toContainText("10-15 หลัก");
  await fillAccount(owner, "000-0-00567-8");
  await expect(accountMessage).toHaveText("บันทึกบัญชีรับเงินแล้ว");
  await fillAccount(owner, "000-0-00123-4");
  await expect(owner.locator("#paymentAccountHistory li")).toHaveCount(2);
  await owner.reload();
  await expect(owner.getByLabel("เลขที่บัญชี", { exact: true })).toHaveValue("0000001234");
  await expect(owner.getByLabel("ธนาคาร", { exact: true })).toHaveValue("ธนาคารตัวอย่าง");
  await owner.locator("#paymentAccountHistory summary").click();
  await expect(owner.locator("#paymentAccountHistory li").last()).toContainText("ลงท้าย 5678");
  await expect(owner.locator("#paymentAccountHistory")).not.toContainText("0000005678");
  expect(await owner.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

  await ok({ action: "prepare", batchId });
  const link = `/expense-request?requestNo=${requestNo}`;
  await owner.goto(link);
  await expect(owner.locator("#signerStatus")).toContainText("ผู้ตรวจ ตัวอย่าง · นักบัญชี · ยังไม่ได้กดตรวจแล้ว");
  await expect(owner.locator("#signerAccount")).toContainText("ธนาคารตัวอย่าง · Owner · เลขที่ 0000001234");
  await expect(owner.locator("#expenseSetBills")).toContainText(refId);
  await expect(owner.locator("#reviewRequest")).toBeHidden();
  expect((await post(owner, `/api/expense-requests/${requestNo}/review`)).status()).toBe(403);

  await accounting.goto(link);
  // The list of bills must not widen the page: on a phone that moved the buttons out of reach.
  expect(await accounting.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await accounting.getByRole("button", { name: "ตรวจแล้ว" }).click();
  await expect(accounting.locator("#signerStatus")).toContainText(`ตรวจแล้ว ${today()}`);
  await accounting.reload();
  await expect(accounting.locator("#signerStatus")).toContainText(`ตรวจแล้ว ${today()}`);
  await expect(accounting.locator("#reviewRequest")).toBeHidden();
  expect((await payloadOf(owner, requestNo)).status).toBe("pending_approval");

  // A new name in the settings does not reach a document that was sent.
  await owner.goto("/company-settings");
  await owner.getByRole("button", { name: "แก้ไขผู้ตรวจเอกสารบัญชี ผู้ตรวจ ตัวอย่าง" }).click();
  await owner.locator('#signerForm [name="name"]').fill("ผู้ตรวจ คนใหม่");
  await owner.getByRole("button", { name: "บันทึกชื่อในเอกสาร" }).click();
  await expect(owner.locator("#signerList")).toContainText("ผู้ตรวจ คนใหม่");
  expect((await post(owner, `/api/expense-requests/${requestNo}/approve`)).status()).toBe(200);
  const text = await printed(owner, requestNo);
  for (const part of ["ผู้ตรวจ ตัวอย่าง", "นักบัญชี", refId, "ลงท้าย 1234", `วันที่ ${today()}`]) expect(text).toContain(part);
  expect(text).not.toMatch(/ผู้ตรวจ คนใหม่|0000001234|ลงชื่อผู้จ่ายเงิน/);

  await owner.goto("/expense-requests");
  const rows = owner.locator("tbody tr");
  await owner.locator("#searchText").fill(refId.toLowerCase());
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(requestNo);
  await expect(rows).toContainText(`Ref ${refId}`);
  await owner.locator("#searchText").fill("EXP20260999");
  await expect(owner.locator("body")).not.toContainText(`Ref ${refId}`);

  for (const page of [owner, accounting]) await page.context().close();
});

test("a daily request and voucher are sent with a warning, and keep a name typed for one document", async ({ browser }) => {
  test.setTimeout(150000);
  const page = await open(browser, "employeeA");
  const request = new ExpenseRequestPage(page);
  await request.open();
  await request.fill({ title: "งานประจำวัน", purpose: "ทดสอบ", vendor: "ร้านประจำวัน", beforeVat: "100" });
  await request.addEvidence("receipt", "daily.pdf", "%PDF-1.4 daily");
  await page.locator("#signerName").fill("มีแต่ชื่อ");
  await page.locator("#submitRequest").click();
  await page.locator("#workflowReviewConfirm").click();
  await expect(page.locator("#saveStatus")).toContainText("กรอกทั้งชื่อและตำแหน่ง");
  await page.locator("#signerPosition").fill("ตำแหน่งเฉพาะใบ");
  const draftSaved = page.waitForResponse((response) => response.url().endsWith("/api/expense-drafts") && response.request().method() === "POST");
  await request.saveDraft();
  expect((await draftSaved).ok()).toBe(true);
  await request.reload();
  await expect(page.locator("#signerName")).toHaveValue("มีแต่ชื่อ");
  await expect(page.locator("#signerPosition")).toHaveValue("ตำแหน่งเฉพาะใบ");
  await request.submit();
  await expect(page.locator("#signerWarnings")).toContainText("ยังไม่ได้กรอกบัญชีรับเงิน");
  await request.reload();
  await expect(page.locator("#signerStatus")).toContainText("มีแต่ชื่อ · ตำแหน่งเฉพาะใบ");
  await expect(page.locator("#reviewRequest")).toBeHidden();
  await expect(page.locator("#signerAccount")).toBeHidden();
  expect((await payloadOf(page, request.requestNo)).signers).toEqual({ reviewer: { name: "มีแต่ชื่อ", position: "ตำแหน่งเฉพาะใบ" } });
  let text = await printed(page, request.requestNo);
  expect(text).toContain("(มีแต่ชื่อ)");
  expect(text).not.toContain("ลงชื่อผู้จ่ายเงิน");

  const voucher = new WorkflowDocumentPage(page, "payment_voucher");
  await voucher.open();
  await voucher.fill({ title: "จ่ายประจำวัน", purpose: "ทดสอบ", vendor: "ร้านประจำวัน", beforeVat: "100", vatMode: "manual", vatAmount: "0", withholdingTax: "0" });
  await page.locator("#requesterRole").fill("ผู้ช่วยทดสอบ");
  await page.locator("#signerName").fill("ผู้จ่าย เฉพาะใบ");
  await page.locator("#signerPosition").fill("การเงินเฉพาะใบ");
  await voucher.save();
  await voucher.reload();
  await expect(page.locator("#requesterRole")).toHaveValue("ผู้ช่วยทดสอบ");
  await expect(page.locator("#signerName")).toHaveValue("ผู้จ่าย เฉพาะใบ");
  await page.locator('[name="evidence_evidence"]').setInputFiles({ name: "slip.png", mimeType: "image/png", buffer: png });
  await page.locator("#submitWorkflowDocument").click();
  await page.locator("#workflowReviewConfirm").click();
  await expect(page.locator("#signerStatus")).toContainText("ผู้จ่ายเงินในเอกสาร: ผู้จ่าย เฉพาะใบ · การเงินเฉพาะใบ");
  text = pdfText(await voucher.pdfBody());
  for (const part of ["ลงชื่อผู้จ่ายเงิน", "(ผู้จ่าย เฉพาะใบ)", "การเงินเฉพาะใบ", "ผู้ช่วยทดสอบ"]) expect(text).toContain(part);

  // Without the typed name the document uses the settings, which have nobody yet.
  const sent = (await voucher.detail()).payload;
  await voucher.reload();
  // The stored name arrives after the page; clearing the field before that does nothing.
  await expect(page.locator("#signerName")).toHaveValue("ผู้จ่าย เฉพาะใบ");
  await page.locator("#signerName").fill("");
  await page.locator("#signerPosition").fill("");
  await voucher.save();
  await expect(page.locator("#signerWarnings")).toContainText("ยังไม่ได้ตั้งผู้จ่ายเงิน");
  await voucher.reload();
  await expect(page.locator("#signerName")).toHaveValue("");
  await expect(page.locator("#signerStatus")).toContainText("ช่องนี้ในเอกสารจะว่าง");
  const resent = (await voucher.detail()).payload;
  expect(resent).toMatchObject({ status: "pending_approval", signers: {} });
  expect(resent.submittedAt > sent.submittedAt).toBe(true);
  expect(resent.statusHistory.at(-1)).toMatchObject({ note: "resubmitted", previousSubmittedAt: sent.submittedAt });
  text = pdfText(await voucher.pdfBody());
  expect(text).toContain("ลงชื่อผู้จ่ายเงิน");
  expect(text).not.toContain("เฉพาะใบ");

  // The goods receiver and the payee have boxes of their own.
  const receipt = new WorkflowDocumentPage(page, "goods_receipt");
  await receipt.open();
  await expect(page.locator("#documentSigners")).toBeHidden();
  await page.locator("#receiverName").fill("ผู้รับของ ทดสอบ");
  await page.locator("#receiverPosition").fill("คลังสินค้า");
  await receipt.fill({ title: "รับของทดสอบ", purpose: "ทดสอบ", vendor: "ร้านประจำวัน", beforeVat: "100", vatMode: "manual", vatAmount: "0", withholdingTax: "0" });
  await receipt.save();
  await receipt.reload();
  await expect(page.locator("#receiverName")).toHaveValue("ผู้รับของ ทดสอบ");
  await expect(page.locator("#receiverPosition")).toHaveValue("คลังสินค้า");
  await page.goto("/workflow-document?documentKind=payee_acknowledgement");
  await expect(page.getByLabel("วันที่รับเงินจริง")).toBeVisible();
  await expect(page.locator("#receiverName")).toBeHidden();
  await page.context().close();
});

test("the lists find a Ref ID in flattened cloud records, and the profile opens without the account service", async ({ browser }) => {
  const page = await open(browser, "owner");
  const item = (no, more) => ({ requestNo: no, requestTitle: `งาน ${no}`, requesterName: "Owner", status: "approved", ...more });
  await page.route("**/api/expense-requests", route => route.fulfill({ json: { requests: [item("REQ-CLOUD", { expenseSet: { refId: "EXP20270101" } }), item("REQ-LOCAL", { refId: "EXP20270102" }), item("REQ-PLAIN")] } }));
  await page.goto("/expense-requests");
  const rows = page.locator("tbody tr");
  await expect(rows).toHaveCount(3);
  for (const [term, no] of [["EXP20270101", "REQ-CLOUD"], ["20270102", "REQ-LOCAL"], ["req-plain", "REQ-PLAIN"]]) {
    await page.locator("#searchText").fill(term);
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(no);
  }

  const voucher = (no, more) => ({ documentKind: "payment_voucher", documentNo: no, title: no, status: "approved", ...more });
  await page.route(/\/api\/workflow-documents(\?.*)?$/, route => route.fulfill({ json: { documents: [voucher("PV-CLOUD", { setRef: { refId: "EXP20270101" } }), voucher("PV-LOCAL", { payload: { setRef: { refId: "EXP20270102" } } })] } }));
  await page.goto("/workflow-documents");
  const search = page.locator("#searchText");
  for (const [term, no, other] of [["exp20270101", "PV-CLOUD", "PV-LOCAL"], ["EXP20270102", "PV-LOCAL", "PV-CLOUD"]]) {
    await search.fill(term);
    await expect(page.locator("body")).toContainText(no);
    await expect(page.locator("body")).not.toContainText(other);
  }

  await page.route("**/api/auth/payment-account", route => route.fulfill({ status: 500, json: { error: "โหลดหรือบันทึกบัญชีรับเงินไม่สำเร็จ" } }));
  await page.goto("/user-profile");
  await expect(page.locator("#paymentAccountMessage")).toContainText("ไม่สำเร็จ");
  await expect(page.locator("#save-payment-account-btn")).toBeDisabled();
  await expect(page.locator("#profileForm, form").first()).toBeVisible();
  await page.context().close();
});
