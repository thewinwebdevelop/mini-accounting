"use strict";
// Pure rules for one step of the assistant's review loop: which fields may be
// changed on each document kind, and where the workflow should go next.

const { applyWorkflowPrefillGroups } = require('./workflow-prefill.logic.js');
const { validateExpenseRequest } = require('./expense-request.logic.js');
const { validateSubstituteReceipt } = require('./substitute-receipt.logic.js');
const { validateWorkflowDocumentPayload } = require('./workflow-document.logic.js');

const bad = message => {
  throw Object.assign(new Error(message), { statusCode: 400 });
};
const cents = v => Math.round(Number(v) * 100);
const money = v => (v / 100).toFixed(2);
const MONEY = /^\d{1,11}(\.\d{1,2})?$/;

// undefined = every kind has the field.
const CHANGE_FIELDS = {
  title: undefined,
  businessPurpose: undefined,
  payeeName: undefined,
  requesterName: undefined,
  documentDate: undefined,
  payeeTaxId: ['substitute_receipt'],
  requesterRole: ['expense_request', 'substitute_receipt'],
  paymentChannel: ['substitute_receipt'],
  paymentReference: ['substitute_receipt'],
  paymentBankName: ['expense_request'],
  paymentAccountNo: ['expense_request'],
  reviewerName: ['expense_request'],
  reviewerPosition: ['expense_request'],
  payerName: ['payment_voucher'],
  payerPosition: ['payment_voucher']
};
// Later documents of a set repeat its request, so these come from there.
const SET_FIELDS = ['lines', 'payeeName', 'payeeTaxId', 'requesterName', 'businessPurpose'];
const LINE_FIELDS = ['description', 'quantity', 'unitCost', 'vatAmount', 'withholdingTax'];

// The reimbursement voucher pays the requester, not the merchant. A set always does, however
// its bills were paid.
const paysRequester = (kind, templateId, inSet) => kind === 'payment_voucher' && (inSet || templateId === 'director_expense_transfer');

function normalizeChanges(changes, kind, templateId, inSet = false) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) bad('ระบุข้อมูลที่ต้องการแก้ไข');
  const result = {};
  for (const [name, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (inSet && kind !== 'expense_request' && SET_FIELDS.includes(name)) bad(`ช่อง ${name} ของชุดหลายบิลมาจากใบเบิก แก้ที่เอกสารนี้ไม่ได้`);
    if (name === 'lines') continue;
    if (!Object.hasOwn(CHANGE_FIELDS, name)) bad(`แก้ไขช่อง ${name} ผ่านคำสั่งนี้ไม่ได้`);
    if (CHANGE_FIELDS[name] && !CHANGE_FIELDS[name].includes(kind)) bad(`เอกสารประเภทนี้ไม่มีช่อง ${name}`);
    if (typeof value !== 'string' || !value.trim() || value.length > 500) bad(`ตรวจสอบค่า ${name}`);
    result[name] = value.trim();
  }
  for (const role of ['reviewer', 'payer']) if (!result[role + 'Name'] !== !result[role + 'Position']) bad('ระบุทั้งชื่อและตำแหน่งของผู้ลงชื่อ');
  if (result.payeeName && paysRequester(kind, templateId)) bad('ใบสำคัญจ่ายนี้จ่ายคืนผู้เบิก ให้แก้ requesterName แทน payeeName');
  const date = result.documentDate;
  if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) bad('ตรวจสอบวันที่เอกสาร');
  if (changes.lines !== undefined) {
    if (!Array.isArray(changes.lines) || !changes.lines.length || changes.lines.length > 100) bad('ระบุรายการอย่างน้อย 1 รายการ');
    result.lines = changes.lines.map((line, index) => {
      const at = `รายการ ${index + 1}: `;
      if (!line || typeof line !== 'object' || Object.keys(line).some(k => !LINE_FIELDS.includes(k))) bad(at + 'มีช่องที่แก้ผ่านคำสั่งนี้ไม่ได้');
      if (typeof line.description !== 'string' || !line.description.trim()) bad(at + 'ระบุรายละเอียด');
      if (!/^[1-9]\d{0,6}$/.test(line.quantity)) bad(at + 'จำนวนต้องเป็นจำนวนเต็มมากกว่า 0');
      for (const k of ['unitCost', 'vatAmount', 'withholdingTax']) if ((k === 'unitCost' || line[k] !== undefined) && !(typeof line[k] === 'string' && MONEY.test(line[k]))) bad(at + `ตรวจสอบ ${k}`);
      const base = Number(line.quantity) * cents(line.unitCost);
      const common = { description: line.description.trim().slice(0, 500), quantity: line.quantity, unitCost: money(cents(line.unitCost)) };
      if (kind === 'substitute_receipt') {
        if (line.vatAmount !== undefined || line.withholdingTax !== undefined) bad(at + 'ใบรับรองแทนใบเสร็จไม่มีช่อง VAT หรือหัก ณ ที่จ่าย ให้ระบุราคาต่อหน่วยที่จ่ายจริง');
        return { ...common, lineTotal: money(base) };
      }
      const vat = cents(line.vatAmount || 0), held = cents(line.withholdingTax || 0);
      if (held > base + vat) bad(at + 'ยอดหัก ณ ที่จ่ายต้องไม่เกินยอดรวมรายการ');
      return { ...common, amountBeforeVat: money(base), vatAmount: money(vat), withholdingTax: money(held), vatMode: 'manual', lineTotal: money(base + vat), netPayment: money(base + vat - held) };
    });
  }
  if (!Object.keys(result).length) bad('ระบุข้อมูลที่ต้องการแก้ไขอย่างน้อย 1 ช่อง');
  return result;
}

