import { expect } from "@playwright/test";
import { WorkflowDocumentPage } from "./workflow-document.page.mjs";

export async function checkStockCostPaymentVoucher(page) {
  const voucher = new WorkflowDocumentPage(page, "payment_voucher");
  await voucher.open();
  await voucher.fill({
    title: "ชำระค่าสต๊อกเดิม เดือนตุลาคม", purpose: "ชำระค่าสินค้าจากออเดอร์ Shopee",
    vendor: "ผู้ขายตัวอย่าง", beforeVat: "800", vatMode: "manual", vatAmount: "0", withholdingTax: "",
  });
  await page.locator("#lineItems [name=vatMode]").selectOption("none");
  await page.locator("#stockCostSettlement").check();
  await page.locator("#payeeTaxId").fill("1234567890123");
  await page.locator("#payeeAddress").fill("12 ถนนทดสอบ กรุงเทพฯ");
  await page.locator('[name="evidence_costSummary"]').setInputFiles({
    name: "summary.csv", mimeType: "text/csv", buffer: Buffer.from("sku,quantity,total\nA01,10,800\n"),
  });
  await voucher.save();
  await voucher.submit();
  await voucher.approve();
  await voucher.reload();
  await expect(page.locator("#stockCostSettlement")).toBeChecked();
  await expect(page.locator("#payeeTaxId")).toHaveValue("1234567890123");
  await expect(page.locator("#payeeAddress")).toHaveValue("12 ถนนทดสอบ กรุงเทพฯ");
  await expect(page.locator("#lineItems [name=unitCost]")).toHaveValue("800.00");
  const pdf = page.locator("#stockCostVoucherPdf");
  const complete = page.locator("#completeWorkflowDocument");
  const status = page.locator("#workflowDocumentStatus");
  const transferDate = page.locator("#paymentDate");
  await expect(pdf).toBeHidden();
  await complete.click();
  await expect(status).toContainText("ใบสำคัญจ่ายฉบับลงชื่อ");
  await expect(page.locator("#documentStatusPreview")).toHaveText("อนุมัติแล้ว");

  await transferDate.fill("2026-11-01");
  await page.locator('[name="evidence_transferSlip"]').setInputFiles({
    name: "slip.txt", mimeType: "text/plain", buffer: Buffer.from("Test slip"),
  });
  await expect(pdf).toBeHidden();
  await voucher.save();
  await expect(pdf).toBeVisible();
  await page.locator("#lineItems [data-remove-line]").click();
  await expect(pdf).toBeHidden();
  await complete.click();
  await expect(status).toContainText("บันทึกวันที่โอนและหลักฐานแนบก่อนกดเสร็จสิ้น");
  await voucher.reload();
  await expect(pdf).toBeVisible();
  await expect(pdf).toHaveAttribute("href", /01_payment_voucher\.pdf$/);
  const pdfResponse = await page.request.get(await pdf.getAttribute("href"));
  expect(pdfResponse.status()).toBe(200);
  const pdfBytes = Buffer.from(await pdfResponse.body());
  expect(pdfBytes.subarray(0, 4).toString()).toBe("%PDF");

  const signedFile = page.locator('[name="evidence_signedVoucher"]');
  await signedFile.setInputFiles({ name: "signed.pdf", mimeType: "application/pdf", buffer: pdfBytes });
  await voucher.save();
  await expect(page.locator("#existingEvidenceFiles a[href$='signedvoucher_001.pdf']")).toBeVisible();

  await transferDate.fill("2026-11-02");
  await voucher.save();
  await complete.click();
  await expect(status).toContainText("กรุณาแนบใบสำคัญจ่ายฉบับลงชื่อใหม่");
  await expect(page.locator("#documentStatusPreview")).toHaveText("อนุมัติแล้ว");
  const updatedPdf = await page.request.get(await pdf.getAttribute("href"));
  expect(updatedPdf.status()).toBe(200);
  await signedFile.setInputFiles({ name: "signed-updated.pdf", mimeType: "application/pdf", buffer: Buffer.from(await updatedPdf.body()) });
  await voucher.save();
  await complete.click();
  await expect(page.locator("#documentStatusPreview")).toHaveText("เสร็จสิ้น");
  await voucher.reload();
  await checkCompletedStockCostVoucher(page);
  return voucher.documentNo;
}

export async function checkCompletedStockCostVoucher(page) {
  await expect(page.locator("#paymentDate")).toHaveValue("2026-11-02");
  await expect(page.locator("#documentStatusPreview")).toHaveText("เสร็จสิ้น");
  for (const filename of ["costsummary_001.csv", "transferslip_001.txt", "signedvoucher_002.pdf"]) {
    const attachment = page.locator(`#existingEvidenceFiles a[href$="${filename}"]`);
    await expect(attachment).toBeVisible();
    expect((await page.request.get(await attachment.getAttribute("href"))).status()).toBe(200);
  }
}
