"use strict";
// One expense request covering many bills (MCP only). A set is an assistant batch with a
// `bills` list, so batches made before sets existed never reach this code.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { getEvidenceRef } = require('./expense-request.logic.js');
const { getDocumentTypeDefinition } = require('./workflow.logic.js');
const { buildReviewedWorkflowContext, evidenceIdsForStep, evidenceKeyForStep } = require('./line-workflow-review.logic.js');

const SET_MAX_FILES = 200;
const SET_MAX_BILLS = 100;
// What a receipt must show to stand without a substitute receipt. A full tax invoice is enough by itself.
const COMPLETE_RECEIPT_FIELDS = { vendorName: 'ผู้ขาย', documentNo: 'เลขบิล', expenseDate: 'วันที่', paidAmount: 'ยอดจ่าย' };
const INFO_FIELDS = ['title', 'businessPurpose', 'requesterName', 'requesterRole', 'paymentChannel', 'paymentReference', 'reviewerName', 'reviewerPosition'];
const BILL_TEXT = ['documentNo', 'vendorName', 'taxId', 'expenseDate', 'category', 'purpose', 'description', 'note'];
const BILL_MONEY = ['amountBeforeVat', 'vatAmount', 'withholdingTax', 'paidAmount'];
const LOCKED = 'ใบเบิกส่งขออนุมัติหรืออนุมัติแล้ว แก้บิลไม่ได้ ต้องดึงกลับเป็นร่างก่อน ด้วย expense_set_pull_back (ทีมบัญชีหรือเจ้าของ)';
const fail = (statusCode, message) => {
  throw Object.assign(new Error(message), { statusCode });
};
const cents = value => Math.round(Number(value || 0) * 100);
const money = value => (value / 100).toFixed(2);
const isSet = batch => Array.isArray(batch?.bills);
const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
// Only a request and its voucher: every bill must carry its own tax invoice or receipt.
const isCompleteDocsTemplate = template => template?.documentSteps?.length === 2 &&
  template.documentSteps[0].documentKind === 'expense_request' && template.documentSteps[1].documentKind === 'payment_voucher' &&
  template.documentSteps.every(s => s.receiptType !== 'stock_purchase');
// A cash set certifies its bills with the substitute receipt alone. The template keeps the cash
// declaration for single bills and for jobs started with it.
const setTemplate = template => ({ ...template, documentSteps: template.documentSteps.filter(s => s.documentKind !== 'cash_spend_declaration') });
const isCashTemplate = template => template.documentSteps.some(s => s.documentKind === 'cash_spend_declaration');
const billTotal = bill => cents(bill.amountBeforeVat) + cents(bill.vatAmount) - cents(bill.withholdingTax);
const paid = bill => bill.paidAmount ? cents(bill.paidAmount) : billTotal(bill);
const billName = bill => `บิล ${bill.billId}${bill.documentNo ? ` (เลขที่ ${bill.documentNo})` : ''}`;
const fileIdOf = hash => hash.slice(0, 12);

function cleanInfo(info = {}) {
  const result = {};
  for (const name of INFO_FIELDS) if (info[name] !== undefined) {
    if (typeof info[name] !== 'string' || info[name].length > 500) fail(400, `ตรวจสอบ ${name}`);
    result[name] = info[name].trim();
  }
  return result;
}
function cleanBill(bill = {}) {
  const result = {};
  for (const name of BILL_TEXT) if (bill[name] !== undefined) {
    if (typeof bill[name] !== 'string' || bill[name].length > 500) fail(400, `ตรวจสอบ ${name}`);
    result[name] = bill[name].trim();
  }
  if (result.expenseDate && !isDate(result.expenseDate)) fail(400, 'วันที่บิลไม่ถูกต้อง');
  for (const name of BILL_MONEY) if (bill[name] !== undefined) {
    if (typeof bill[name] !== 'string' || bill[name] && !/^\d{1,12}(\.\d{1,2})?$/.test(bill[name])) fail(400, `ตรวจสอบยอดเงิน ${name}`);
    result[name] = bill[name];
  }
  if (bill.fileCount !== undefined) {
    if (!Number.isInteger(bill.fileCount) || bill.fileCount < 0 || bill.fileCount > SET_MAX_FILES) fail(400, 'ตรวจสอบจำนวนไฟล์ของบิล');
    result.fileCount = bill.fileCount;
  }
  return result;
}

