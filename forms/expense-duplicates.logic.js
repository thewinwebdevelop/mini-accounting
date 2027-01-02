"use strict";
// Finds expenses that may already have been claimed, across the web and MCP. It only
// reports them: whether a bill really is a repeat is the owner's decision.
const WEB_KINDS = { expense_request: 'requestNo', substitute_receipt: 'receiptNo', payment_voucher: 'documentNo', payee_acknowledgement: 'documentNo', cash_spend_declaration: 'documentNo' };
const CANCELLED = ['cancelled'];
const DETAILS = ['billNo', 'vendorName', 'date', 'amount'];
const text = value => String(value ?? '').normalize('NFKC').trim();
const cents = value => Math.round(Number(String(value ?? '').replace(/,/g, '')) * 100) || 0;
const number = value => text(value).toUpperCase().replace(/\s+/g, '');
const digits = value => text(value).replace(/\D/g, '');
// Written in the same normal form as text(), which splits the Thai sara am.
const COMPANY_WORDS = new RegExp(String.raw`บริษัท|ห้างหุ้นส่วนจำกัด|ห้างหุ้นส่วน|หจก\.?|บจก\.?|บมจ\.?|\(มหาชน\)|มหาชน|จำกัด|ร้าน|\bcompany\b|\bco\b|\bltd\b|\blimited\b`.normalize('NFKC'), 'g');
function vendorKey(name) {
  const plain = text(name).toLowerCase();
  const strip = value => value.replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
  return strip(plain.replace(COMPANY_WORDS, ' ')) || strip(plain);
}
// Words long enough to be a bill number. Dates and the system's own numbers are not.
const tokensOf = value => new Set((text(value).toUpperCase().match(/[A-Z0-9][A-Z0-9/_-]{5,}/g) || [])
  .filter(t => digits(t).length >= 4 && !/^(REQ|TXN|SR|PV|PO|GR|PA|CD|DOC)-?\d{4}/.test(t) && !/^\d{1,4}[-/]\d{1,2}[-/]\d{1,4}$/.test(t) && !/^(19|20|25)\d{6}$/.test(t)));
function mentions(haystack, billNo) {
  if (billNo.length < 4) return false;
  const all = text(haystack).toUpperCase();
  for (let at = all.indexOf(billNo); at >= 0; at = all.indexOf(billNo, at + 1))
    if (!/[A-Z0-9]/.test(all[at - 1] || '') && !/[A-Z0-9]/.test(all[at + billNo.length] || '')) return true;
  return false;
}
const record = ({ vendorName, taxId, billNo, date, amount, words = '', ...rest }) => ({
  ...rest, billNo: text(billNo), vendorName: text(vendorName), date: text(date), amount: (cents(amount) / 100).toFixed(2),
  vendor: vendorKey(vendorName), taxId: digits(taxId), number: number(billNo), words, payments: [[text(date), cents(amount)]]
});

