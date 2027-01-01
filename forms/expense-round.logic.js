"use strict";
// Every monthly set of an accounting month in one answer, and what was still unpaid at the
// end of that month. A total is given only when nothing is missing from it.
const { checkSet, netPayment, billName } = require("./expense-set.logic.js");

const LABELS = {
  draft: "ร่าง ยังไม่ส่งขออนุมัติ", waiting_approval: "รออนุมัติ", rejected: "ไม่ได้รับอนุมัติ รอแก้", waiting_transfer: "อนุมัติแล้ว รอโอน",
  waiting_decision: "มีสลิปแล้วแต่ข้อมูลไม่ตรง รอเจ้าของตัดสิน", paid: "โอนแล้ว", cancellation_pending: "อยู่ระหว่างยกเลิก", cancelled: "ยกเลิกแล้ว",
};
// A total by status always names these, also at zero; the others only when there is one.
const ALWAYS = ["draft", "waiting_approval", "waiting_transfer", "paid"];
const AT_ONCE = 4;
const cents = value => Math.round(Number(value || 0) * 100);
const sum = rows => (rows.reduce((total, row) => total + cents(row.netPayment), 0) / 100).toFixed(2);
const monthEnd = month => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
const withAccount = ({ last4, bankName, accountNo, accountName }) => ({ bankName, accountName, last4, ...(accountNo && { accountNo }) });

async function inOrder(items, work) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < items.length) {
      const at = next++;
      results[at] = await work(items[at]);
    }
  }));
  return results;
}

// What must be settled on each bill, without the bills that are fine.
function problemBills(batch) {
  const { errors, warnings } = checkSet(batch);
  return batch.bills.map(bill => {
    const own = `${billName(bill)}: `;
    const problems = [...errors, ...warnings].filter(message => message.startsWith(own)).map(message => message.slice(own.length));
    return { billId: bill.billId, documentNo: bill.documentNo || "", vendorName: bill.vendorName || "", problems };
  }).filter(bill => bill.problems.length);
}
function statusOf({ batch, view, paidOn }) {
  if (["cancelled", "cancellation_pending"].includes(view?.workflowStatus)) return view.workflowStatus;
  if (paidOn) return "paid";
  if (batch.slip) return "waiting_decision";
  const before = (view?.steps || []).filter(step => step.documentKind !== "payment_voucher");
  if (before.some(step => step.rejected)) return "rejected";
  if (!before.length || ["draft", "not_started"].includes(before[0].status)) return "draft";
  return before.every(step => step.completed) ? "waiting_transfer" : "waiting_approval";
}

