"use strict";

const path = require('node:path');
const { readdir } = require('node:fs/promises');
const storedFiles = require('./stored-files.logic.js');
const logic = require('./local-server.logic.js');
const { deriveWorkflowProgress, getDocumentTypeDefinition, stockReceivingStep } = require('./workflow.logic.js');
const {
  normalizeChanges, changesToContext, mergeContext, carriedContext, documentPatch, assertValidStep, nextAction, paysRequester, signerNamesOf
} = require('./expense-step.logic.js');
const {
  buildWorkflowDocumentPayload
} = require('./workflow-document.logic.js');
const {
  assertStepEvidence,
  evidenceHeading,
  evidenceIdsForStep,
  evidenceKeyForStep,
  payloadForStep
} = require('./line-workflow-review.logic.js');
const { createExpenseSetServices, setNextAction, beforeVoucher, voucherOf } = require('./expense-set-native.logic.js');
const { LOCKED, isSet, isCompleteDocsTemplate, attachments, requestFields, setDigest, checkSet, certificateLines, billPeriod } = require('./expense-set.logic.js');
const {
  ACTIONS,
  assertPermission,
  assertDocumentAccess,
  actorLabel
} = require('./authorization.logic.js');
const {
  withDocumentIndexDatabase,
  allocateDocumentNumber
} = require('./document-index.logic.js');
const { requestEvidence } = require('./set-evidence.logic.js');
const { hideAccountNo } = require('./payment-account.logic.js');
const { SET_DATE_FIELDS, setDocumentDate } = require('./document-signing.logic.js');
const {
  canonicalHash
} = require('./data-backend.logic.js');
const reject = (statusCode, message) => {
  throw Object.assign(new Error(message), {
    statusCode
  });
};
// Names the files, so the reader knows what to look for and never takes the packet as complete.
const packetProblem = ({ generated, problemFiles = [] }) => !generated ? 'สร้างไฟล์ชุดรวมเอกสารไม่สำเร็จ' :
  `ชุดรวมเอกสารยังไม่สมบูรณ์ ไฟล์ที่มีปัญหา: ${problemFiles.map(f => `${f.name} (${[f.documentNo, f.reason].filter(Boolean).join(' ')})`).join(', ')}`;