const pick = pairs => {
  const entries = Object.entries(pairs).filter(([, v]) => v !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
};
// The same canonical shape the confirmed invoice uses, holding only what changed.
function changesToContext(c) {
  return pick({
    invoice: pick({ expenseDate: c.documentDate, paymentChannel: c.paymentChannel, paymentReference: c.paymentReference }),
    payee: pick({ name: c.payeeName, taxId: c.payeeTaxId, bankName: c.paymentBankName, accountNo: c.paymentAccountNo }),
    purpose: pick({ title: c.title, businessPurpose: c.businessPurpose }),
    parties: pick({ requesterName: c.requesterName, requesterRole: c.requesterRole, reviewerName: c.reviewerName, reviewerPosition: c.reviewerPosition,
      payerName: c.payerName, payerPosition: c.payerPosition }),
    lines: c.lines
  }) || {};
}
function mergeContext(context, partial) {
  const next = { ...context };
  for (const k of ['invoice', 'payee', 'purpose', 'parties']) if (partial[k]) next[k] = { ...next[k], ...partial[k] };
  if (partial.lines) next.lines = partial.lines;
  if (partial.payee && next.payee.vendorSnapshot) next.payee.vendorSnapshot = { ...next.payee.vendorSnapshot, ...pick({ name: partial.payee.name, taxId: partial.payee.taxId }) };
  return next;
}
// Substitute receipt lines are gross prices without VAT detail. Later documents
// must keep the invoice's own lines.
function carriedContext(partial, kind) {
  if (kind !== 'substitute_receipt') return partial;
  const { lines, ...rest } = partial;
  return rest;
}
// Names typed for one document instead of the people in the settings.
function signerNamesOf(parties = {}) {
  return Object.fromEntries(['reviewer', 'payer'].filter(role => parties[role + 'Name'])
    .map(role => [role, { name: parties[role + 'Name'], position: parties[role + 'Position'] }]));
}
function documentPatch(changes, kind, templateId) {
  const partial = changesToContext(changes);
  const patch = applyWorkflowPrefillGroups(partial, kind, ['payee', 'purpose', 'lines']);
  if (changes.requesterName) patch.requesterName = changes.requesterName;
  if (changes.requesterRole) patch.requesterRole = changes.requesterRole;
  if (changes.requesterName && paysRequester(kind, templateId)) patch.payeeName = changes.requesterName;
  if (changes.reviewerName || changes.payerName) patch.signerNames = signerNamesOf(changes);
  if (changes.paymentChannel) patch.paymentChannel = changes.paymentChannel;
  if (changes.paymentReference) patch.paymentReference = changes.paymentReference;
  if (changes.documentDate) patch[kind === 'expense_request' ? 'expenseDate' : kind === 'substitute_receipt' ? 'receiptDate' : 'documentDate'] = changes.documentDate;
  // A typed name replaces a vendor chosen from the register.
  if (patch.payeeName || patch.paymentTargetName) patch.vendorId = '';
  return patch;
}
function assertValidStep(kind, payload) {
  const errors = kind === 'expense_request' ? validateExpenseRequest(payload) : kind === 'substitute_receipt' ? validateSubstituteReceipt(payload) : validateWorkflowDocumentPayload(payload);
  if (errors.length) bad([...new Set(errors)].join('\n'));
}

// The single place that decides what the assistant may do next.
function nextAction({ mode, cancelled, completedAt, current, sheet, drive, inSet }) {
  if (cancelled) return 'none';
  // The owner agreed once that a closed monthly set is recorded. Anything else is asked.
  if (completedAt) return sheet === 'synced' && drive === 'synced' ? 'done' : inSet ? 'retry_record' : 'ask_sync';
  if (mode !== 'manual') return 'open_web';
  if (!current) return 'complete_workflow';
  if (current.status === 'draft') return current.rejected ? 'revise_step' : 'prepare_step';
  return current.status === 'not_started' ? 'prepare_step' : 'ask_owner_approval';
}

module.exports = { normalizeChanges, changesToContext, mergeContext, carriedContext, documentPatch, assertValidStep, nextAction, paysRequester, signerNamesOf };