// Within a bill: receipt, tax invoice, slip to the vendor, refund slip, photos, other.
const EVIDENCE_ORDER = ['receipt', 'fullTaxInvoice', 'vendorPaymentSlip', 'reimbursementSlip', 'businessEvidence', 'otherEvidence'];
// A file is shown with one document of the set. Accounting may choose which; otherwise it is
// the substitute receipt, or the request when the set has none.
const usualPlace = template => template.documentSteps.find(s => s.documentKind === 'substitute_receipt') || template.documentSteps[0];
const placeOf = (batch, id) => batch.templateSnapshot.documentSteps.find(s => s.stepId === batch.evidencePlaces?.[id]) || usualPlace(batch.templateSnapshot);
const documentName = step => getDocumentTypeDefinition(step.documentKind)?.label || step.documentKind;

// The files of the bills, in bill order, with the number each one gets in the request. The
// stored raw file of A1-002 is A1_receipt_002.
function attachments(batch) {
  const { stepId, documentKind } = batch.templateSnapshot.documentSteps[0];
  const counts = {};
  return evidenceIdsForStep(batch, stepId).map(id => {
    const evidenceKey = evidenceKeyForStep(batch, id, documentKind);
    counts[evidenceKey] = (counts[evidenceKey] || 0) + 1;
    return { id, evidenceKey, hash: batch.evidenceHashes[batch.evidenceIds.indexOf(id)], name: batch.evidenceNames?.[id] || '',
      billId: batch.bills.find(b => b.evidenceIds.includes(id))?.billId || '', showOn: placeOf(batch, id).documentKind,
      attachmentNo: `${getEvidenceRef(evidenceKey)}-${String(counts[evidenceKey]).padStart(3, '0')}` };
  });
}
function payeeOf(bills) {
  const vendors = new Map(bills.filter(b => b.vendorName).map(b => [b.taxId || b.vendorName, b]));
  if (vendors.size > 1) return { name: `ตามรายการบิล (${vendors.size} ราย)`, taxId: '' };
  const [only] = vendors.values();
  return { name: only?.vendorName || '', taxId: only?.taxId || '' };
}
// What was paid is what the request claims. A note must explain why it differs from the
// bill; the difference goes to the amount before VAT because the VAT is the bill's own.
const claimBeforeVat = bill => paid(bill) + cents(bill.withholdingTax) - cents(bill.vatAmount);
function expenseLines(batch) {
  const numbers = new Map(attachments(batch).map(a => [a.id, a.attachmentNo]));
  return batch.bills.map(b => ({
    billId: b.billId, date: b.expenseDate || '', category: b.category || '', description: b.description || b.purpose || '',
    purpose: b.purpose || '', vendor: b.vendorName || '', vendorTaxId: b.taxId || '', billNo: b.documentNo || '',
    billAmount: money(billTotal(b)), paidAmount: money(paid(b)), amountBeforeVat: money(claimBeforeVat(b)),
    vatAmount: money(cents(b.vatAmount)), withholdingTax: money(cents(b.withholdingTax)), note: b.note || '',
    attachmentNos: b.evidenceIds.map(id => numbers.get(id)).filter(Boolean)
  }));
}
function categoryTotals(bills) {
  const totals = new Map();
  for (const b of bills) {
    const category = b.category || 'ไม่ระบุหมวด';
    const row = totals.get(category) || { category, billCount: 0, amount: 0 };
    row.billCount += 1;
    row.amount += paid(b);
    totals.set(category, row);
  }
  return [...totals.values()].map(row => ({ ...row, amount: money(row.amount) }));
}
const netPayment = bills => money(bills.reduce((sum, b) => sum + paid(b), 0));
function setContext(batch) {
  const { bills, set } = batch;
  const payee = payeeOf(bills);
  const context = buildReviewedWorkflowContext({ edits: {
    ...set, documentNo: '', description: set.title, vendorName: payee.name, taxId: payee.taxId,
    expenseDate: bills.map(b => b.expenseDate || '').sort().at(-1) || '',
    lines: bills.map(b => ({
      description: [b.description || b.purpose, b.vendorName, b.documentNo].filter(Boolean).join(' · '), quantity: '1',
      unitCost: money(claimBeforeVat(b)), amountBeforeVat: money(claimBeforeVat(b)), vatAmount: money(cents(b.vatAmount)), withholdingTax: money(cents(b.withholdingTax))
    }))
  } });
  if (!bills.length) context.lines = [];
  context.purpose.title = set.title;
  return context;
}
// EXP + accounting month + running number of the month. Never longer than the 12
// characters a bank memo is sure to keep, and never given out twice.
function nextRefId(counters, accountingMonth) {
  const month = accountingMonth.replace('-', '');
  const sequence = (counters[month] || 0) + 1;
  if (sequence > 999) fail(409, `เดือนบัญชี ${accountingMonth} มีชุดครบ 999 ชุดแล้ว`);
  counters[month] = sequence;
  return `EXP${month}${String(sequence).padStart(2, '0')}`;
}
const REF_ID = /^EXP\d{8,9}$/;
// The bills as lines of a later document. Substitute receipts hold what was paid, without VAT.
const certificateLines = bills => bills.map(b => {
  const value = money(paid(b));
  return { description: [b.purpose || b.description, b.vendorName, b.documentNo].filter(Boolean).join(' · '), quantity: '1', unitCost: value, amountBeforeVat: value,
    vatAmount: '0.00', withholdingTax: '0.00', vatMode: 'unspecified', lineTotal: value, netPayment: value };
});
const billPeriod = bills => {
  const dates = bills.map(b => b.expenseDate || '').filter(Boolean).sort();
  return { certificationStartDate: dates[0] || '', certificationEndDate: dates.at(-1) || '' };
};
// Tells whether a stored request still shows exactly these bills and files, each in its place.
function setDigest(batch) {
  return createHash('sha256').update(JSON.stringify([['accountingMonth', ...INFO_FIELDS].map(k => batch.set[k] || ''), expenseLines(batch), attachments(batch).map(a => [a.evidenceKey, a.hash, a.name, a.billId, a.showOn])])).digest('hex');
}
const requestFields = batch => ({
  expenseLines: expenseLines(batch),
  signerNames: { reviewer: { name: batch.set.reviewerName || '', position: batch.set.reviewerPosition || '' } },
  expenseSet: { setId: batch.id, refId: batch.refId || '', digest: setDigest(batch), billCount: batch.bills.length, categoryTotals: categoryTotals(batch.bills),
    evidence: attachments(batch).map(({ attachmentNo, billId, showOn }) => ({ attachmentNo, billId, showOn })) }
});

