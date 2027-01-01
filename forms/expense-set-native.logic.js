"use strict";
// What happens to a monthly set after its bills: all documents are prepared together, the
// owner approves them once, accounting may pull the set back, and the transfer slip closes
// the voucher. Approving, pulling back and closing change several things at once, so they
// run on a private copy first and are stored together or not at all.
const os = require('node:os');
const path = require('node:path');
const { cp, mkdir, mkdtemp, readdir, rm } = require('node:fs/promises');
const { PAGE_COPIES, assertPacketFits, shareFile } = require('./stored-files.logic.js');
const logic = require('./local-server.logic.js');
const { buildWorkflowDocumentPayload } = require('./workflow-document.logic.js');
const { rebuildDocumentIndex } = require('./document-index.logic.js');
const { requestEvidence } = require('./set-evidence.logic.js');
const { contentHash, thaiDate } = require('./document-signing.logic.js');
const { canonicalHash } = require('./data-backend.logic.js');
const { isSet, setDigest, placeWarnings, checkSet, compareSlip, slipKeys } = require('./expense-set.logic.js');
const { ACTIONS, assertDocumentAccess, actorLabel } = require('./authorization.logic.js');

const PENDING = ['submitted', 'pending_approval'];
const DONE = ['approved', 'received', 'completed'];
const VOUCHER = 'payment_voucher';
// What a later document takes from the bills. Anything else on it was written for that document.
const FROM_BILLS = ['lines', 'certificationStartDate', 'certificationEndDate', 'requesterName', 'requesterRole', 'businessPurpose', 'title', 'receiptTitle'];
const VOUCHER_FROM_BILLS = [...FROM_BILLS, 'payeeName', 'vendorId', 'vendorSnapshot', 'expenseVendorName', 'expenseVendorTaxInvoice'];
const reject = (statusCode, message, code) => {
  throw Object.assign(new Error(message), { statusCode, ...(code && { code }) });
};
const plainHash = value => canonicalHash(JSON.parse(JSON.stringify(value ?? null)));
const pick = (source, names) => Object.fromEntries(names.filter(n => source[n] !== undefined).map(n => [n, source[n]]));
const beforeVoucher = steps => steps.slice(0, Math.max(0, steps.findIndex(s => s.documentKind === VOUCHER)));
const voucherOf = steps => steps.find(s => s.documentKind === VOUCHER);

// What the assistant does next while the voucher is open. Undefined afterwards: the steps
// after the voucher go one at a time, like in any other workflow.
function setNextAction({ batch, steps }) {
  const voucher = voucherOf(steps);
  if (!isSet(batch) || !voucher || voucher.completed) return undefined;
  const before = beforeVoucher(steps);
  if (before.some(s => s.rejected)) return 'revise_step';
  if (!voucher.documentNo || before.some(s => !PENDING.includes(s.status) && !DONE.includes(s.status))) return 'prepare_set';
  if (before.some(s => !s.completed)) return 'ask_owner_approval';
  return batch.slip?.status === 'waiting' ? 'ask_owner_decision' : 'close_set';
}