function billRecord(batch, bill) {
  const amount = bill.paidAmount || (cents(bill.amountBeforeVat) + cents(bill.vatAmount) - cents(bill.withholdingTax)) / 100;
  return record({ id: `${batch.id}:${bill.billId}`, batchId: batch.id, transactionNo: batch.transactionNo || '', ownerUserId: batch.ownerUserId,
    label: `${batch.transactionNo || `ชุด ${batch.set.title}`} บิล ${bill.billId}`,
    vendorName: bill.vendorName, taxId: bill.taxId, billNo: bill.documentNo, date: bill.expenseDate, amount, words: [bill.description, bill.purpose].join(' ') });
}
function invoiceRecord(batch) {
  const fields = batch.reviewedContext || { ...batch.extractedContext?.fields, lines: batch.extractedContext?.lines };
  const amount = (fields.lines || []).reduce((sum, l) => sum + cents(l.amountBeforeVat) + cents(l.vatAmount) - cents(l.withholdingTax), 0) / 100;
  return record({ id: batch.id, batchId: batch.id, transactionNo: batch.transactionNo || '', ownerUserId: batch.ownerUserId,
    label: batch.transactionNo || `รายการนำเข้า ${fields.documentNo || batch.id}`,
    vendorName: fields.vendorName, taxId: fields.taxId, billNo: fields.documentNo, date: fields.expenseDate, amount, words: fields.description });
}
// Web documents have no bill number of their own. It is usually typed in the title or a line.
// A stock line describes the product by its code, which is the same on every purchase.
function documentRecord(source) {
  const d = source.payload && typeof source.payload === 'object' ? { ...source, ...source.payload } : source;
  const kind = d.documentKind;
  const documentNo = text(d[WEB_KINDS[kind]] || d.documentNo);
  const lines = d.expenseLines || d.lines || [];
  const date = d.expenseDate || d.receiptDate || d.documentDate;
  // A form being submitted has no totals yet; receipt lines carry a quantity and unit cost.
  const beforeVat = l => cents(l.amountBeforeVat) || Math.round(Number(l.quantity || 1) * cents(l.unitCost)) || 0;
  const netOf = l => l.netPayment ?? l.lineTotal ?? (beforeVat(l) + cents(l.vatAmount) - cents(l.withholdingTax)) / 100;
  const amount = d.totals?.netPayment ?? d.totals?.totalAmount ?? d.totals?.grossAmount ?? lines.reduce((sum, l) => sum + cents(netOf(l)), 0) / 100;
  const result = record({ id: documentNo, documentKind: kind, transactionNo: text(d.transactionNo), ownerUserId: d.ownerUserId, status: d.status, label: documentNo,
    vendorName: d.expenseVendorName || d.paymentTargetName || d.payeeName || d.vendorSnapshot?.name, taxId: d.payeeTaxId || d.vendorSnapshot?.taxId,
    date, amount, words: [d.requestTitle, d.receiptTitle, d.title, d.businessPurpose, d.paymentReference, ...lines.flatMap(l => [l.stockSkuId || l.sku ? '' : l.description, l.note])].map(text).join(' ') });
  // One line of a document may be the whole bill.
  for (const l of lines) result.payments.push([text(l.date || date), cents(netOf(l))]);
  return result;
}

const sameVendor = (a, b) => Boolean(a.taxId && a.taxId === b.taxId || a.vendor && a.vendor === b.vendor);
const samePayment = (a, b) => a.payments.some(([date, amount]) => date && amount > 0 && b.payments.some(p => p[0] === date && p[1] === amount));
function isRepeat(a, b) {
  if (!sameVendor(a, b)) return false;
  if (a.number && b.number) return a.number === b.number;
  if (a.number && mentions(b.words, a.number) || b.number && mentions(a.words, b.number)) return true;
  if (!a.number && !b.number) {
    const known = tokensOf(b.words);
    if ([...tokensOf(a.words)].some(t => known.has(t))) return true;
  }
  return samePayment(a, b);
}

// Batches report for the documents made from them, so those documents are left out.
function expenseRecords({ batches = [], documents = [] }) {
  const web = documents.map(documentRecord);
  const open = new Set(web.filter(d => !CANCELLED.includes(d.status)).map(d => d.transactionNo));
  const closed = new Set(web.map(d => d.transactionNo).filter(no => no && !open.has(no)));
  const fromBatch = new Set(batches.map(b => b.transactionNo).filter(Boolean));
  return [
    ...batches.filter(b => !closed.has(b.transactionNo)).flatMap(b => b.bills ? b.bills.map(bill => billRecord(b, bill)) : [invoiceRecord(b)]),
    ...web.filter(d => d.id && !CANCELLED.includes(d.status) && !fromBatch.has(d.transactionNo))
  ];
}
function findDuplicates(target, records) {
  return records.filter(r => r.id !== target.id && !(r.transactionNo && r.transactionNo === target.transactionNo && !(r.batchId && r.batchId === target.batchId)) &&
    // A request and the substitute receipt behind it describe one payment.
    (!r.documentKind || !target.documentKind || r.documentKind === target.documentKind) && isRepeat(target, r));
}
// Someone without access to the original only learns its number.
const describe = (r, canRead) => ({ id: r.id, label: r.label, ...(r.transactionNo && { transactionNo: r.transactionNo }), ...(r.batchId && { batchId: r.batchId }),
  ...(canRead(r) && Object.fromEntries(DETAILS.filter(k => r[k]).map(k => [k, r[k]]))) });

module.exports = { WEB_KINDS, billRecord, invoiceRecord, documentRecord, expenseRecords, findDuplicates, describe, vendorKey };
