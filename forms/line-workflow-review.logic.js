"use strict";

const {
  applyWorkflowPrefillGroups
} = require('./workflow-prefill.logic.js');
const expenseRequest = require('./expense-request.logic.js');
const substituteReceipt = require('./substitute-receipt.logic.js');
const { validateExpenseRequest } = expenseRequest;
const { validateSubstituteReceipt } = substituteReceipt;
const {
  STOCK_COST_EVIDENCE,
  validateGoodsReceiptStock,
  validateWorkflowDocumentPayload
} = require('./workflow-document.logic.js');
const {
  plannedStockReceivingStep
} = require('./workflow.logic.js');
const text = v => typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, 500) : '';
const cents = v => Math.round(Number(String(v).replace(/,/g, '')) * 100);
const money = v => (v / 100).toFixed(2);
const validDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value||'')&&!Number.isNaN(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const fields = ['accountingMonth', 'expenseDate', 'vendorName', 'taxId', 'documentNo', 'description', 'requesterName', 'requesterRole', 'businessPurpose', 'receivedDate', 'paymentChannel', 'paymentReference'];
// The category chosen for a file at import, in the terms of the document it is attached to.
// Files without one (LINE, web import, older batches) are the receipt of an expense
// request, which must have one, and plain evidence of every other document.
function evidenceKeyForStep(batch, evidenceId, documentKind) {
  const type = batch.evidenceTypes?.[evidenceId];
  if (documentKind === 'substitute_receipt') return type === 'vendorPaymentSlip' ? 'paymentSlip' : 'otherEvidence';
  return type || (documentKind === 'expense_request' ? 'receipt' : 'evidence');
}
// The heading a file is filed under in that document, as its form and PDF name it.
// A file without a category has none.
function evidenceHeading(documentKind, evidenceKey) {
  const { EVIDENCE_LABELS, getEvidenceRef } = documentKind === 'substitute_receipt' ? substituteReceipt : expenseRequest;
  return EVIDENCE_LABELS[evidenceKey] ? `${getEvidenceRef(evidenceKey)} ${EVIDENCE_LABELS[evidenceKey]}` : STOCK_COST_EVIDENCE[evidenceKey] || '-';
}
// The files that belong to one step. A file without an assignment (LINE, web
// import, older batches) belongs to every step, as it always did.
function evidenceIdsForStep(batch, stepId) {
  return batch.evidenceIds.filter(id => batch.evidenceSteps?.[id]?.includes(stepId) ?? true);
}
// A substitute receipt cannot be issued without evidence.
function assertStepEvidence(batch, step) {
  if (step.documentKind !== 'substitute_receipt' || evidenceIdsForStep(batch, step.stepId).length) return;
  const at = batch.templateSnapshot.documentSteps.findIndex(s => s.stepId === step.stepId) + 1;
  throw Object.assign(new Error(`ขั้น ${at} ใบรับรองแทนใบเสร็จต้องมีหลักฐานอย่างน้อย 1 ไฟล์ เพิ่มไฟล์ของขั้นนี้ก่อน`), { statusCode: 409 });
}
function normalizeInvoiceExtraction(raw = {}) {
  const f = Object.fromEntries(fields.map(k => [k, text(raw.fields?.[k])]));
  const rows = Array.isArray(raw.lines) && raw.lines.length ? raw.lines : [{
    description: raw.fields?.description,
    quantity: '1',
    unitCost: raw.fields?.amountBeforeVat,
    amountBeforeVat: raw.fields?.amountBeforeVat,
    vatAmount: raw.fields?.vatAmount,
    withholdingTax: raw.fields?.withholdingTax
  }];
  return {
    fields: f,
    lines: rows.map(l => Object.fromEntries(['description', 'quantity', 'unitCost', 'amountBeforeVat', 'vatAmount', 'withholdingTax', 'stockSkuId'].map(k => [k, text(l[k])]))),
    warnings: Array.isArray(raw.warnings) ? raw.warnings.map(text) : []
  };
}
function buildReviewedWorkflowContext({
  edits = {}
}) {
  const f = normalizeInvoiceExtraction({
    fields: edits,
    lines: edits.lines
  });
  return {
    invoice: {
      ...f.fields
    },
    payee: {
      name: f.fields.vendorName,
      taxId: f.fields.taxId,
      vendorSnapshot: {
        name: f.fields.vendorName,
        taxId: f.fields.taxId
      }
    },
    purpose: {
      title: f.fields.documentNo || f.fields.description,
      businessPurpose: f.fields.businessPurpose
    },
    parties: {
      requesterName: f.fields.requesterName,
      requesterRole: f.fields.requesterRole
    },
    lines: f.lines.map(l => ({
      ...l,
      vatMode: 'manual',
      lineTotal: money(cents(l.amountBeforeVat) + cents(l.vatAmount)),
      netPayment: money(cents(l.amountBeforeVat) + cents(l.vatAmount) - cents(l.withholdingTax || '0'))
    }))
  };
}
function payloadForStep(context, step) {
  const i = context.invoice || {};
  const patch = applyWorkflowPrefillGroups(context, step.documentKind, ['payee', 'purpose', 'lines']);
  // This path uses human-confirmed invoice quantities and VAT, unlike ordinary unreviewed sibling prefill.
  if (step.documentKind === 'goods_receipt') patch.lines = patch.lines.map((line, index) => ({
    ...line,
    vatAmount: context.lines[index].vatAmount
  }));
  return {
    ...patch,
    documentKind: step.documentKind,
    accountingMonth: i.accountingMonth,
    documentDate: i.expenseDate,
    expenseDate: i.expenseDate,
    receiptDate: i.expenseDate,
    receivedDate: i.receivedDate,
    requestType: 'reimbursement',
    requesterName: context.parties?.requesterName,
    requesterRole: context.parties?.requesterRole,
    receiptType: step.receiptType || 'general_expense',
    paymentChannel: i.paymentChannel,
    paymentReference: i.paymentReference,
    receiptTitle: context.purpose?.title,
    evidenceFiles: {
      otherEvidence: [{
        storedName: 'pending-evidence'
      }]
    }
  };
}
function validateReviewedWorkflowContext({
  context,
  template,
  mode
}) {
  const errors = [];
  const i = context.invoice || {};
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(i.accountingMonth || '')) errors.push('ระบุเดือนบัญชี');
  if (!validDate(i.expenseDate)) errors.push('ระบุวันที่ใบกำกับภาษี');
  if(i.receivedDate&&!validDate(i.receivedDate))errors.push('ตรวจสอบวันที่รับสินค้า');
  if (mode === "automatic" && template.templateId === "director_expense_transfer" && !context.parties?.requesterName?.trim()) {
    errors.push("ระบุผู้เบิกที่จะรับเงินคืน");
  }
  if (!context.payee?.name) errors.push('ระบุผู้ขาย');
  if (!context.lines?.length) errors.push('เพิ่มรายการ');
  for (const [n, l] of (context.lines || []).entries()) {
    if (!l.description) errors.push(`รายการ ${n + 1}: ระบุรายละเอียด`);
    for (const k of ['quantity', 'unitCost', 'amountBeforeVat', 'vatAmount']) if (l[k] === '' || !Number.isFinite(Number(l[k])) || Number(l[k]) < 0) errors.push(`รายการ ${n + 1}: ตรวจสอบ ${k}`);
    if (Number.isFinite(Number(l.quantity)) && Number.isFinite(Number(l.unitCost)) && Math.round(Number(l.quantity) * Number(l.unitCost) * 100) !== cents(l.amountBeforeVat)) errors.push(`รายการ ${n + 1}: ยอดก่อน VAT ต้องตรงกับจำนวนคูณราคาต่อหน่วย`);
    if (Number(l.quantity) <= 0) errors.push(`รายการ ${n + 1}: จำนวนต้องมากกว่า 0`);
    if (!Number.isFinite(cents(l.withholdingTax || '0')) || cents(l.withholdingTax || '0') < 0) errors.push('ตรวจสอบภาษีหัก ณ ที่จ่าย');
  }
  const receivingStep = plannedStockReceivingStep(template);
  const addsStock = step => receivingStep ? step === receivingStep : step.receiptType === 'stock_purchase';
  const steps = mode === 'automatic' ? template.documentSteps : template.documentSteps.slice(0, 1);
  for (const step of steps) {
    try {
      const p = payloadForStep(context, step);
      errors.push(...(step.documentKind === 'expense_request' ? validateExpenseRequest(p) : step.documentKind === 'substitute_receipt' ? validateSubstituteReceipt(p) : validateWorkflowDocumentPayload(p)));
      if (mode === 'automatic' && step === receivingStep) errors.push(...validateGoodsReceiptStock(p));
      else if (mode === 'automatic' && step.documentKind === 'substitute_receipt' && addsStock(step) && !i.receivedDate) errors.push('ระบุวันที่รับสินค้า');
    } catch (e) {
      errors.push(e.message);
    }
  }
  return {
    errors: [...new Set(errors)],
    warnings: [],
    effects: steps.map(s => s.documentKind + (addsStock(s) ? ' (รับสินค้าเข้าคลัง)' : ''))
  };
}
module.exports = {
  assertStepEvidence,
  evidenceHeading,
  evidenceIdsForStep,
  evidenceKeyForStep,
  normalizeInvoiceExtraction,
  buildReviewedWorkflowContext,
  validateReviewedWorkflowContext,
  payloadForStep
};