// Originals, PDFs, earlier versions and page copies are never changed in place, only replaced,
// so the copy can share them. Returns what was new.
const SHARED = ['raw', 'pdf', 'versions', PAGE_COPIES];
async function shareFiles(from, to) {
  const entries = await readdir(from, { withFileTypes: true }).catch(e => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  await mkdir(to, { recursive: true });
  const there = await readdir(to);
  const added = [];
  for (const { name } of entries.filter(e => e.isFile() && !there.includes(e.name))) {
    const target = path.join(to, name);
    await shareFile(path.join(from, name), target);
    added.push(target);
  }
  for (const { name } of entries.filter(e => e.isDirectory())) added.push(...await shareFiles(path.join(from, name), path.join(to, name)));
  return added;
}

function createExpenseSetServices({ rootDir, store, actor, cloudRun, documentDataAdapter, commitDocuments, authorizeApproval, signing, vendorResolver, companySettingsResolver,
  get, load, loadTarget, hydrateTransaction, progress, perBatch, assertOpen, change, refreshProgress, createStep, stepFields, checkStep, nextNumber, submitDocument, submitStep,
  syncSetRequest, inStep, reviewView, hasFormPdf, earlierVersions, auditName, CHANGED }) {
  const openSet = async id => {
    const batch = await store.get(id);
    if (!isSet(batch)) reject(409, 'รายการนี้ไม่ใช่ชุดหลายบิล');
    const state = await progress(batch);
    assertOpen(state);
    const voucher = voucherOf(state.steps);
    return { batch, state, before: beforeVoucher(state.steps), voucher };
  };
  const refsOf = steps => steps.filter(s => s.documentNo).map(s => ({ kind: s.documentKind, no: s.documentNo }));

  // Runs `work` on a private copy of the documents and stores every changed one together.
  async function together(batch, refs, work) {
    // Beside the documents on Cloud Run, so that both can share the files.
    const beside = cloudRun ? path.join(rootDir, 'work') : os.tmpdir();
    await mkdir(beside, { recursive: true });
    const dir = await mkdtemp(path.join(beside, 'expense-set-'));
    try {
      await hydrateTransaction(batch.transactionNo);
      const transaction = await logic.getWorkflowTransaction(rootDir, batch.transactionNo);
      const docs = [];
      for (const { kind, no } of refs) {
        // The version is read before the content: a write in between fails the commit.
        const expectedSourceHash = cloudRun ? await documentDataAdapter.getSourceHash({ documentKind: kind, documentNo: no }) : '';
        const record = await get(kind, no);
        if (!record) reject(404, 'ไม่พบเอกสารในธุรกรรมนี้');
        docs.push({ kind, no, expectedSourceHash, folderPath: record.folderPath || record.payload.folderPath, before: plainHash(record.payload) });
      }
      await cp(path.join(rootDir, transaction.folderPath), path.join(dir, transaction.folderPath), { recursive: true });
      for (const { folderPath } of docs) {
        const [from, to] = [path.join(rootDir, folderPath), path.join(dir, folderPath)];
        await cp(from, to, { recursive: true, filter: source => !SHARED.includes(path.relative(from, source)) });
        for (const name of SHARED) await shareFiles(path.join(from, name), path.join(to, name));
      }
      await rebuildDocumentIndex(dir);
      const result = await work(dir);
      const changed = [];
      for (const doc of docs) {
        const { payload } = await load(doc.kind, doc.no, dir);
        if (plainHash(payload) !== doc.before) changed.push({ ...doc, documentKind: doc.kind, documentNo: doc.no, payload });
      }
      if (changed.length) {
        if (cloudRun) await commitDocuments({ rootDir: dir, documents: changed });
        else await storeLocally(dir, batch.transactionNo, docs, changed);
        for (const doc of changed) await get(doc.kind, doc.no);
      }
      if (cloudRun) for (const { folderPath } of docs) await shareFiles(path.join(dir, folderPath, PAGE_COPIES), path.join(rootDir, folderPath, PAGE_COPIES));
      return result;
    } catch (e) {
      if (e.code !== 'DOCUMENT_WRITE_CONFLICT') throw e;
      for (const { kind, no } of refs) await get(kind, no);
      reject(409, CHANGED, 'DOCUMENT_CHANGED');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  function storeLocally(dir, transactionNo, docs, changed) {
    return logic.withWorkflowMutationGate(rootDir, transactionNo, async () => {
      await logic.assertWorkflowMutationAllowed(rootDir, transactionNo);
      for (const doc of docs)
        if (plainHash((await load(doc.kind, doc.no))?.payload) !== doc.before) throw Object.assign(new Error(CHANGED), { code: 'DOCUMENT_WRITE_CONFLICT' });
      const undo = path.join(dir, 'undo');
      const put = async (from, to) => {
        for (const name of ['data', 'pdf', 'working-md', 'versions']) await rm(path.join(to, name), { recursive: true, force: true });
        await cp(from, to, { recursive: true, filter: source => source !== path.join(from, 'raw') });
      };
      for (const { folderPath } of changed) await put(path.join(rootDir, folderPath), path.join(undo, folderPath));
      const stored = [];
      const added = [];
      try {
        for (const { folderPath } of changed) {
          added.push(...await shareFiles(path.join(dir, folderPath, 'raw'), path.join(rootDir, folderPath, 'raw')));
          stored.push(folderPath);
          await put(path.join(dir, folderPath), path.join(rootDir, folderPath));
        }
      } catch (e) {
        for (const file of added) await rm(file, { force: true });
        for (const folderPath of stored) await put(path.join(undo, folderPath), path.join(rootDir, folderPath));
        throw e;
      } finally {
        await rebuildDocumentIndex(rootDir);
      }
    });
  }

  const setToken = (batch, targets) => canonicalHash([setDigest(batch), targets.map(t => [t.no, t.reviewToken])]);
  // A later document repeats the request it was sent with. Another request makes it out of date.
  async function outOfDate(batch, target, root = rootDir) {
    if (target.kind === 'expense_request') return !inStep(batch, target.payload);
    const { setRef } = await logic.readRequestRef(root, { ...target.stored, documentKind: target.kind });
    return plainHash(setRef) !== plainHash(target.stored.setRef);
  }

  // Writes the bills again on a draft that already exists.
  async function syncDraft(batch, step, target) {
    const { kind, no, stored } = target;
    const patch = pick(stepFields({ batch, step, context: batch.confirmedContext }), kind === VOUCHER ? VOUCHER_FROM_BILLS : FROM_BILLS);
    const common = { rootDir, vendorResolver, companySettingsResolver };
    if (kind === 'substitute_receipt')
      return change(kind, no, () => logic.saveSubstituteReceiptDraft({ ...common, payload: { accountingMonth: stored.accountingMonth, ...patch, receiptNo: no } }));
    const payload = buildWorkflowDocumentPayload({ ...stored, ...patch, company: await companySettingsResolver() });
    if (contentHash(payload) === contentHash(stored)) return undefined;
    return change(kind, no, () => logic.saveWorkflowDocument({ ...common, payload }));
  }

  // Creates and sends every document before the voucher, in order, and keeps the voucher as
  // a draft. Repeating continues where it stopped and sends again what became out of date.
  async function prepareSet({ batch: { id } }) {
    return perBatch({ id }, async () => {
      const { batch, state, before, voucher } = await openSet(id);
      if (voucher.completed) return false;
      const stepOf = ({ stepId }) => batch.templateSnapshot.documentSteps.find(s => s.stepId === stepId);
      const ensure = async (current) => {
        if (current.documentNo) return current.documentNo;
        assertDocumentAccess(actor, state.tx, ACTIONS.DOCUMENT_EDIT);
        const step = stepOf(current);
        // Refuse before a number is taken: a gap would need explaining later.
        checkStep(batch, step.documentKind, stepFields({ batch, step, context: batch.confirmedContext }));
        const number = await nextNumber(step.documentKind, batch.set.accountingMonth, `line:${batch.jobId}:${step.stepId}:number`);
        return (await createStep({ batch, step, context: batch.confirmedContext, number })).documentNo;
      };
      let requestSentAt = '';
      for (const current of before) {
        const kind = current.documentKind;
        const created = !current.documentNo;
        const no = await ensure(current);
        let target = await loadTarget(batch, kind, no);
        if (target.status !== 'draft') {
          if (!(await outOfDate(batch, target))) {
            if (kind === 'expense_request') requestSentAt = target.stored.submittedAt || '';
            continue;
          }
          if (kind === 'expense_request' || DONE.includes(target.status))
            reject(409, `เอกสาร ${no} ไม่ตรงกับใบเบิกล่าสุด ให้ทีมบัญชีดึงชุดกลับด้วย expense_set_pull_back แล้วเตรียมใหม่`);
          await change(kind, no, () => logic.returnDocumentToDraft({ rootDir, documentKind: kind, documentNo: no, actor: auditName(), reason: 'ใบเบิกเปลี่ยนหลังจากส่งเอกสารนี้', note: 'superseded', audit: { via: 'mcp', actorUserId: actor.userId } }));
          target = await loadTarget(batch, kind, no);
        }
        assertDocumentAccess(actor, target.payload, ACTIONS.DOCUMENT_SUBMIT);
        const { rejectionReason, rejectedAt } = target.stored;
        if (kind === 'expense_request') {
          const { errors } = checkSet(batch);
          if (errors.length) reject(400, errors.join('\n'));
          if (!inStep(batch, target.payload)) {
            await syncSetRequest(batch, no);
            target = await loadTarget(batch, kind, no);
          }
          const files = requestEvidence(target.payload).map(f => f.name);
          await assertPacketFits(path.join(rootDir, target.payload.folderPath, 'raw'), files);
          if (target.stored.rejectionReason) reject(409, `เอกสารนี้ไม่ได้รับอนุมัติ (${rejectionReason}) ให้แก้ด้วยคำสั่งแก้เอกสารก่อนส่งใหม่`);
        } else if (!created) {
          // A new request after the refusal means that the bills were corrected.
          if (rejectionReason && !(requestSentAt > (rejectedAt || ''))) reject(409, `เอกสาร ${no} ไม่ได้รับอนุมัติ (${rejectionReason}) ให้แก้ด้วยคำสั่งแก้เอกสารก่อนส่งใหม่`);
          await syncDraft(batch, stepOf(current), target);
          target = await loadTarget(batch, kind, no);
        }
        checkStep(batch, kind, target.payload);
        await submitStep(kind, no);
        if (kind === 'expense_request') requestSentAt = (await load(kind, no)).payload.submittedAt || '';
      }
      const no = await ensure(voucher);
      const draft = await loadTarget(batch, VOUCHER, no);
      if (draft.status === 'draft') await syncDraft(batch, stepOf(voucher), draft);
      await refreshProgress(batch);
      return true;
    });
  }

  // Everything the owner sees before the one approval.
  async function reviewSet({ batch: { id } }) {
    const { batch, state, before, voucher } = await openSet(id);
    if (!before.every(s => s.documentNo)) return {};
    const targets = [];
    for (const { kind, no } of refsOf(before)) targets.push(await loadTarget(batch, kind, no));
    const warnings = placeWarnings(batch);
    let blocked = '';
    let permitted = true;
    for (const target of targets) {
      try {
        for (const action of [ACTIONS.DOCUMENT_APPROVE, ACTIONS.DOCUMENT_COMPLETE]) assertDocumentAccess(actor, target.payload, action);
      } catch {
        permitted = false;
      }
      if (!PENDING.includes(target.status)) continue;
      if (permitted && !blocked) await authorizeApproval(actor, target.kind).catch(error => {
        if (!error.statusCode) throw error;
        blocked = error.message;
      });
      if (signing) warnings.push(...(await signing({ documentKind: target.kind, payload: target.payload, inSet: false })).warnings);
      if (target.stored.signers?.reviewer && !target.stored.signers.reviewer.reviewedAt) warnings.push(`ผู้ตรวจยังไม่ได้กด "ตรวจแล้ว" ใน ${target.no} ช่องผู้ตรวจจะไม่มีวันที่`);
    }
    const waiting = targets.filter(t => t.status !== 'completed');
    // The voucher follows from the same approval, and has its own approver box.
    if (waiting.length && voucher.documentNo && !voucher.completed) warnings.push(...(await signing?.approverWarnings?.({ documentKind: VOUCHER, payload: { setRef: batch.refId } }) || []));
    const ready = waiting.length > 0 && targets.every(t => PENDING.includes(t.status) || DONE.includes(t.status)) && targets.every(t => hasFormPdf(t.pdfs));
    const view = target => {
      const { canApprove, ...rest } = reviewView(target, state);
      return rest;
    };
    return {
      documents: targets.map(view),
      ...(voucher.documentNo && !voucher.completed && { voucherDraft: view(await loadTarget(batch, VOUCHER, voucher.documentNo)) }),
      approval: {
        refId: batch.refId, netPayment: targets[0].amount, documentNos: targets.map(t => t.no), setReviewToken: setToken(batch, targets),
        canApprove: ready && permitted && !blocked, alreadyApproved: !waiting.length, ...(blocked && { approvalBlocked: blocked }), ...(warnings.length && { warnings: [...new Set(warnings)] })
      }
    };
  }

  const act = (name, root, { kind, no }, more) => kind === 'expense_request' ? logic[`${name}ExpenseRequest`]({ rootDir: root, requestNo: no, ...more })
    : kind === 'substitute_receipt' ? logic[`${name}SubstituteReceipt`]({ rootDir: root, receiptNo: no, ...more })
      : logic[`${name}WorkflowDocument`]({ rootDir: root, documentKind: kind, documentNo: no, ...more });

  // One approval by the owner for exactly the versions just shown, recorded on every document.
  async function approveSet({ batch: { id }, setReviewToken, netPayment }) {
    return perBatch({ id }, async () => {
      const { batch, state, before } = await openSet(id);
      if (!before.every(s => s.documentNo)) reject(409, 'เตรียมเอกสารของชุดให้ครบด้วย expense_prepare_step และส่ง PDF ให้เจ้าของตรวจก่อน');
      const refs = refsOf(before);
      const result = already => ({ refId: batch.refId, netPayment, documentNos: refs.map(r => r.no), alreadyApproved: already });
      const approvals = [];
      for (const { kind, no } of refs) {
        const { payload, amount } = await loadTarget(batch, kind, no);
        for (const action of [ACTIONS.DOCUMENT_APPROVE, ACTIONS.DOCUMENT_COMPLETE]) assertDocumentAccess(actor, payload, action);
        approvals.push({ amount, entry: (payload.statusHistory || []).filter(h => h.toStatus === 'approved').at(-1) });
      }
      if (before.every(s => s.completed)) {
        if (approvals.some(a => a.entry?.setReviewToken === setReviewToken) && approvals.every(a => Number(a.amount) === Number(netPayment))) {
          await refreshProgress(batch);
          return result(true);
        }
        reject(409, 'ชุดนี้อนุมัติครบแล้ว อ่านสถานะล่าสุดก่อนทำต่อ');
      }
      await together(batch, refs, async root => {
        const targets = [];
        for (const { kind, no } of refs) targets.push(await loadTarget(batch, kind, no, root));
        const draft = targets.find(t => !PENDING.includes(t.status) && !DONE.includes(t.status));
        if (draft) reject(409, `เอกสาร ${draft.no} ยังไม่ได้ส่งขออนุมัติ เตรียมชุดใหม่แล้วส่ง PDF ให้เจ้าของตรวจ`);
        for (const target of targets) if (await outOfDate(batch, target, root)) reject(409, `เอกสาร ${target.no} ไม่ตรงกับใบเบิกล่าสุด เตรียมชุดใหม่แล้วขออนุมัติอีกครั้ง`, 'DOCUMENT_CHANGED');
        if (setToken(batch, targets) !== setReviewToken) reject(409, CHANGED, 'DOCUMENT_CHANGED');
        if (!targets.every(t => t.amount && Number(t.amount) === Number(netPayment))) reject(409, 'ยอดที่ยืนยันไม่ตรงกับยอดในเอกสารของชุด');
        if (!targets.every(t => hasFormPdf(t.pdfs))) reject(409, 'มีเอกสารที่ยังไม่มี PDF ให้ตรวจ');
        for (const target of targets) {
          if (PENDING.includes(target.status)) await act('approve', root, target, { approvedBy: auditName(), approverSnapshot: await authorizeApproval(actor, target.kind),
            audit: { via: 'mcp', actorUserId: actor.userId, reviewToken: target.reviewToken, setReviewToken } });
          if (target.status !== 'completed') await act('complete', root, target, { completedBy: auditName() });
        }
      });
      await refreshProgress(batch);
      return result(false);
    });
  }

  // Accounting takes back a set that was sent or approved but not paid. The versions so far
  // stay in every document's folder and the whole set needs a new approval.
  async function pullBackSet({ batch: { id }, reason }) {
    return perBatch({ id }, async () => {
      const { batch, state, before, voucher } = await openSet(id);
      for (const action of [ACTIONS.DOCUMENT_APPROVE, ACTIONS.DOCUMENT_REJECT, ACTIONS.DOCUMENT_EDIT]) assertDocumentAccess(actor, state.tx, action);
      if (state.tx.completedAt || voucher.completed) reject(409, 'ชุดนี้โอนเงินและปิดใบสำคัญจ่ายแล้ว แก้ย้อนหลังไม่ได้ ให้ปรับยอดในรอบถัดไป');
      if (batch.slip) reject(409, `มีสลิปโอนเงินของชุดนี้แล้ว (วันที่ ${batch.slip.date}) ดึงกลับไม่ได้ ถ้าแนบสลิปผิดชุดให้เจ้าของตัดสินก่อน`);
      const refs = refsOf([...before, voucher]);
      if (!before.some(s => s.documentNo && s.status !== 'draft') && ['draft', 'not_started'].includes(voucher.status)) {
        const earlier = [];
        for (const { kind, no } of refs) earlier.push(...await earlierVersions(batch, kind, no));
        if (earlier.some(v => v.reason === reason)) return { refId: batch.refId, alreadyPulledBack: true, earlierVersions: earlier };
        reject(409, 'เอกสารของชุดนี้เป็นร่างอยู่แล้ว แก้บิลได้เลย');
      }
      await together(batch, refs, async root => {
        for (const { kind, no } of refs) await logic.returnDocumentToDraft({ rootDir: root, documentKind: kind, documentNo: no, actor: auditName(), reason, note: 'pulled_back', audit: { via: 'mcp', actorUserId: actor.userId } });
      });
      await refreshProgress(batch);
      const earlier = [];
      for (const { kind, no } of refs) earlier.push(...await earlierVersions(batch, kind, no));
      return { refId: batch.refId, alreadyPulledBack: false, earlierVersions: earlier };
    });
  }

  // Closes the voucher with the slip of the transfer. Everything must agree with the approved
  // request; what does not is kept for the owner, and nothing is closed.
  async function closeSet({ batch: { id }, slip, webSlips = [], acceptance }) {
    const { checkSlipFile, slipFields, renderSlip } = require('./voucher-slip.logic.js');
    return perBatch({ id }, async () => {
      const { batch, state, before, voucher } = await openSet(id);
      assertDocumentAccess(actor, state.tx, ACTIONS.DOCUMENT_COMPLETE);
      const file = await checkSlipFile(slip);
      const keys = slipKeys({ sha256: file.sha256, reference: slip.reference });
      const closed = (payload, already) => ({ closed: true, alreadyClosed: already, refId: batch.refId, voucherNo: voucher.documentNo, transferDate: payload.transferProof.date,
        netPayment: payload.transferProof.amount, closedBy: payload.completedBy, closedAt: payload.completedAt });
      // The same slip again only finishes what an interrupted call left behind.
      const closedBefore = async () => {
        if (!voucher.documentNo) return null;
        const { payload } = await loadTarget(batch, VOUCHER, voucher.documentNo);
        if (payload.status !== 'completed') return null;
        if (!slipKeys(payload.transferProof || {}).some(k => keys.includes(k)))
          reject(409, `ชุด ${batch.refId} ปิดแล้วด้วยสลิปเลขอ้างอิง ${payload.transferProof?.reference || '-'} วันที่ ${payload.transferProof?.date || '-'} ใช้สลิปอื่นปิดซ้ำไม่ได้`);
        await store.settleSlip({ id, actor, keys: slipKeys(payload.transferProof) });
        await refreshProgress(batch);
        return closed(payload, true);
      };
      const earlier = await closedBefore();
      if (earlier) return earlier;
      const used = webSlips.find(s => s.documentNo !== voucher.documentNo && slipKeys(s).some(k => keys.includes(k)));
      if (used) reject(409, `สลิปนี้ใช้ปิด ${used.documentNo} (${used.refId || used.transactionNo || 'ไม่มีชุด'}) ไปแล้ว ใช้ปิดชุด ${batch.refId} ไม่ได้`, 'SLIP_USED');
      await store.assertSlipFree({ id, actor, keys });
      if (!voucher.documentNo || !before.every(s => s.completed)) reject(409, 'เอกสารก่อนใบสำคัญจ่ายยังไม่ได้รับอนุมัติครบทุกใบ ปิดชุดไม่ได้');
      const request = (await loadTarget(batch, 'expense_request', before[0].documentNo)).stored;
      for (const { kind, no } of refsOf(before)) if (await outOfDate(batch, await loadTarget(batch, kind, no))) reject(409, `เอกสาร ${no} ไม่ตรงกับใบเบิกล่าสุด ปิดชุดไม่ได้`);
      const mismatches = compareSlip(batch, slip, { approvedDate: thaiDate(request.approvedAt) });
      // The owner can only accept what was recorded and shown before.
      const shown = batch.slip?.status === 'waiting' && batch.slip.keys[0] === keys[0] && plainHash(batch.slip.mismatches) === plainHash(mismatches);
      const final = mismatches.filter(m => !m.ownerMayAccept);
      if (acceptance && shown && final.length) reject(409, `${final.map(m => m.message).join('\n')}\nข้อนี้ยืนยันให้ปิดไม่ได้ ใช้สลิปที่ถูกต้องหรือให้เจ้าของยกเลิกสลิปนี้`);
      const record = { keys, sha256: file.sha256, name: slip.name, date: slip.date, amount: slip.amount, reference: slip.reference, payeeName: slip.payeeName, refId: slip.refId, recordedAt: new Date().toISOString(), recordedBy: actorLabel(actor) };
      if (mismatches.length && !(acceptance && shown)) {
        await store.recordSlip({ id, actor, slip: { ...record, status: 'waiting', mismatches } });
        return { closed: false, refId: batch.refId, mismatches };
      }
      await store.recordSlip({ id, actor, slip: { ...record, status: 'closing', mismatches } });
      try {
        await together(batch, refsOf([...before, voucher]), async root => {
          const ref = { kind: VOUCHER, no: voucher.documentNo };
          const read = async () => (await load(VOUCHER, ref.no, root)).payload;
          const audit = { via: 'mcp', actorUserId: actor.userId, approvalOf: request.requestNo };
          const by = `ทีมบัญชีผ่าน MCP (${actorLabel(actor)})`;
          if ((await read()).status === 'draft') await submitDocument(VOUCHER, ref.no, by, root);
          const inherited = PENDING.includes((await read()).status);
          if (inherited) await act('approve', root, ref, { approvedBy: request.approvedBy, approverSnapshot: request.approverSnapshot, audit });
          const fields = slipFields(await read(), { ...slip, ...file }, by);
          Object.assign(fields.transferProof, { refId: slip.refId, payeeName: slip.payeeName, ...(mismatches.length && { acceptedByOwner: { reason: acceptance.reason, at: fields.transferProof.addedAt, mismatches: mismatches.map(m => m.message) } }) });
          // No second approval: the voucher shows who approved the request, and when.
          await renderSlip(root, { ...(await read()), ...fields, ...(inherited && { approvedAt: request.approvedAt }) }, slip.bytes);
          await act('complete', root, ref, { completedBy: by });
        });
      } catch (e) {
        // Another server closed it with the same slip at the same moment.
        const other = e.code === 'DOCUMENT_CHANGED' && await closedBefore();
        if (other) return other;
        throw e;
      }
      await store.settleSlip({ id, actor, keys });
      await refreshProgress(batch);
      return closed((await loadTarget(batch, VOUCHER, voucher.documentNo)).payload, false);
    });
  }

  // The owner decided that the recorded slip does not belong to this set.
  async function discardSlip({ batch: { id }, reason }) {
    return perBatch({ id }, async () => {
      const found = await store.get(id);
      if (!isSet(found)) reject(409, 'รายการนี้ไม่ใช่ชุดหลายบิล');
      const flow = await progress(found);
      // A slip stays with its set after the work is cancelled, until the owner lets it go.
      const cancelled = Boolean(flow?.cancelled);
      const { batch, state, voucher } = cancelled ? { batch: found, state: flow, voucher: voucherOf(flow.steps) } : await openSet(id);
      assertDocumentAccess(actor, state.tx, ACTIONS.DOCUMENT_COMPLETE);
      if (cancelled && state.tx.status !== 'cancelled') reject(409, 'ชุดนี้ยังยกเลิกไม่เสร็จ ยกเลิกให้สำเร็จบนเว็บก่อนปลดสลิป');
      if (!cancelled && voucher.completed) reject(409, 'ชุดนี้ปิดแล้ว ยกเลิกสลิปไม่ได้');
      let slip = batch.slip;
      // Attached on the web: only the cancelled voucher knows it.
      if (cancelled && !slip && !batch.slipReleased && voucher?.documentNo) {
        const proof = (await loadTarget(batch, VOUCHER, voucher.documentNo)).payload.transferProof;
        if (proof) slip = { status: 'closed', keys: slipKeys(proof), sha256: proof.sha256, date: proof.date, amount: proof.amount, reference: proof.reference };
      }
      if (!slip) reject(409, cancelled ? 'ชุดที่ยกเลิกนี้ไม่มีสลิปที่ต้องปลด หรือปลดไปแล้ว' : 'ชุดนี้ไม่มีสลิปที่รอเจ้าของตัดสิน');
      await store.discardSlip({ id, actor, reason, at: new Date().toISOString(), by: auditName(), ...(cancelled && { cancelled, slip }) });
      return { refId: batch.refId, slipDiscarded: true, ...(cancelled && { releasedAfterCancellation: true }) };
    });
  }
  return { prepareSet, reviewSet, approveSet, pullBackSet, closeSet, discardSlip };
}
module.exports = { createExpenseSetServices, setNextAction, beforeVoucher, voucherOf };