const unresolvedDuplicates = bill => {
  const accepted = bill.duplicateDecision?.matchIds || [];
  return (bill.duplicates || []).filter(d => !accepted.includes(d.id));
};
// What a chosen place leaves the owner without when approving.
function placeWarnings(batch) {
  const certified = batch.templateSnapshot.documentSteps.some(s => s.documentKind === 'substitute_receipt');
  return batch.bills.flatMap(b => {
    const places = b.evidenceIds.map(id => placeOf(batch, id).documentKind);
    return [
      ...(certified && places.length && !places.includes('substitute_receipt') ? [`${billName(b)}: ใบรับรองแทนใบเสร็จไม่เหลือหลักฐานของบิลนี้`] : []),
      // The voucher is made after the approval.
      ...(places.includes('payment_voucher') ? [`${billName(b)}: มีหลักฐานแนบที่ใบสำคัญจ่าย PDF ที่ส่งขออนุมัติจะยังไม่แสดงไฟล์นั้น`] : [])
    ];
  });
}
// Everything that keeps a set's request from being submitted, and what the owner should only know.
function checkSet(batch) {
  const errors = [];
  const warnings = [];
  const { bills, set, templateSnapshot } = batch;
  const complete = isCompleteDocsTemplate(templateSnapshot);
  if (!bills.length) errors.push('ชุดนี้ยังไม่มีบิล');
  if (!set.businessPurpose) errors.push('ระบุจุดประสงค์รวมของรอบ');
  if (!set.requesterName) errors.push('ระบุผู้ขอเบิก');
  if (!set.reviewerName !== !set.reviewerPosition) errors.push('ระบุทั้งชื่อและตำแหน่งของผู้ตรวจที่แก้เฉพาะใบ');
  for (const b of bills) {
    const name = billName(b);
    const need = (value, label) => value || errors.push(`${name}: ระบุ${label}`);
    need(b.expenseDate, 'วันที่');
    need(b.category, 'หมวด');
    need(b.purpose, 'จุดประสงค์');
    need(b.vendorName, 'ผู้ขาย');
    need(b.amountBeforeVat, 'ยอดก่อน VAT');
    need(b.paidAmount, 'ยอดจ่าย');
    if (b.paidAmount && cents(b.paidAmount) <= 0) errors.push(`${name}: ยอดจ่ายต้องมากกว่า 0`);
    if (claimBeforeVat(b) < 0) errors.push(`${name}: ยอดจ่ายน้อยกว่า VAT ของบิล`);
    if (b.amountBeforeVat && b.paidAmount && billTotal(b) !== paid(b) && !b.note)
      errors.push(`${name}: ยอดบิล ${money(billTotal(b))} กับยอดจ่าย ${money(paid(b))} ต่างกัน ระบุหมายเหตุ`);
    const types = b.evidenceIds.map(id => batch.evidenceTypes[id]);
    if (!b.evidenceIds.length) errors.push(`${name}: ยังไม่มีไฟล์แนบ`);
    else if (complete && !types.includes('fullTaxInvoice')) {
      const missing = Object.entries(COMPLETE_RECEIPT_FIELDS).filter(([field]) => !b[field]).map(([, label]) => label);
      if (!types.includes('receipt')) errors.push(`${name}: ไม่มีทั้งใบกำกับภาษีและใบเสร็จ ใช้ชุดเอกสารครบไม่ได้`);
      else if (missing.length) errors.push(`${name}: ใบเสร็จข้อมูลไม่ครบ (${missing.join(', ')}) ใช้ชุดเอกสารครบไม่ได้`);
    }
    if (b.fileCount !== undefined && b.fileCount !== b.evidenceIds.length) errors.push(`${name}: แจ้งไว้ ${b.fileCount} ไฟล์ แต่บันทึกแล้ว ${b.evidenceIds.length} ไฟล์`);
    if (b.missingFiles) errors.push(`${name}: ไฟล์ที่ส่งแล้วบันทึกไม่ได้ ${b.missingFiles.join(', ')} ให้ส่งใหม่`);
    const open = unresolvedDuplicates(b);
    if (open.length) errors.push(`${name}: อาจเคยเบิกแล้ว (${open.map(d => d.label).join(', ')}) รอเจ้าของตัดสิน`);
    if (b.expenseDate && !b.expenseDate.startsWith(set.accountingMonth)) warnings.push(`${name}: วันที่ ${b.expenseDate} ไม่อยู่ในเดือนบัญชี ${set.accountingMonth}`);
  }
  return { errors, warnings: [...warnings, ...placeWarnings(batch)] };
}