async function expenseRound({ actor, workflow, accountingMonth, signing, now = () => new Date() }) {
  const asOf = monthEnd(accountingMonth);
  const { sets, missing } = await workflow.store.listSetsThrough({ actor, accountingMonth });
  const native = workflow.native(actor);
  async function row(batch) {
    const { refId, set, bills } = batch;
    const about = { refId, batchId: batch.id, accountingMonth: set.accountingMonth, title: set.title };
    try {
      const { view, request, paidOn } = await native.readSet({ batch });
      const total = netPayment(bills);
      if (request && cents(request.amount) !== cents(total)) throw Object.assign(new Error(`ยอดใบเบิก ${request.amount} บาท ไม่ตรงกับยอดรวมบิล ${total} บาท`), { statusCode: 409 });
      const status = statusOf({ batch, view, paidOn });
      const { errors, warnings } = checkSet(batch);
      const ofBills = message => bills.some(bill => message.startsWith(`${billName(bill)}: `));
      const open = ["draft", "rejected"].includes(status);
      const notes = [...(open ? errors : []), ...warnings].filter(message => !ofBills(message));
      // Once sent, a request keeps its own copy of the account.
      let account = request?.requesterAccount;
      if (signing && ["draft", "rejected", "waiting_approval", "waiting_transfer", "waiting_decision"].includes(status)) {
        const current = await signing.accountOf(batch.ownerUserId);
        if (account && current && account.accountNo && account.accountNo !== current.accountNo) notes.push("บัญชีรับเงินในใบเบิกไม่ตรงกับบัญชีปัจจุบันในหน้าข้อมูลส่วนตัว ตรวจก่อนโอน");
        account ||= current;
        if (!account) notes.push(`${set.requesterName} ยังไม่ได้กรอกบัญชีรับเงินในหน้าข้อมูลส่วนตัว`);
        const change = await signing.accountChange({ userId: batch.ownerUserId, setId: batch.id });
        if (change) notes.push(change);
      }
      if (status === "paid" && !(view.googleSheet === "synced" && view.googleDrive === "synced")) notes.push("โอนเงินแล้ว แต่ยังลง Google Sheet หรือ Google Drive ไม่ครบ");
      if (view?.packetProblem) notes.push(view.packetProblem);
      return { ...about, templateName: batch.templateSnapshot.name, requesterName: set.requesterName, status, statusLabel: LABELS[status], billCount: bills.length, netPayment: total,
        account: account ? withAccount(account) : null, transferDate: paidOn || "", ...(batch.slip?.status === "waiting" && { slipDate: batch.slip.date }),
        transactionNo: batch.transactionNo || "", requestNo: view?.steps[0].documentNo || "", voucherNo: view?.steps.at(-1).documentNo || "",
        problemBills: problemBills(batch), warnings: notes, googleSheet: view?.googleSheet || "not_synced", googleDrive: view?.googleDrive || "not_synced" };
    } catch (error) {
      if (!error.statusCode) console.warn("[expense-round] set not read", refId, error.code || error.name);
      return { ...about, unread: error.statusCode ? error.message : "อ่านเอกสารของชุดนี้ไม่ได้" };
    }
  }
  // An earlier set whose slip closed it by then was paid and needs no second look.
  const wanted = sets.filter(batch => batch.set.accountingMonth === accountingMonth || !(batch.slip?.status === "closed" && batch.slip.date <= asOf));
  const rows = await inOrder(wanted, row);
  const unread = [...missing, ...rows.filter(r => r.unread).map(r => ({ refId: r.refId, accountingMonth: r.accountingMonth, reason: r.unread }))];
  const read = rows.filter(r => !r.unread);
  const cancelled = r => ["cancelled", "cancellation_pending"].includes(r.status);
  const part = (list, gaps) => gaps.length
    ? { complete: false, total: null, missing: gaps, incompleteTotal: sum(list), message: `ดึงได้ไม่ครบ ขาด ${gaps.map(gap => gap.refId).join(", ")} ยอดที่เห็นยังไม่ใช่ยอดสมบูรณ์` }
    : { complete: true, total: sum(list), missing: [] };
  // A set that could not be read may have any status, so then no status has a full total either.
  const byStatus = (list, gaps) => Object.keys(LABELS).map(status => ({ status, list: list.filter(r => r.status === status) }))
    .filter(({ status, list: own }) => own.length || ALWAYS.includes(status))
    .map(({ status, list: own }) => ({ status, statusLabel: LABELS[status], setCount: own.length, total: gaps.length ? null : sum(own), ...(gaps.length && { incompleteTotal: sum(own) }) }));
  const inMonth = r => r.accountingMonth === accountingMonth;
  const counted = read.filter(r => inMonth(r) && !cancelled(r));
  const unpaid = read.filter(r => !cancelled(r) && !(r.transferDate && r.transferDate <= asOf));
  return {
    accountingMonth, readAt: now().toISOString(), ...part(counted, unread.filter(inMonth)), setCount: counted.length, totalsByStatus: byStatus(counted, unread.filter(inMonth)), sets: counted,
    cancelledSets: read.filter(r => inMonth(r) && cancelled(r)).map(({ refId, title, status, statusLabel }) => ({ refId, title, status, statusLabel })),
    unpaidAtMonthEnd: { asOf, ...part(unpaid, unread), setCount: unpaid.length, totalsByStatus: byStatus(unpaid, unread),
      sets: unpaid.map(({ refId, accountingMonth: month, title, requesterName, status, statusLabel, netPayment: amount, account, transferDate }) => ({ refId, accountingMonth: month, title, requesterName, status, statusLabel, netPayment: amount, account, transferDate })) },
  };
}

module.exports = { expenseRound, monthEnd };