const APPROVAL_PENDING = ['submitted', 'pending_approval'];
const APPROVAL_DONE = ['approved', 'received', 'completed'];
const CANCELLED = ['cancellation_pending', 'cancelled'];
const CHANGED = 'เอกสารเปลี่ยนหลังจากที่ตรวจ กรุณาดู PDF ล่าสุดและขอคำยืนยันใหม่';
// Cloud Run refuses responses over 32 MiB, and base64 adds a third.
const PACKET_MAX_BYTES = 23 * 1024 * 1024;
const PART_BYTES = 16 * 1024 * 1024;
// A caller that sends an offset gets the file in parts and joins them. size and sha256
// always describe the whole file.
async function filePart({ file, size }, offset) {
  if (offset === undefined) return { size, dataBase64: (await storedFiles.originalBytes(file)).toString('base64') };
  if (!Number.isInteger(offset) || offset < 0 || offset >= size) reject(400, 'ตำแหน่งของไฟล์ไม่ถูกต้อง');
  return { size, offset, dataBase64: (await storedFiles.originalPart(file, offset, offset + PART_BYTES)).toString('base64') };
}
const IMAGE_TYPES = { '.pdf': 'application/pdf', '.png': 'image/png' };
// One step action at a time per batch in this process. Other instances are held
// off by the cloud compare-and-swap in persistDocument.
const batchQueues = new Map();
function inBatchQueue(key, work) {
  const run = (batchQueues.get(key) || Promise.resolve()).catch(() => {}).then(work);
  batchQueues.set(key, run);
  return run.finally(() => {
    if (batchQueues.get(key) === run) batchQueues.delete(key);
  });
}
const twoDecimals = value => {
  const text = String(value ?? '').replace(/,/g, '').trim();
  return /^\d+(\.\d{1,2})?$/.test(text) ? Number(text).toFixed(2) : '';
};
const present = (source, names) => Object.fromEntries(names.filter(n => source?.[n] !== undefined && source[n] !== null && source[n] !== '').map(n => [n, source[n]]));
function createLineWorkflowNativeServices(options) {
  const {
    rootDir,
    store,
    actor,
    intakeStore,
    documentDataAdapter,
    cloudRun = false,
    hydrate = async () => null,
    hydrateTransaction = async () => null,
    persistTransaction = async () => {},
    persistDocument = async () => {},
    commitDocuments,
    companySettingsResolver,
    vendorResolver,
    inventoryCloudRepository,
    validateStock = async () => {},
    syncSheets,
    syncDrive,
    authorizeApproval = async () => null,
    signing
  } = options;
  const auth = action => assertPermission(actor, action);
  // Cloud numbers are idempotent per request key, so a retry reuses the same one.
  async function nextNumber(kind, month, requestKey) {
    if (!cloudRun) return withDocumentIndexDatabase(rootDir, db => allocateDocumentNumber(db, { documentKind: kind, accountingMonth: month }));
    return kind === 'workflow_transaction' ? documentDataAdapter.allocateWorkflowTransactionNumber({ accountingMonth: month, requestKey })
      : documentDataAdapter.allocateAccountingDocumentNumber({ documentKind: kind, accountingMonth: month, requestKey });
  }
  async function allocate(kind, month, key, lease) {
    let value = await store.getCheckpoint(lease.jobId, key);
    if (value) return value;
    value = await nextNumber(kind, month, `line:${lease.jobId}:${key}`);
    return store.checkpoint({
      ...lease,
      operationKey: key,
      result: {
        ...value,
        documentNo: value.documentNo || value.transactionNo
      }
    });
  }
  // `root` is another folder while a whole set is changed on a private copy.
  const load = (kind, no, root = rootDir) => kind === 'expense_request' ? logic.getSubmittedExpenseRequest(root, no) : kind === 'substitute_receipt' ? logic.getSubmittedSubstituteReceipt(root, no) : logic.getWorkflowDocument(root, kind, no);
  async function get(kind, no) {
    try {
      await hydrate({
        documentKind: kind,
        documentNo: no,
        localLoad: () => load(kind, no)
      });
      return await load(kind, no);
    } catch (e) {
      if (e.message.includes('not found') || e.code === 'ENOENT') return null;
      throw e;
    }
  }
  async function persist(kind, no, result) {
    await persistDocument({
      documentKind: kind,
      documentNo: no,
      result,
      localLoad: () => load(kind, no)
    });
  }
  // Resolves one document of an assistant batch for approval, from the newest
  // stored version. Documents outside the batch's own transaction never match.
  async function approvalTarget(batch, documentNo) {
    if (!batch.transactionNo) reject(409, 'รายการนี้ยังไม่มีเอกสารให้อนุมัติ');
    await hydrateTransaction(batch.transactionNo);
    const tx = await logic.getWorkflowTransactionDetail(rootDir, batch.transactionNo);
    if (!tx) reject(404, 'ไม่พบธุรกรรม');
    assertDocumentAccess(actor, tx, ACTIONS.DOCUMENT_READ);
    const docs = tx.childDocuments;
    const child = documentNo ? docs.find(d => d.documentNo === documentNo) : docs.find(d => APPROVAL_PENDING.includes(d.status)) || docs.at(-1);
    if (!child) reject(404, 'ไม่พบเอกสารในธุรกรรมนี้');
    const kind = child.documentKind;
    return { ...(await loadTarget(batch, kind, child.documentNo)), tx };
  }
  async function loadTarget(batch, kind, no, root = rootDir) {
    const record = await (root === rootDir ? get(kind, no) : load(kind, no, root));
    const stored = record?.payload;
    // Cloud rows written by a web submit hold the raw form without totals; the
    // approval rebuilds them the same way, so review shows the amount it will store.
    const payload = stored && kind === 'expense_request' ? logic.normalizeExpensePayloadForWrite(stored) : stored && kind === 'substitute_receipt' ? logic.normalizeSubstituteReceiptPayloadForWrite(stored) : stored;
    if (!payload || payload.transactionNo !== batch.transactionNo || !batch.templateSnapshot.documentSteps.some(s => s.documentKind === kind)) reject(404, 'ไม่พบเอกสารในธุรกรรมนี้');
    if (payload.stockCostSettlement || !batch.stock && (payload.receiptType === 'stock_purchase' || kind === 'goods_receipt')) reject(400, 'เอกสารที่เกี่ยวกับสต็อกต้องอนุมัติบนหน้าเว็บ');
    assertDocumentAccess(actor, payload, ACTIONS.DOCUMENT_READ);
    const status = payload.status || 'draft';
    const pdfs = status === 'draft' ? [] : await readPdfs(record.folderPath || payload.folderPath, 'pdf', root);
    return {
      kind,
      no,
      payload,
      stored,
      rawFiles: record.rawFiles || [],
      status,
      pdfs,
      amount: twoDecimals(payload.totals?.netPayment ?? payload.totals?.grossAmount ?? payload.totals?.totalAmount),
      // Identifies the exact stored version and the exact PDF bytes, whatever
      // order the store returns keys in.
      reviewToken: canonicalHash([kind, no, withoutReview(stored), pdfs.map(f => [f.fileName, f.sha256])])
    };
  }
  // Pressing "ตรวจแล้ว" changes neither the content nor the PDF, so it keeps the token.
  function withoutReview(stored) {
    if (!stored.signers?.reviewer?.reviewedAt) return stored;
    const { reviewedAt, reviewedBy, ...reviewer } = stored.signers.reviewer;
    return { ...stored, signers: { ...stored.signers, reviewer } };
  }
  async function readPdfs(folderPath, section = 'pdf', root = rootDir) {
    const folder = path.resolve(root, folderPath || '', section);
    if (!folderPath || !folder.startsWith(path.resolve(root) + path.sep)) return [];
    const names = await readdir(folder).catch(e => {
      if (e.code === 'ENOENT') return [];
      throw e;
    });
    const files = [];
    for (const fileName of names.filter(n => n.toLowerCase().endsWith('.pdf')).sort()) {
      const file = path.join(folder, fileName);
      files.push({ fileName, file, ...(await storedFiles.fileDigest(file)) });
    }
    return files;
  }
  // What a document looked like before it was taken back, with who did it and why.
  async function versionFiles(batch, kind, no) {
    const { payload } = await loadTarget(batch, kind, no);
    const versions = [];
    for (const { version, note, reason, actor: by, changedAt, fromStatus } of payload.statusHistory || []) {
      if (!/^\d{3}$/.test(version || '')) continue;
      const files = await readPdfs(payload.folderPath, path.join('versions', version));
      versions.push({ documentNo: no, version, note, reason, by, changedAt, status: fromStatus, files: files.map(f => ({ ...f, fileName: `v${version}_${f.fileName}` })) });
    }
    return versions;
  }
  const earlierVersions = async (batch, kind, no) => (await versionFiles(batch, kind, no)).map(({ files, ...v }) => ({ ...v, pdfFiles: files.map(({ fileName, sha256: hash, size }) => ({ fileName, sha256: hash, size })) }));
  // The audit packet repeats the form with its evidence. On its own it never
  // proves that the form was rendered.
  const isPacket = f => /audit-packet\.pdf$/i.test(f.fileName);
  const hasFormPdf = pdfs => pdfs.some(f => !isPacket(f));
  const approvalView = ({ kind, no, payload, status, amount }) => ({
    documentKind: kind,
    documentNo: no,
    transactionNo: payload.transactionNo,
    status,
    netPayment: amount,
    ...present(payload, ['approvedAt', 'approvedBy', 'approverSnapshot'])
  });
  const permitted = (payload, action) => {
    try {
      assertDocumentAccess(actor, payload, action);
      return true;
    } catch {
      return false;
    }
  };
  const auditName = () => `${actorLabel(actor)} (ผ่าน AI/MCP)`;
  // Live progress from the newest child documents, so a chat that was cut off
  // can continue from what is really stored.
  async function progress(batch) {
    if (!batch.transactionNo) return null;
    await hydrateTransaction(batch.transactionNo);
    const tx = await logic.getWorkflowTransactionDetail(rootDir, batch.transactionNo);
    if (!tx) reject(404, 'ไม่พบธุรกรรม');
    assertDocumentAccess(actor, tx, ACTIONS.DOCUMENT_READ);
    const docs = tx.childDocuments;
    const steps = deriveWorkflowProgress(tx, docs).steps.map((s, i) => {
      const doc = docs.find(d => d.workflowStepId === s.stepId) || docs.find(d => !d.workflowStepId && d.documentKind === s.documentKind);
      return { step: i + 1, stepId: s.stepId, documentKind: s.documentKind, label: getDocumentTypeDefinition(s.documentKind)?.label || s.documentKind,
        documentNo: doc?.documentNo || '', status: doc?.status || 'not_started', completed: s.workflowStatus === 'completed' };
    });
    const current = steps.find(s => !s.completed);
    // A set sends its documents together, so any of them may have been refused.
    for (const step of isSet(batch) && !voucherOf(steps)?.completed ? beforeVoucher(steps) : [current]) {
      if (step?.status !== 'draft') continue;
      const reason = (await get(step.documentKind, step.documentNo))?.payload?.rejectionReason;
      if (reason) Object.assign(step, { rejected: true, rejectionReason: reason });
    }
    const cancelled = CANCELLED.includes(tx.status);
    // "not_required" only says the template did not ask for Drive. Nothing was uploaded.
    const drive = ['synced', 'sync_failed'].includes(tx.driveSync?.syncStatus) ? tx.driveSync.syncStatus : 'not_synced';
    const sheet = tx.sheetSync?.syncStatus || 'not_synced';
    return {
      tx,
      cancelled,
      steps,
      current,
      view: {
        transactionNo: batch.transactionNo,
        totalSteps: steps.length,
        completedSteps: steps.filter(s => s.completed).length,
        currentStep: current || null,
        steps,
        workflowStatus: cancelled ? tx.status : tx.completedAt ? 'completed' : 'in_progress',
        ...present(tx, ['completedAt', 'completedBy']),
        googleSheet: sheet,
        googleDrive: drive,
        ...(tx.packet?.complete === false && { packetProblem: packetProblem(tx.packet), problemFiles: tx.packet.problemFiles }),
        nextAction: !cancelled && !tx.completedAt && batch.mode === 'manual' && setNextAction({ batch, steps }) || nextAction({ mode: batch.mode, cancelled, completedAt: tx.completedAt, current, sheet, drive, inSet: isSet(batch) })
      }
    };
  }
  function assertOpen(state) {
    if (!state) reject(409, 'รายการนี้ยังไม่มีธุรกรรม ให้สร้างร่างแรกก่อน');
    if (state.cancelled) reject(409, 'Workflow นี้ถูกยกเลิกหรืออยู่ระหว่างการยกเลิก');
  }
  const perBatch = (batch, work) => inBatchQueue(JSON.stringify([rootDir, batch.id]), work);
  // Runs one lifecycle change on the version just read and stores it.
  async function change(kind, no, work) {
    const result = await work();
    try {
      await persist(kind, no, result);
    } catch (e) {
      // Another instance won. Drop the local copy that was never stored.
      if (e.code === 'DOCUMENT_WRITE_CONFLICT') {
        await get(kind, no);
        reject(409, CHANGED);
      }
      throw e;
    }
  }
  // Submitting renders the PDF. The resolvers give it the same company header as the web.
  function submitDocument(kind, no, submittedBy, root = rootDir) {
    const common = { rootDir: root, vendorResolver, companySettingsResolver, signing };
    return kind === 'expense_request' ? logic.saveExpenseSubmission({ ...common, payload: { requestNo: no }, fromSet: true })
      : kind === 'substitute_receipt' ? logic.saveSubstituteReceiptSubmission({ ...common, payload: { receiptNo: no }, createStockMovements: false })
        : logic.submitWorkflowDocument({ rootDir: root, documentKind: kind, documentNo: no, submittedBy, signing });
  }
  async function submitStep(kind, no) {
    await get(kind, no);
    await change(kind, no, () => submitDocument(kind, no, auditName()));
  }
  async function refreshProgress(batch) {
    await hydrateTransaction(batch.transactionNo);
    if ((await logic.getWorkflowTransaction(rootDir, batch.transactionNo)).completedAt) return;
    const run = () => logic.refreshWorkflowTransaction({ rootDir, transactionNo: batch.transactionNo, regeneratePacket: false });
    await run();
    await persistTransaction(batch.transactionNo, { retryMutation: run });
  }
  // ---- Bill sets. The request is a copy of the set; it is only ever written from the bills. ----
  // The evidence of a set belongs to its bills, not to each document.
  const checkStep = (batch, kind, payload) => assertValidStep(kind, isSet(batch) ? { ...payload, setRef: { bills: batch.bills } } : payload);
  const isSetRequest = (batch, kind) => isSet(batch) && kind === 'expense_request';
  const inStep = (batch, payload) => payload.expenseSet?.digest === setDigest(batch);
  const setRequestData = batch => ({ ...payloadForStep(batch.confirmedContext, batch.templateSnapshot.documentSteps[0]), ...requestFields(batch), evidenceFiles: undefined });
  const setEvidence = batch => attachments(batch).map(({ id, evidenceKey, hash, name }) => ({
    evidenceKey, originalName: name, sha256: hash, type: IMAGE_TYPES[path.extname(name).toLowerCase()] || 'image/jpeg',
    read: async () => (await intakeStore.readOriginal(await intakeStore.getForUser(id, batch.lineUserId))).bytes
  }));
  const CERTIFICATES = ['substitute_receipt', 'cash_spend_declaration'];
  // A certificate of a set lists its bills and covers the first to the last of them. Its own
  // date is the day it is sent, and the one of the voucher the day of the transfer.
  const stepData = (batch, context, step) => {
    if(batch.stock) return require("./stock-native.logic.js").stockFields(batch,step,payloadForStep(context,step));
    if (!isSet(batch) || !SET_DATE_FIELDS[step.documentKind]) return payloadForStep(context, step);
    const certificate = CERTIFICATES.includes(step.documentKind);
    return { ...payloadForStep(certificate ? { ...context, lines: certificateLines(batch.bills) } : context, step), ...(certificate && billPeriod(batch.bills)),
      [SET_DATE_FIELDS[step.documentKind]]: setDocumentDate(step.documentKind, { submittedAt: new Date().toISOString() }) };
  };
  async function syncSetRequest(batch, no) {
    await get('expense_request', no);
    await change('expense_request', no, () => logic.saveExpenseDraft({ rootDir, vendorResolver, companySettingsResolver, fromSet: true,
      payload: { ...setRequestData(batch), requestNo: no }, evidence: setEvidence(batch) }));
  }
  function reviewView(target, state) {
    const { payload, stored, status, rawFiles } = target;
    const own = Object.entries(payload.evidenceFiles || {}).flatMap(([key, files]) => (files || []).map(f => ({
      name: f?.originalName || f?.storedName, heading: evidenceHeading(target.kind, key)
    }))).filter(f => f.name);
    // In a set the files are listed with the document that shows them, as in its PDF.
    const shown = f => ({ attachmentNo: f.attachmentNo, billId: f.billId, name: f.originalName || f.name, heading: `${f.attachmentNo.split('-')[0]} ${f.label}` });
    const listed = requestEvidence(stored);
    const elsewhere = listed.filter(f => f.showOn !== 'expense_request').map(f => ({ ...shown(f), shownOn: getDocumentTypeDefinition(f.showOn)?.label || f.showOn }));
    const evidence = listed.length ? listed.filter(f => f.showOn === 'expense_request').map(shown) : [...(stored.setRef?.evidence || []).map(shown), ...own];
    const at = state.steps.findIndex(s => s.documentNo === target.no);
    return {
      ...approvalView(target),
      step: at + 1,
      totalSteps: state.steps.length,
      canApprove: !state.cancelled && hasFormPdf(target.pdfs) && APPROVAL_PENDING.includes(status) && state.current?.documentNo === target.no
        && permitted(payload, ACTIONS.DOCUMENT_APPROVE) && permitted(payload, ACTIONS.DOCUMENT_COMPLETE),
      reviewToken: target.reviewToken,
      // Like the web review, the owner gets the packet with evidence when there is one.
      pdfFiles: target.pdfs.map(f => ({ fileName: f.fileName, sha256: f.sha256, size: f.size, sendToOwner: f === (target.pdfs.find(isPacket) || target.pdfs[0]) })),
      ...present(payload, ['requestTitle', 'title', 'receiptTitle', 'requesterName', 'requesterRole', 'paymentTargetName', 'payeeName', 'payeeTaxId', 'expenseVendorName', 'paymentBankName', 'paymentAccountNo', 'paymentChannel', 'paymentReference', 'expenseDate', 'documentDate', 'receiptDate', 'accountingMonth', 'businessPurpose', 'rejectionReason']),
      ...present(stored, ['updatedAt', 'submittedAt', 'signers', 'payeeAccount', 'receivedDate']),
      ...present(hideAccountNo(stored, actor), ['requesterAccount']),
      totals: payload.totals,
      lines: (payload.expenseLines || payload.lines || []).map(l => present(l, ['description', 'category', 'quantity', 'unitCost', 'amountBeforeVat', 'vatAmount', 'withholdingTax', 'lineTotal', 'netPayment', 'billId', 'date', 'purpose', 'vendor', 'billNo', 'billAmount', 'paidAmount', 'note', 'attachmentNos'])),
      ...present(payload.expenseSet, ['refId', 'billCount', 'categoryTotals']),
      ...present(stored.setRef, ['refId', 'requestNo']),
      ...(elsewhere.length && { evidenceShownElsewhere: elsewhere }),
      evidence: evidence.length || elsewhere.length ? evidence : rawFiles.map(f => ({ name: f?.name || f?.storedName })).filter(f => f.name)
    };
  }
  async function reviewOf(batch, documentNo) {
    const state = await progress(batch);
    const target = await approvalTarget(batch, documentNo || (state?.current?.status === 'not_started' ? undefined : state?.current?.documentNo));
    const view = reviewView(target, state);
    // The owner may have named one approver for this kind of document.
    if (view.canApprove) await authorizeApproval(actor, target.kind).catch(error => {
      if (!error.statusCode) throw error;
      Object.assign(view, { canApprove: false, approvalBlocked: error.message });
    });
    if (signing && APPROVAL_PENDING.includes(target.status)) {
      const { warnings } = await signing({ documentKind: target.kind, payload: target.payload, inSet: false });
      if (warnings.length) view.warnings = warnings;
    }
    const before = state.steps[view.step - 2];
    if (before?.completed && before.documentNo) {
      const { amount } = await loadTarget(batch, before.documentKind, before.documentNo);
      if (amount !== target.amount) view.warnings = [...(view.warnings || []), `ยอดไม่ตรงกับเอกสารขั้นก่อนหน้า ${before.documentNo} (${amount} บาท)`];
    }
    return view;
  }
  // The values of one step, from the confirmed invoice or the bills of a set.
  function stepFields({ batch, step, context }) {
    const data = stepData(batch, context, step);
    // The web form dates every expense line. The invoice gives one date for all of them.
    if (data.expenseLines) data.expenseLines = data.expenseLines.map(line => ({ ...line, date: line.date || data.expenseDate }));
    // A director reimbursement pays the requester. Preserve the merchant separately.
    if (paysRequester(step.documentKind, batch.templateSnapshot.templateId, isSet(batch))) {
      if (!data.requesterName?.trim()) reject(400, 'ระบุผู้เบิกก่อนสร้างใบสำคัญจ่าย');
      data.expenseVendorName = context.payee.name;
      // The tax invoice may be filed under an earlier step, so the voucher records that there is one.
      data.expenseVendorTaxInvoice = Object.values(batch.evidenceTypes || {}).includes('fullTaxInvoice');
      data.payeeName = data.requesterName;
      data.vendorId = '';
      data.vendorSnapshot = {name:data.requesterName};
    }
    return data;
  }
  // Fills one step and saves it as a draft.
  async function createStep({ batch, step, context, number }) {
    const no = number.documentNo;
    const data = {
      ...stepFields({ batch, step, context }),
      transactionNo: batch.transactionNo,
      workflowTemplateId: batch.templateSnapshot.templateId,
      workflowStepId: step.stepId,
      ownerUserId: actor.userId,
      idempotencyKey: `line:${batch.id}:${step.stepId}`
    };
    data.signerNames = signerNamesOf(context.parties);
    delete data.evidenceFiles;
    const fromSet = isSetRequest(batch, step.documentKind);
    if (fromSet) Object.assign(data, requestFields(batch));
    await validateStock(data.lines || data.expenseLines || []);
    const uploads = [];
    for (const id of fromSet ? [] : evidenceIdsForStep(batch, step.stepId)) {
      const item = await intakeStore.getForUser(id, batch.lineUserId);
      const f = await intakeStore.readOriginal(item);
      uploads.push({
        evidenceKey: evidenceKeyForStep(batch, id, step.documentKind),
        originalName: f.fileName,
        type: f.contentType,
        buffer: f.bytes
      });
    }
    const common = {
      rootDir,
      payload: data,
      uploads,
      ...(fromSet && { fromSet, evidence: setEvidence(batch) }),
      vendorResolver,
      companySettingsResolver,
      numberAllocator: async () => number
    };
    let result;
    if (step.documentKind === 'expense_request') result = await logic.saveExpenseDraft(common);else if (step.documentKind === 'substitute_receipt') result = await logic.saveSubstituteReceiptDraft(common);else result = await logic.saveWorkflowDocument({
      ...common,
      payload: buildWorkflowDocumentPayload({
        ...data,
        documentNo: no,
        sequence: number.sequence,
        status: 'draft',
        company: await companySettingsResolver()
      })
    });
    await persist(step.documentKind, no, result);
    return {
      ...result,
      documentNo: no
    };
  }
  const sets = createExpenseSetServices({ rootDir, store, actor, cloudRun, documentDataAdapter, commitDocuments, authorizeApproval, signing, vendorResolver, companySettingsResolver,
    get, load, loadTarget, hydrateTransaction, progress, perBatch, assertOpen, change, refreshProgress, createStep, stepFields, checkStep, nextNumber, submitDocument, submitStep,
    syncSetRequest, inStep, reviewView, hasFormPdf, earlierVersions, auditName, CHANGED });
  // Until the voucher is closed a set moves as a whole.
  const setMoves = (batch, state) => isSet(batch) && !voucherOf(state.steps)?.completed;
  return {
    ...sets,
    ...require("./stock-native.logic.js").purchaseServices({actor,rootDir,perBatch,progress,assertOpen,nextNumber,createStep,loadTarget,submitStep,
      refreshProgress,reviewView,hasFormPdf,authorizeApproval,change,auditName}),
    async reviewDocument({
      batch,
      documentNo
    }) {
      const view = await reviewOf(batch, documentNo);
      if (!isSet(batch)) return view;
      const versions = await earlierVersions(batch, view.documentKind, view.documentNo);
      if (setMoves(batch, await progress(batch))) delete view.canApprove;
      return { ...view, ...(versions.length && { earlierVersions: versions }) };
    },
    async workflowStatus({
      batch
    }) {
      return (await progress(batch))?.view;
    },
    // A set with its stored request and the day it was paid. An error when any of it cannot be read.
    async readSet({ batch }) {
      const state = await progress(batch);
      if (!state) return { view: null, request: null, paidOn: '' };
      const [first] = state.steps;
      const voucher = voucherOf(state.steps);
      if (!first.documentNo) reject(409, `ไม่พบใบเบิกของธุรกรรม ${batch.transactionNo}`);
      const { amount, stored } = await loadTarget(batch, first.documentKind, first.documentNo);
      let paidOn = '';
      if (voucher?.completed) {
        paidOn = (await loadTarget(batch, voucher.documentKind, voucher.documentNo)).payload.transferProof?.date;
        if (!paidOn) reject(409, `ใบสำคัญจ่าย ${voucher.documentNo} ปิดแล้วแต่ไม่มีวันที่โอน`);
      } else if (batch.slip?.status === 'closed' && !state.cancelled) reject(409, `ชุดนี้ปิดด้วยสลิปแล้ว แต่ไม่พบใบสำคัญจ่ายที่ปิดของธุรกรรม ${batch.transactionNo}`);
      return { view: state.view, paidOn, request: { amount, requesterAccount: hideAccountNo(stored, actor).requesterAccount } };
    },
    // Exact bytes of a PDF that was just reviewed. Any other version is refused.
    async readDocumentPdf({
      batch,
      documentNo,
      fileName,
      sha256: expected,
      offset
    }) {
      const target = await approvalTarget(batch, documentNo);
      const file = target.pdfs.find(f => f.fileName === fileName) ||
        (await versionFiles(batch, target.kind, target.no)).flatMap(v => v.files).find(f => f.fileName === fileName);
      if (!file || file.sha256 !== expected) reject(409, CHANGED);
      return { documentNo: target.no, fileName, sha256: file.sha256, ...(await filePart(file, offset)) };
    },
    // The file behind the web page's packet button, read as it is stored. Never
    // rendered here and never replaced by another PDF when it is missing.
    async readPacketPdf({
      batch,
      offset
    }) {
      return perBatch(batch, async () => {
        const state = await progress(batch);
        if (!state) reject(409, 'รายการนี้ยังไม่มีธุรกรรม จึงยังไม่มีชุดรวมเอกสาร');
        if (state.cancelled) reject(409, 'Workflow นี้ถูกยกเลิกหรืออยู่ระหว่างการยกเลิก จึงดาวน์โหลดชุดรวมเอกสารไม่ได้');
        const { completedSteps, totalSteps } = state.view;
        if (!state.tx.completedAt) reject(409, `Workflow ยังไม่ปิด (เสร็จ ${completedSteps} จาก ${totalSteps} ขั้น) ดาวน์โหลดชุดรวมเอกสารได้หลังปิด Workflow แล้ว`);
        const fileName = logic.WORKFLOW_PACKET_PDF_FILE_NAME;
        const { absolutePath } = await logic.getWorkflowTransactionFile({ rootDir, transactionNo: batch.transactionNo, section: 'pdf', fileName });
        const file = await storedFiles.fileDigest(absolutePath).then(digest => ({ file: absolutePath, ...digest }), e => {
          if (e.code === 'ENOENT') return { size: 0 };
          throw e;
        });
        const part = (start, end) => file.size ? storedFiles.originalPart(absolutePath, Math.max(0, start), end) : Buffer.alloc(0);
        // A file that is still being written has no end marker yet.
        if ((await part(0, 5)).toString() !== '%PDF-' || !(await part(file.size - 32, file.size)).includes('%%EOF'))
          reject(409, 'Workflow ปิดแล้ว แต่ไฟล์ชุดรวมเอกสารยังไม่พร้อม รอสักครู่แล้วลองใหม่ ถ้ายังไม่ได้ให้เปิดรายการนี้บนหน้าเว็บแล้วกดรีเฟรชสถานะเพื่อสร้างไฟล์');
        if (offset === undefined && file.size > PACKET_MAX_BYTES) reject(413, 'ไฟล์ชุดรวมเอกสารใหญ่เกินกว่าจะส่งผ่าน MCP ให้ดาวน์โหลดจากหน้าเว็บ');
        return { transactionNo: batch.transactionNo, completedAt: state.tx.completedAt, ...present(state.view, ['packetProblem', 'problemFiles']), fileName, sha256: file.sha256, ...(await filePart(file, offset)) };
      });
    },
    // Runs a change to the batch's files while no step is being prepared. A step
    // that already has a document keeps the files that document was made with.
    async withOpenSteps({
      batch: { id },
      work
    }) {
      return perBatch({ id }, async () => {
        const batch = await store.get(id);
        const state = await progress(batch);
        if (state) {
          assertOpen(state);
          assertDocumentAccess(actor, state.tx, ACTIONS.DOCUMENT_EDIT);
          if (state.tx.completedAt) reject(409, 'Workflow นี้ปิดแล้ว เพิ่มไฟล์ไม่ได้');
        }
        return work({ batch, lockedStepIds: (state?.steps || []).filter(s => s.documentNo).map(s => s.stepId) });
      });
    },
    // Changes the bills of one or more sets while their requests are still drafts, then
    // writes each request again from its bills. Repeating finishes a request left behind.
    async changeSets({
      ids,
      work
    }) {
      const sorted = [...new Set(ids)].sort();
      const requests = {};
      const run = async () => {
        for (const id of sorted) {
          const state = await progress(await store.get(id));
          if (!state) continue;
          assertOpen(state);
          assertDocumentAccess(actor, state.tx, ACTIONS.DOCUMENT_EDIT);
          const { status, documentNo } = state.steps[0];
          if (state.tx.completedAt || !['draft', 'not_started'].includes(status)) reject(409, LOCKED);
          requests[id] = documentNo;
        }
        const result = await work();
        for (const id of sorted) if (requests[id]) {
          const batch = await store.get(id);
          if (inStep(batch, (await get('expense_request', requests[id])).payload)) continue;
          await syncSetRequest(batch, requests[id]);
          await refreshProgress(batch);
        }
        return result;
      };
      return sorted.reduceRight((next, id) => () => perBatch({ id }, next), run)();
    },
    // Fills the current step from the confirmed invoice and submits it, which
    // renders its PDF. Repeating returns the same document.
    async prepareStep({
      batch: { id },
      changes
    }) {
      return perBatch({ id }, async () => {
        const batch = await store.get(id);
        const state = await progress(batch);
        assertOpen(state);
        const { current, tx } = state;
        if (!current || tx.completedAt) return null;
        if (setMoves(batch, state)) reject(409, 'ชุดหลายบิลเตรียมเอกสารพร้อมกันทั้งชุด');
        const kind = current.documentKind;
        const step = batch.templateSnapshot.documentSteps.find(s => s.stepId === current.stepId);
        if (!step || step.receiptType === 'stock_purchase' || step.documentKind === 'goods_receipt') reject(400, 'ขั้นตอนนี้ต้องทำบนหน้าเว็บ');
        let no = current.documentNo;
        if (no && changes) reject(409, 'เอกสารของขั้นตอนนี้ถูกสร้างแล้ว เรียกอีกครั้งโดยไม่ส่ง changes ตรวจ PDF แล้วใช้คำสั่งแก้เอกสารหากต้องแก้');
        if (!no) {
          auth(ACTIONS.DOCUMENT_CREATE);
          assertDocumentAccess(actor, tx, ACTIONS.DOCUMENT_EDIT);
          const { templateId } = batch.templateSnapshot;
          const partial = changes ? changesToContext(normalizeChanges(changes, kind, templateId, isSet(batch))) : {};
          const context = mergeContext(batch.confirmedContext, partial);
          // Refuse before a number is taken: a gap would need explaining later.
          let data;
          try {
            data = stepData(batch, context, step);
          } catch (e) {
            reject(400, `${e.message}\nให้เจ้าของยืนยันรายการของเอกสารนี้ แล้วส่งเป็น changes.lines`);
          }
          // The certificate of a set refers to the files that are attached to the request.
          checkStep(batch, kind, data);
          if (!isSet(batch)) assertStepEvidence(batch, step);
          if (paysRequester(kind, templateId, isSet(batch)) && !data.requesterName?.trim()) reject(400, 'ระบุผู้เบิกก่อนสร้างใบสำคัญจ่าย');
          const carried = carriedContext(partial, kind);
          if (Object.keys(carried).length) await store.reviseContext({ id, actor, changes: carried });
          const number = await nextNumber(kind, context.invoice.accountingMonth, `line:${batch.jobId}:${step.stepId}:number`);
          no = (await createStep({ batch, step, context, number })).documentNo;
        }
        let target = await loadTarget(batch, kind, no);
        if (target.status === 'draft') {
          if (isSetRequest(batch, kind)) {
            const { errors } = checkSet(batch);
            if (errors.length) reject(400, errors.join('\n'));
            if (!inStep(batch, target.payload)) {
              await syncSetRequest(batch, no);
              target = await loadTarget(batch, kind, no);
            }
          } else if (kind === 'expense_request' && isCompleteDocsTemplate(batch.templateSnapshot) &&
              !batch.evidenceIds.some(e => ['receipt', 'fullTaxInvoice'].includes(batch.evidenceTypes?.[e] || 'receipt')))
            reject(400, 'ไม่มีทั้งใบกำกับภาษีและใบเสร็จ ใช้ชุดเอกสารครบไม่ได้');
          if (target.payload.rejectionReason) reject(409, `เอกสารนี้ไม่ได้รับอนุมัติ (${target.payload.rejectionReason}) ให้แก้ด้วยคำสั่งแก้เอกสารก่อนส่งใหม่`);
          assertDocumentAccess(actor, target.payload, ACTIONS.DOCUMENT_SUBMIT);
          checkStep(batch, kind, target.payload);
          await submitStep(kind, no);
        }
        await refreshProgress(batch);
        return reviewOf(batch, no);
      });
    },
    // The owner's approval of exactly the reviewed version: approve, then
    // complete the step. A retry continues where the last attempt stopped.
    async approveStep({
      purchase=false,
      batch,
      documentNo: no,
      reviewToken,
      netPayment
    }) {
      return perBatch(batch, async () => {
        const target = await approvalTarget(batch, no);
        const { tx, kind, payload } = target;
        if(batch.stock && kind==="goods_receipt"){
          auth(ACTIONS.STOCK_RECEIVE);
          const pv=tx.childDocuments.find(c=>c.documentKind==="payment_voucher");
          const paid=pv && (await get("payment_voucher",pv.documentNo))?.payload;
          if(paid?.status!=="completed"||!paid.transferProof?.transfers?.length||paid.transferProof.amount!==batch.stock.total)
            reject(409,"ใบสำคัญจ่ายยังไม่ปิดด้วยสลิป");
          const lines=batch.confirmedContext.lines;
          if(payload.receivedDate!==batch.stock.received?.receivedDate || payload.lines.length!==lines.length ||
             lines.some((l,i)=>["stockSkuId","quantity","unitCost","description","lineTotal"].some(k=>String(l[k])!==String(payload.lines[i][k]))))
            reject(409,"ใบรับสินค้าไม่ตรงกับรายการที่ยืนยัน");
        }
        if(batch.stock && (!purchase||!batch.stockApproval)) reject(409,"ต้องอนุมัติทั้งชุด");
        if (isSet(batch) && setMoves(batch, await progress(batch)))
          reject(409, 'ชุดหลายบิลอนุมัติทีละใบผ่านคำสั่งนี้ไม่ได้ ให้เจ้าของอนุมัติทั้งชุดด้วย expense_set_approve แล้วปิดใบสำคัญจ่ายด้วยสลิปผ่าน expense_set_close');
        assertDocumentAccess(actor, payload, ACTIONS.DOCUMENT_APPROVE);
        assertDocumentAccess(actor, payload, ACTIONS.DOCUMENT_COMPLETE);
        if (CANCELLED.includes(tx.status)) reject(409, 'Workflow นี้ถูกยกเลิกหรืออยู่ระหว่างการยกเลิก');
        const by = auditName();
        const already = APPROVAL_DONE.includes(target.status);
        if (already) {
          const last = (payload.statusHistory || []).filter(h => h.toStatus === 'approved').at(-1);
          const same = last?.via === 'mcp' && last.reviewToken === reviewToken || target.reviewToken === reviewToken;
          if (!same || twoDecimals(netPayment) !== target.amount) reject(409, `เอกสารนี้อนุมัติไปแล้ว${payload.approvedBy ? ` โดย ${payload.approvedBy}` : ''} อ่านสถานะล่าสุดก่อนทำต่อ`);
        } else {
          if (!APPROVAL_PENDING.includes(target.status)) reject(409, 'เอกสารยังไม่อยู่ในสถานะรออนุมัติ ให้เตรียมเอกสารและส่ง PDF ให้เจ้าของตรวจก่อน');
          if (reviewToken !== target.reviewToken) reject(409, CHANGED);
          if (!target.amount || twoDecimals(netPayment) !== target.amount) reject(409, 'ยอดที่ยืนยันไม่ตรงกับยอดในเอกสาร');
          if (!hasFormPdf(target.pdfs)) reject(409, 'เอกสารนี้ยังไม่มี PDF ให้ตรวจ');
          if (isSetRequest(batch, kind) && !inStep(batch, payload)) reject(409, 'ใบเบิกไม่ตรงกับบิลในชุด ให้ตีกลับเพื่อแก้แล้วส่งขออนุมัติใหม่');
          const current = deriveWorkflowProgress(tx, tx.childDocuments).steps.find(s => s.workflowStatus !== 'completed');
          if (current?.documentKind !== kind || payload.workflowStepId && payload.workflowStepId !== current.stepId) reject(409, 'เอกสารนี้ไม่ใช่ขั้นตอนปัจจุบัน');
          const approverSnapshot = await authorizeApproval(actor, kind);
          if(batch.stock && !approverSnapshot) reject(409,"ตั้งผู้อนุมัติก่อน "+kind);
          const common = { rootDir, approvedBy: by, approverSnapshot, audit: { via: 'mcp', actorUserId: actor.userId, reviewToken } };
          await change(kind, no, () => kind === 'expense_request' ? logic.approveExpenseRequest({ ...common, requestNo: no })
            : kind === 'substitute_receipt' ? logic.approveSubstituteReceipt({ ...common, receiptNo: no })
              : logic.approveWorkflowDocument({ ...common, documentKind: kind, documentNo: no }));
        }
        if(batch.stock && kind==="payment_voucher" && !batch.stock.paid.length){
          await refreshProgress(batch);
          return {waiting:true};
        }
        if (target.status !== 'completed') {
          await get(kind, no);
          await change(kind, no, () => kind === 'expense_request' ? logic.completeExpenseRequest({ rootDir, requestNo: no, completedBy: by })
            : kind === 'substitute_receipt' ? logic.completeSubstituteReceipt({ rootDir, receiptNo: no, completedBy: by })
              : logic.completeWorkflowDocument({ rootDir, documentKind: kind, documentNo: no, completedBy: by, inventoryCloudRepository,
              ...(batch.stock && kind==="payment_voucher" && {stockPayment:require("./stock-native.logic.js").proofFields(batch.stock.paid,batch.stock.total,by)}) }));
        }
        await refreshProgress(batch);
        return { ...approvalView(await loadTarget(batch, kind, no)), alreadyApproved: already };
      });
    },
    // The owner's refusal: records the reason, edits the same document and
    // submits it again, which renders a new PDF for another review.
    async reviseStep({
      batch,
      documentNo: no,
      reviewToken,
      reason,
      changes
    }) {
      return perBatch(batch, async () => {
        const target = await approvalTarget(batch, no);
        const { tx, kind, payload, stored } = target;
        for (const action of [ACTIONS.DOCUMENT_REJECT, ACTIONS.DOCUMENT_EDIT, ACTIONS.DOCUMENT_SUBMIT]) assertDocumentAccess(actor, payload, action);
        if (CANCELLED.includes(tx.status)) reject(409, 'Workflow นี้ถูกยกเลิกหรืออยู่ระหว่างการยกเลิก');
        if (APPROVAL_DONE.includes(target.status)) reject(409, 'เอกสารนี้อนุมัติไปแล้ว แก้ผ่านคำสั่งนี้ไม่ได้');
        const templateId = batch.templateSnapshot.templateId;
        const fromSet = isSetRequest(batch, kind);
        if (fromSet && ['lines', 'documentDate', 'payeeName', 'payeeTaxId'].some(k => changes?.[k] !== undefined))
          reject(400, 'รายการ วันที่ และผู้ขายของชุดหลายบิลมาจากบิล ให้ดึงกลับด้วย expense_set_pull_back แล้วแก้ที่บิลด้วย expense_set_save_bill');
        if (isSet(batch) && !fromSet && changes?.documentDate !== undefined) reject(400, 'วันที่เอกสารของชุดหลายบิลระบบลงให้เอง ใบรับรองใช้วันที่ส่งขออนุมัติ ใบสำคัญจ่ายใช้วันที่โอนตามสลิป');
        if (isSet(batch) && !fromSet && changes?.lines !== undefined) reject(400, 'รายการของชุดหลายบิลมาจากบิล ให้ดึงกลับด้วย expense_set_pull_back แล้วแก้ที่บิลด้วย expense_set_save_bill');
        // The voucher of a set stays a draft until the slip closes it.
        const keepDraft = isSet(batch) && kind === 'payment_voucher' && target.status === 'draft';
        const wanted = normalizeChanges(changes, kind, templateId, isSet(batch));
        const carried = carriedContext(changesToContext(wanted), kind);
        const changesHash = canonicalHash([reason, wanted]);
        const last = (payload.statusHistory || []).filter(h => h.toStatus === 'draft').at(-1);
        const retry = last?.via === 'mcp' && last.reviewToken === reviewToken && last.changesHash === changesHash;
        const pending = APPROVAL_PENDING.includes(target.status);
        if (!retry && reviewToken !== target.reviewToken) reject(409, CHANGED);
        if (!(retry && pending)) {
          const patch = documentPatch(wanted, kind, templateId);
          if (kind === 'expense_request' && (patch.expenseLines || patch.expenseDate)) {
            patch.expenseLines = (patch.expenseLines || payload.expenseLines).map(line => ({ ...line, date: patch.expenseDate || line.date || payload.expenseDate }));
          }
          const edited = { ...payload, ...patch };
          checkStep(batch, kind, edited);
          if (pending) {
            const common = { rootDir, rejectedBy: auditName(), reason, audit: { via: 'mcp', actorUserId: actor.userId, reviewToken, changesHash, reason } };
            await change(kind, no, () => kind === 'expense_request' ? logic.rejectExpenseRequest({ ...common, requestNo: no })
              : kind === 'substitute_receipt' ? logic.rejectSubstituteReceipt({ ...common, receiptNo: no })
                : logic.rejectWorkflowDocument({ ...common, documentKind: kind, documentNo: no }));
          }
          if (fromSet) {
            await syncSetRequest(await store.reviseContext({ id: batch.id, actor, changes: carried, request: true }), no);
            await submitStep(kind, no);
            await refreshProgress(batch);
            return reviewOf(await store.get(batch.id), no);
          }
          const draft = (await get(kind, no)).payload;
          const common = { rootDir, vendorResolver, companySettingsResolver };
          const month = { accountingMonth: stored.accountingMonth || payload.accountingMonth };
          const company = await companySettingsResolver();
          await change(kind, no, () => kind === 'expense_request' ? logic.saveExpenseDraft({ ...common, payload: { ...month, ...patch, requestNo: no } })
            : kind === 'substitute_receipt' ? logic.saveSubstituteReceiptDraft({ ...common, payload: { ...month, ...patch, receiptNo: no } })
              : logic.saveWorkflowDocument({ ...common, payload: buildWorkflowDocumentPayload({ ...draft, ...patch, company }) }));
          if (!keepDraft) await submitStep(kind, no);
        }
        if (Object.keys(carried).length) await store.reviseContext({ id: batch.id, actor, changes: carried });
        await refreshProgress(batch);
        return reviewOf(batch, no);
      });
    },
    // Closes the workflow once every step is done. Never touches Google.
    async completeWorkflow({
      batch
    }) {
      return perBatch(batch, async () => {
        const state = await progress(batch);
        assertOpen(state);
        assertDocumentAccess(actor, state.tx, ACTIONS.DOCUMENT_COMPLETE);
        if (state.current) reject(409, 'ยังไม่เสร็จสิ้นทุกขั้นตอนของ Workflow');
        if (!state.tx.completedAt) {
          const run = () => logic.completeWorkflowTransaction({ rootDir, transactionNo: batch.transactionNo, completedBy: auditName(), autoSyncDrive: false, companySettingsResolver });
          await run();
          await persistTransaction(batch.transactionNo, { retryMutation: run });
        }
        return (await progress(batch)).view;
      });
    },
    // Records a closed monthly set in Google without asking again. Only what is not
    // recorded yet is done, so repeating is safe, and a failure never reopens the set.
    async recordSet({
      batch
    }) {
      return perBatch(batch, async () => {
        let state = await progress(batch);
        assertOpen(state);
        assertDocumentAccess(actor, state.tx, ACTIONS.ACCOUNTING_SYNC);
        if (!isSet(batch)) reject(409, 'ลงอัตโนมัติได้เฉพาะชุดรายเดือน');
        if (!state.tx.completedAt) reject(409, 'ต้องปิดชุดให้เสร็จก่อนจึงจะลงได้');
        if (state.view.googleDrive === 'synced' && state.view.googleSheet === 'synced') return { recorded: true, problems: [] };
        const no = batch.transactionNo;
        if (!state.tx.packet?.complete || (await logic.missingWorkflowFiles(rootDir, no)).length) {
          const run = () => logic.refreshWorkflowTransaction({ rootDir, transactionNo: no, companySettingsResolver });
          await run();
          await persistTransaction(no, { retryMutation: run });
          state = await progress(batch);
        }
        if (!state.tx.packet?.complete) return { recorded: false, problems: [{ target: 'files', message: packetProblem(state.tx.packet || {}) }] };

        const problems = [];
        const attempt = async (target, label, sync) => {
          try {
            const result = await sync(no);
            if (result.syncStatus !== 'synced') throw Object.assign(new Error(result.message || result.error || ''), { statusCode: 409 });
            return true;
          } catch (e) {
            // Provider details stay on the server.
            console.error(`ลง ${label} ของ ${no} ไม่สำเร็จ: ${e.message}`);
            problems.push({ target, message: /^[\u0E00-\u0E7F]/.test(e.message) ? e.message : `ลง ${label} ไม่สำเร็จ` });
            return false;
          }
        };
        // Drive first: the row in the sheet carries the link to the folder.
        const uploaded = state.view.googleDrive !== 'synced' && await attempt('googleDrive', 'Google Drive', syncDrive);
        if (uploaded || state.view.googleSheet !== 'synced') await attempt('googleSheet', 'Google Sheet', syncSheets);
        return { recorded: !problems.length, problems };
      });
    },
    async syncWorkflow({
      batch,
      target
    }) {
      return perBatch(batch, async () => {
        const state = await progress(batch);
        assertOpen(state);
        assertDocumentAccess(actor, state.tx, ACTIONS.ACCOUNTING_SYNC);
        if (!state.tx.completedAt) reject(409, 'ต้องปิด Workflow ให้เสร็จก่อนจึงจะซิงก์ได้');
        let result;
        try {
          result = await (target === 'drive' ? syncDrive : syncSheets)(batch.transactionNo);
        } catch (e) {
          // Provider details stay on the server.
          reject(e.statusCode || 409, /^[\u0E00-\u0E7F]/.test(e.message) ? e.message : 'ซิงก์ไม่สำเร็จ อ่านสถานะก่อนลองอีกครั้ง');
        }
        if (result.syncStatus !== 'synced') reject(409, result.message || result.error || 'ซิงก์ไม่สำเร็จ');
        return {
          ...present(result, ['syncStatus', 'spreadsheetUrl', 'sheetName', 'rowNumber', 'billSheetName', 'billRowCount', 'driveFolderUrl', 'syncedAt']),
          ...(await progress(batch)).view
        };
      });
    },
    async ensureTransaction({
      batch,
      lease
    }) {
      auth(ACTIONS.DOCUMENT_CREATE);
      const n = await allocate('workflow_transaction', batch.confirmedContext.invoice.accountingMonth, 'transaction-number', lease);
      const no = n.transactionNo || n.documentNo;
      await hydrateTransaction(no);
      let tx = await logic.getWorkflowTransaction(rootDir, no);
      if (!tx) tx = await logic.startWorkflowTransaction({
        rootDir,
        templateId: batch.templateSnapshot.templateId,
        templateSnapshot: batch.stock ? {...batch.templateSnapshot,stockRef:batch.stock.refId} : batch.templateSnapshot,
        accountingMonth: batch.confirmedContext.invoice.accountingMonth,
        title: batch.confirmedContext.purpose.title,
        ownerUserId: actor.userId,
        allocation: {
          ...n,
          transactionNo: no
        }
      });
      assertDocumentAccess(actor, tx, ACTIONS.DOCUMENT_EDIT);
      await persistTransaction(no);
      return tx;
    },
    async ensureStepDocument({
      batch,
      step,
      context,
      lease
    }) {
      auth(ACTIONS.DOCUMENT_CREATE);
      const tx = await logic.getWorkflowTransactionDetail(rootDir, batch.transactionNo);
      assertDocumentAccess(actor, tx, ACTIONS.DOCUMENT_EDIT);
      const position = tx.steps.findIndex(s => s.stepId === step.stepId);
      if (position < 0 || tx.steps.slice(0, position).some(s => s.workflowStatus !== 'completed')) throw new Error('ขั้นตอนก่อนหน้ายังไม่เสร็จสิ้น');
      const n = await allocate(step.documentKind, context.invoice.accountingMonth, step.stepId + ':number', lease);
      const no = n.documentNo;
      const existing = await get(step.documentKind, no);
      if (existing) {
        await persist(step.documentKind, no, existing);
        return {
          ...existing,
          documentNo: no
        };
      }
      return createStep({ batch, step, context, number: n });
    },
    async complete({
      batch,
      step,
      lease
    }) {
      const kind = step.documentKind,
        no = step.documentNo;
      const who = actorLabel(actor);
      let record = await get(kind, no);
      assertDocumentAccess(actor, record?.payload || record, ACTIONS.DOCUMENT_COMPLETE);
      const run = async (action, permission, fn) => {
        auth(permission);
        await hydrateTransaction(batch.transactionNo);
        record = await get(kind, no);
        assertDocumentAccess(actor, record?.payload || record, permission);
        await store.renew({
          ...lease,
          leaseMs: 600000
        });
        const result = await fn();
        await persist(kind, no, result);
        record = await load(kind, no);
      };
      let status = record.status || record.payload?.status;
      if (status === 'draft') {
        await run('submit', ACTIONS.DOCUMENT_SUBMIT, () => submitDocument(kind, no, who));
        status = record.status;
      }
      if (['submitted', 'pending_approval'].includes(status)) {
        const approverSnapshot = await authorizeApproval(actor, kind);
        await run('approve', ACTIONS.DOCUMENT_APPROVE, () => kind === 'expense_request' ? logic.approveExpenseRequest({
          rootDir,
          requestNo: no,
          approvedBy: who,
          approverSnapshot
        }) : kind === 'substitute_receipt' ? logic.approveSubstituteReceipt({
          rootDir,
          receiptNo: no,
          approvedBy: who,
          approverSnapshot
        }) : logic.approveWorkflowDocument({
          rootDir,
          documentKind: kind,
          documentNo: no,
          approvedBy: who,
          approverSnapshot
        }));
        status = record.status;
      }
      // A transaction started before goods receipts added stock still adds it here.
      await hydrateTransaction(batch.transactionNo);
      const receivingStep = stockReceivingStep(await logic.getWorkflowTransaction(rootDir, batch.transactionNo));
      if (kind === 'substitute_receipt' && step.receiptType === 'stock_purchase' && status === 'approved' && !receivingStep) {
        await run('receive', ACTIONS.STOCK_RECEIVE, () => logic.receiveSubstituteReceiptStock({
          rootDir,
          receiptNo: no,
          receivedDate: batch.confirmedContext.invoice.receivedDate,
          receivedBy: who,
          inventoryCloudRepository
        }));
        status = record.status;
      }
      if (receivingStep?.stepId === step.stepId) auth(ACTIONS.STOCK_RECEIVE);
      if (status !== 'completed') await run('complete', ACTIONS.DOCUMENT_COMPLETE, () => kind === 'expense_request' ? logic.completeExpenseRequest({
        rootDir,
        requestNo: no,
        completedBy: who
      }) : kind === 'substitute_receipt' ? logic.completeSubstituteReceipt({
        rootDir,
        receiptNo: no,
        completedBy: who
      }) : logic.completeWorkflowDocument({
        rootDir,
        documentKind: kind,
        documentNo: no,
        completedBy: who,
        inventoryCloudRepository
      }));
    },
    async refresh({
      batch
    }) {
      const run = () => logic.refreshWorkflowTransaction({
        rootDir,
        transactionNo: batch.transactionNo,
        regeneratePacket: false
      });
      await run();
      await persistTransaction(batch.transactionNo, { retryMutation: run });
    }
  };
}
module.exports = {
  createLineWorkflowNativeServices
};