// ---- The transfer slip. Accounting reads it; the system only compares. ----
const slipRef = value => (String(value || '').toUpperCase().match(/(?<![A-Z0-9])EXP\d{8,9}(?!\d)/) || [''])[0];
// A slip is the same when its file is, or when the bank's reference is.
const slipKeys = ({ sha256, reference }) => [sha256 && `file:${sha256}`, reference && `ref:${String(reference).normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]+/gu, '')}`].filter(k => k && k !== 'ref:');
const personKey = name => String(name || '').normalize('NFKC').toLowerCase().trim().replace(/^(นางสาว|นาง|นาย|น\.\s*ส\.|mrs\.?|mr\.?|miss|ms\.?)\s*/u, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
// What on the slip differs from the approved request. The owner may accept a name or a memo
// that was written differently, never another amount or a payment to the shop.
function compareSlip(batch, slip, { approvedDate }) {
  const mismatches = [];
  const add = (field, expected, found, message, ownerMayAccept = true) => mismatches.push({ field, expected, found, message, ownerMayAccept });
  const { requesterName } = batch.set;
  const total = netPayment(batch.bills);
  if (slip.refId !== batch.refId) add('refId', batch.refId, slip.refId, `Ref ID ในสลิป ${slip.refId || '(ไม่มี)'} ไม่ตรงกับชุด ${batch.refId}`);
  if (personKey(slip.payeeName) !== personKey(requesterName)) {
    const shop = batch.bills.some(b => b.vendorName && personKey(b.vendorName) === personKey(slip.payeeName));
    add('payeeName', requesterName, slip.payeeName, shop ? `ผู้รับเงินในสลิปเป็นร้านค้า ${slip.payeeName} ต้องเป็นผู้ขอเบิก ${requesterName}` : `ผู้รับเงินในสลิป ${slip.payeeName} ไม่ตรงกับผู้ขอเบิก ${requesterName}`, !shop);
  }
  if (cents(slip.amount) !== cents(total)) add('amount', total, slip.amount, `ยอดโอน ${slip.amount} บาท ไม่ตรงกับใบเบิก ${total} บาท`, false);
  if (slip.date < approvedDate) add('date', approvedDate, slip.date, `วันที่โอน ${slip.date} อยู่ก่อนวันที่อนุมัติ ${approvedDate}`);
  return mismatches;
}

function billView(batch, bill, numbers = new Map(attachments(batch).map(a => [a.id, a.attachmentNo]))) {
  const { evidenceIds, duplicates, ...data } = bill;
  const { documentSteps } = batch.templateSnapshot;
  return { ...data, billAmount: money(billTotal(bill)), claimedAmount: money(paid(bill)), fileCountSaved: evidenceIds.length,
    files: evidenceIds.map(id => ({ fileId: fileIdOf(batch.evidenceHashes[batch.evidenceIds.indexOf(id)]), name: batch.evidenceNames[id],
      evidenceType: batch.evidenceTypes[id], attachmentNo: numbers.get(id) || '',
      shownOnStep: documentSteps.indexOf(placeOf(batch, id)) + 1, shownOn: documentName(placeOf(batch, id)) })),
    ...(duplicates?.length && { duplicates, duplicatesWaiting: unresolvedDuplicates(bill).length }) };
}
const shownSlip = ({ keys, sha256, ...shown }) => shown;
function setSummary(batch) {
  const numbers = new Map(attachments(batch).map(a => [a.id, a.attachmentNo]));
  const { errors, warnings } = checkSet(batch);
  return { batchId: batch.id, refId: batch.refId, state: batch.state, revision: batch.revision, templateId: batch.templateSnapshot.templateId,
    templateName: batch.templateSnapshot.name, ...batch.set, billCount: batch.bills.length, fileCount: batch.evidenceIds.length,
    netPayment: netPayment(batch.bills), categoryTotals: categoryTotals(batch.bills), submitErrors: errors, warnings,
    bills: batch.bills.map(b => billView(batch, b, numbers)), transactionNo: batch.transactionNo, steps: batch.steps, error: batch.error,
    ...(batch.slip && { slip: shownSlip(batch.slip) }), ...(batch.slipHistory?.length && { slipHistory: batch.slipHistory.map(shownSlip) }) };
}

// ---- Changes. Each works on a copy and returns the fields to store. ----
const copy = batch => structuredClone({ set: batch.set, bills: batch.bills, evidenceIds: batch.evidenceIds, evidenceHashes: batch.evidenceHashes,
  evidenceTypes: batch.evidenceTypes, evidenceSteps: batch.evidenceSteps, evidenceNames: batch.evidenceNames, evidencePlaces: batch.evidencePlaces || {} });
const findBill = (next, billId) => next.bills.find(b => b.billId === billId) || fail(404, `ไม่พบบิล ${billId} ในชุดนี้`);
function dropUnused(next, ids) {
  for (const id of ids) {
    if (next.bills.some(b => b.evidenceIds.includes(id))) continue;
    const at = next.evidenceIds.indexOf(id);
    if (at < 0) continue;
    next.evidenceIds.splice(at, 1);
    next.evidenceHashes.splice(at, 1);
    for (const map of ['evidenceTypes', 'evidenceSteps', 'evidenceNames', 'evidencePlaces']) delete next[map][id];
  }
}
// Bill files first, in bill order, then files of later steps. Derived values follow the bills.
function finish(batch, next) {
  const hashes = new Map(next.evidenceIds.map((id, i) => [id, next.evidenceHashes[i]]));
  const rank = id => EVIDENCE_ORDER.indexOf(next.evidenceTypes[id]);
  for (const b of next.bills) if (!b.evidenceArranged) b.evidenceIds.sort((x, y) => rank(x) - rank(y));
  next.evidenceIds = [...new Set([...next.bills.flatMap(b => b.evidenceIds), ...next.evidenceIds])];
  next.evidenceHashes = next.evidenceIds.map(id => hashes.get(id));
  next.primaryEvidenceId = '';
  const context = setContext({ ...batch, ...next });
  next.extractedContext = { fields: { ...context.invoice }, lines: context.lines, warnings: [] };
  // Values the owner corrected on a later document, such as a bank account, stay.
  if (batch.confirmedContext) next.confirmedContext = { ...batch.confirmedContext, invoice: { ...batch.confirmedContext.invoice, ...context.invoice },
    payee: { ...batch.confirmedContext.payee, ...context.payee }, purpose: context.purpose, parties: context.parties, lines: context.lines };
  return next;
}
function setPlace(next, id, step, template) {
  if (step === usualPlace(template)) delete next.evidencePlaces[id];
  else next.evidencePlaces[id] = step.stepId;
}
// The files of the bills are stored with the request. A later step among their steps is the
// document that shows them.
function addFiles(next, bill, files, template) {
  const first = template.documentSteps[0].stepId;
  for (const f of files) {
    const at = next.evidenceHashes.indexOf(f.hash);
    const id = at < 0 ? f.evidenceId : next.evidenceIds[at];
    if (at < 0) {
      if (next.evidenceIds.length >= SET_MAX_FILES) fail(400, `หนึ่งชุดรับได้ไม่เกิน ${SET_MAX_FILES} ไฟล์`);
      next.evidenceIds.push(id);
      next.evidenceHashes.push(f.hash);
      next.evidenceNames[id] = f.name;
    }
    next.evidenceTypes[id] = f.evidenceType;
    next.evidenceSteps[id] = [first];
    if (f.stepIds?.length > 1) fail(400, `ไฟล์ ${f.name} แสดงได้กับเอกสารใบเดียว ระบุขั้นเดียว`);
    const place = template.documentSteps.find(s => s.stepId === f.stepIds?.[0]);
    if (place) setPlace(next, id, place, template);
    if (!bill.evidenceIds.includes(id)) bill.evidenceIds.push(id);
  }
}
// The named ones first, in the given order. The others follow as they were.
function reorder(list, names, nameOf, missing) {
  const first = [...new Set(names)].map(name => list.find(x => nameOf(x) === name) || missing(name));
  return [...first, ...list.filter(x => !first.includes(x))];
}
// Order of the bills, order of the files in a bill, and the document that shows a file.
function arrange(next, { billOrder = [], evidenceOrder = [], moves = [] }, template) {
  const fileId = id => fileIdOf(next.evidenceHashes[next.evidenceIds.indexOf(id)]);
  const noFile = name => fail(404, `ไม่พบไฟล์ ${name} ในบิลที่ระบุ`);
  next.bills = reorder(next.bills, billOrder, b => b.billId, billId => findBill(next, billId));
  for (const { billId, fileIds } of evidenceOrder) {
    const bill = findBill(next, billId);
    bill.evidenceIds = reorder(bill.evidenceIds, fileIds, fileId, noFile);
    bill.evidenceArranged = true;
  }
  for (const { billId, fileIds, step } of moves) {
    const place = template.documentSteps[step - 1] || fail(400, `ชุดนี้ไม่มีเอกสารขั้น ${step}`);
    const among = billId === undefined ? next.bills.flatMap(b => b.evidenceIds) : findBill(next, billId).evidenceIds;
    for (const id of fileIds ? reorder(among, fileIds, fileId, noFile).slice(0, new Set(fileIds).size) : among) setPlace(next, id, place, template);
  }
}
function changeSet(batch, change) {
  const next = copy(batch);
  if (change.type === 'info') Object.assign(next.set, cleanInfo(change.info));
  else if (change.type === 'bill') {
    if (!/^[A-Za-z0-9\u0E00-\u0E7F._-]{1,40}$/.test(change.billId || '')) fail(400, 'ระบุ billId เป็นตัวอักษรหรือตัวเลขไม่เกิน 40 ตัว ไม่มีช่องว่าง');
    let bill = next.bills.find(b => b.billId === change.billId);
    if (!bill) {
      if (next.bills.length >= SET_MAX_BILLS) fail(400, `หนึ่งชุดรับได้ไม่เกิน ${SET_MAX_BILLS} บิล`);
      bill = { billId: change.billId, evidenceIds: [] };
      next.bills.push(bill);
    }
    Object.assign(bill, cleanBill(change.bill));
    addFiles(next, bill, change.files || [], batch.templateSnapshot);
    // A file that did not arrive keeps the request back until it is sent again, or the
    // caller states that the files already here are all there are.
    const saved = bill.evidenceIds.map(id => next.evidenceNames[id]);
    const missing = [...new Set([...(bill.missingFiles || []), ...(change.missing || [])])].filter(name => !saved.includes(name));
    if (missing.length && change.bill?.fileCount !== bill.evidenceIds.length) bill.missingFiles = missing;
    else delete bill.missingFiles;
  } else if (change.type === 'arrange') arrange(next, change, batch.templateSnapshot);
  else if (change.type === 'removeBill') {
    const bill = findBill(next, change.billId);
    next.bills.splice(next.bills.indexOf(bill), 1);
    dropUnused(next, bill.evidenceIds);
  } else if (change.type === 'removeFiles') {
    const bill = findBill(next, change.billId);
    const ids = change.fileIds.map(fileId => bill.evidenceIds.find(id => fileIdOf(next.evidenceHashes[next.evidenceIds.indexOf(id)]) === fileId) || fail(404, `ไม่พบไฟล์ ${fileId} ใน${billName(bill)}`));
    bill.evidenceIds = bill.evidenceIds.filter(id => !ids.includes(id));
    if (bill.fileCount !== undefined) bill.fileCount = bill.evidenceIds.length;
    dropUnused(next, ids);
  } else if (change.type === 'duplicates') {
    for (const b of next.bills) {
      const found = change.found[b.billId];
      if (found?.length) b.duplicates = found;
      else delete b.duplicates;
    }
  } else if (change.type === 'duplicateDecision') {
    const bill = findBill(next, change.billId);
    const known = (bill.duplicates || []).map(d => d.id);
    if (!change.matchIds?.length || change.matchIds.some(id => !known.includes(id))) fail(409, 'รายการที่อาจซ้ำเปลี่ยนไป อ่านสถานะชุดแล้วถามเจ้าของใหม่');
    bill.duplicateDecision = { matchIds: [...new Set([...(bill.duplicateDecision?.matchIds || []), ...change.matchIds])], reason: change.reason, decidedAt: change.at };
  } else fail(400, 'Invalid change');
  const patch = finish(batch, next);
  return isDeepStrictEqual({ ...batch, ...patch }, batch) ? null : patch;
}
// Moves bills with their files. Both sets change in the same write.
function moveBills(from, to, billIds) {
  if (from.id === to.id) fail(400, 'ชุดปลายทางต้องไม่ใช่ชุดเดิม');
  const a = copy(from);
  const b = copy(to);
  for (const billId of new Set(billIds)) {
    const bill = findBill(a, billId);
    if (b.bills.some(x => x.billId === billId)) fail(409, `ชุดปลายทางมีบิล ${billId} อยู่แล้ว`);
    if (b.bills.length >= SET_MAX_BILLS) fail(400, `หนึ่งชุดรับได้ไม่เกิน ${SET_MAX_BILLS} บิล`);
    const files = bill.evidenceIds.map(id => ({ evidenceId: id, hash: a.evidenceHashes[a.evidenceIds.indexOf(id)], name: a.evidenceNames[id], evidenceType: a.evidenceTypes[id],
      // A place accounting chose goes along when the other set has that document.
      stepIds: a.evidencePlaces[id] ? to.templateSnapshot.documentSteps.filter(s => s.documentKind === placeOf(from, id).documentKind).map(s => s.stepId) : [] }));
    const moved = { ...bill, evidenceIds: [] };
    b.bills.push(moved);
    addFiles(b, moved, files, to.templateSnapshot);
    a.bills.splice(a.bills.indexOf(bill), 1);
    dropUnused(a, bill.evidenceIds);
  }
  return { from: finish(from, a), to: finish(to, b) };
}

module.exports = {
  SET_MAX_FILES, SET_MAX_BILLS, LOCKED, INFO_FIELDS, isSet, isCompleteDocsTemplate, setTemplate, isCashTemplate, cleanInfo, attachments, expenseLines, categoryTotals, setContext,
  setDigest, requestFields, nextRefId, REF_ID, certificateLines, billPeriod, slipRef, slipKeys, compareSlip, placeWarnings, checkSet, setSummary, changeSet, moveBills, fileIdOf, netPayment, billName
};
