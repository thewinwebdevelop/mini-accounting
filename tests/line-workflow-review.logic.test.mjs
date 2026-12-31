import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeInvoiceExtraction, buildReviewedWorkflowContext, validateReviewedWorkflowContext, evidenceKeyForStep, evidenceHeading } from '../forms/line-workflow-review.logic.js';
test('scalar OCR is backward compatible and zero differs from missing', () => {
  const a = normalizeInvoiceExtraction({
    fields: {
      vendorName: 'Vendor',
      amountBeforeVat: '100',
      vatAmount: '0'
    }
  });
  assert.equal(a.lines[0].vatAmount, '0');
  assert.equal(normalizeInvoiceExtraction({
    fields: {
      amountBeforeVat: '100'
    }
  }).lines[0].vatAmount, '');
});
test('reviewed lines replace OCR and preserve canonical totals', () => {
  const c = buildReviewedWorkflowContext({
    edits: {
      vendorName: 'Corrected',
      requesterName: 'Owner',
      businessPurpose: 'Purchase',
      documentNo: 'INV-1',
      accountingMonth: '2026-11',
      expenseDate: '2026-11-19',
      lines: [{
        description: 'Product',
        quantity: '2',
        unitCost: '50',
        amountBeforeVat: '100',
        vatAmount: '7',
        withholdingTax: '0'
      }]
    }
  });
  assert.equal(c.payee.name, 'Corrected');
  assert.equal(c.lines[0].lineTotal, '107.00');
  assert.deepEqual(validateReviewedWorkflowContext({
    context: c,
    template: {
      documentSteps: [{
        documentKind: 'purchase_order'
      }]
    },
    mode: 'automatic'
  }).errors, []);
});
test('automatic stock workflow requires SKU and receiving date', () => {
  const c = buildReviewedWorkflowContext({
    edits: {}
  });
  assert.ok(validateReviewedWorkflowContext({
    context: c,
    template: {
      documentSteps: [{
        documentKind: 'substitute_receipt',
        receiptType: 'stock_purchase'
      }]
    },
    mode: 'automatic'
  }).errors.length);
});
test('inconsistent reviewed quantity/unit price and base amount is rejected before creation', () => {
  const context = buildReviewedWorkflowContext({
    edits: {
      accountingMonth: '2026-11',
      expenseDate: '2026-11-19',
      vendorName: 'Vendor',
      requesterName: 'Owner',
      businessPurpose: 'Purchase',
      documentNo: 'I',
      lines: [{
        description: 'Product',
        quantity: '2',
        unitCost: '50',
        amountBeforeVat: '900',
        vatAmount: '7'
      }]
    }
  });
  assert.ok(validateReviewedWorkflowContext({
    context,
    template: {
      documentSteps: [{
        documentKind: 'purchase_order'
      }]
    },
    mode: 'automatic'
  }).errors.some(x => x.includes('คูณ')));
});

test('automatic stock workflow with a goods receipt adds stock there and rejects a future date', () => {
  const template = { documentSteps: [
    { stepId: 'a', documentKind: 'substitute_receipt', receiptType: 'stock_purchase' },
    { stepId: 'b', documentKind: 'goods_receipt' }
  ] };
  const review = receivedDate => validateReviewedWorkflowContext({
    context: buildReviewedWorkflowContext({ edits: {
      vendorName: 'Vendor', requesterName: 'Owner', businessPurpose: 'Purchase', documentNo: 'I',
      accountingMonth: '2026-11', expenseDate: '2026-11-19', receivedDate,
      lines: [{ stockSkuId: '1', sku: 'A', description: 'Product', quantity: '2', unitCost: '50', amountBeforeVat: '100', vatAmount: '0', withholdingTax: '0' }]
    } }),
    template,
    mode: 'automatic'
  });
  assert.deepEqual(review('2026-11-20').errors, []);
  assert.deepEqual(review('2026-11-20').effects, ['substitute_receipt', 'goods_receipt (รับสินค้าเข้าคลัง)']);
  assert.match(review('').errors.join(), /วันที่รับสินค้าจริง/);
  assert.match(review('2999-01-01').errors.join(), /อนาคต/);
});

test('a file is filed under its real category, and one without a category claims none', () => {
  const batch = { evidenceTypes: { slip: 'reimbursementSlip', tax: 'fullTaxInvoice' } };
  assert.equal(evidenceKeyForStep(batch, 'slip', 'payment_voucher'), 'reimbursementSlip');
  assert.equal(evidenceHeading('payment_voucher', 'fullTaxInvoice'), 'A2 ใบกำกับภาษีเต็มรูป');
  assert.equal(evidenceKeyForStep(batch, 'plain', 'payment_voucher'), 'evidence');
  assert.equal(evidenceHeading('payment_voucher', 'evidence'), '-');
  // An expense request cannot be submitted without a receipt.
  assert.equal(evidenceKeyForStep(batch, 'plain', 'expense_request'), 'receipt');
  assert.equal(evidenceHeading('payment_voucher', 'transferSlip'), 'สลิปโอนเงิน');
});
