import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import server from "../forms/local-server.logic.js";
import workflowDocuments from "../forms/workflow-document.logic.js";

const upload = (name, evidenceKey) => ({ evidenceKey, originalName: name, buffer: Buffer.from(`%PDF-1.4 ${name}`), type: "application/pdf" });
const line = { description: "ค่าขนส่ง", quantity: "1", unitCost: "100", date: "2026-10-09", category: "ค่าขนส่ง", amountBeforeVat: "100", vatAmount: "0", withholdingTax: "0", netAmount: "100" };

const kinds = {
  expense_request: {
    key: "receipt",
    async save(rootDir, documentNo, options) {
      const payload = { requestNo: documentNo, accountingMonth: "2026-10", requestTitle: "ลบไฟล์", requesterName: "Employee A", businessPurpose: "ทดสอบ", expenseLines: [line] };
      return (await server.saveExpenseDraft({ rootDir, payload, ...options })).requestNo;
    },
    load: (rootDir, documentNo) => server.getSubmittedExpenseRequest(rootDir, documentNo),
  },
  substitute_receipt: {
    key: "paymentSlip",
    async save(rootDir, documentNo, options) {
      const payload = { receiptNo: documentNo, accountingMonth: "2026-10", receiptDate: "2026-10-09", receiptTitle: "ลบไฟล์", receiptType: "general_expense", requesterName: "Employee A", payeeName: "ร้าน", lines: [line] };
      return (await server.saveSubstituteReceiptDraft({ rootDir, payload, ...options })).receiptNo;
    },
    load: (rootDir, documentNo) => server.getSubmittedSubstituteReceipt(rootDir, documentNo),
  },
  payment_voucher: {
    key: "evidence",
    async save(rootDir, documentNo, options) {
      const stored = documentNo ? await server.getWorkflowDocument(rootDir, "payment_voucher", documentNo) : null;
      const payload = workflowDocuments.buildWorkflowDocumentPayload({ documentKind: "payment_voucher", documentNo: documentNo || "PV-2026-10-0001", sequence: 1, folderPath: stored?.folderPath, status: stored?.status || "draft", accountingMonth: "2026-10", documentDate: "2026-10-09", title: "ลบไฟล์", requesterName: "Employee A", payeeName: "ร้าน", businessPurpose: "ทดสอบ", lines: [line] });
      return (await server.saveWorkflowDocument({ rootDir, payload, ...options })).documentNo;
    },
    load: (rootDir, documentNo) => server.getWorkflowDocument(rootDir, "payment_voucher", documentNo),
  },
};

for (const [kind, { key, save, load }] of Object.entries(kinds)) {
  test(`${kind}: a saved file leaves a draft, its name is never used again and unknown names change nothing`, async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-remove-"));
    try {
      const no = await save(rootDir, "", { uploads: ["a", "b", "c"].map((name) => upload(`${name}.pdf`, key)) });
      const files = async () => {
        const record = await load(rootDir, no);
        return { raw: (await readdir(join(rootDir, record.folderPath, "raw"))).sort(), listed: Object.values(record.payload.evidenceFiles).flat(), record };
      };
      const [a, b, c] = (await files()).listed.map((file) => file.storedName);
      await save(rootDir, no, { removedEvidenceFiles: [b] });
      assert.deepEqual((await files()).raw, [a, c]);

      // A copy of the removed file left on another server is not brought back.
      await writeFile(join(rootDir, (await files()).record.folderPath, "raw", b), "old");
      await save(rootDir, no, { removedEvidenceFiles: [c], uploads: [upload("d.pdf", key)] });
      const after = await files();
      assert.deepEqual(after.listed.map((file) => file.originalName), ["a.pdf", "d.pdf"]);
      const d = after.listed[1].storedName;
      assert.ok(![a, b, c].includes(d));
      assert.deepEqual(after.raw, [a, d].sort());

      await assert.rejects(save(rootDir, no, { removedEvidenceFiles: ["../data/x", b] }), { code: "EVIDENCE_NOT_FOUND" });
      assert.deepEqual((await files()).raw, [a, d].sort());

      await save(rootDir, no, { removedEvidenceFiles: [a, d] });
      assert.deepEqual((await files()).raw, []);
      assert.deepEqual((await files()).listed, []);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
}
