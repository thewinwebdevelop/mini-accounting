"use strict";

const logic = require('./local-server.logic.js');
const {
  buildWorkflowDocumentPayload
} = require('./workflow-document.logic.js');
const {
  payloadForStep
} = require('./line-workflow-review.logic.js');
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
const {
  canonicalHash
} = require('./data-backend.logic.js');
const reject = (statusCode, message) => {
  throw Object.assign(new Error(message), {
    statusCode
  });
};
const APPROVAL_PENDING = ['submitted', 'pending_approval'];
const APPROVAL_DONE = ['approved', 'received', 'completed'];
// One approval at a time per document in this process. Other instances are held
// off by the cloud compare-and-swap in persistDocument.
const approvalQueues = new Map();
function inApprovalQueue(key, work) {
  const run = (approvalQueues.get(key) || Promise.resolve()).catch(() => {}).then(work);
  approvalQueues.set(key, run);
  return run.finally(() => {
    if (approvalQueues.get(key) === run) approvalQueues.delete(key);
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
    companySettingsResolver,
    vendorResolver,
    inventoryCloudRepository,
    validateStock = async () => {}
  } = options;
  const auth = action => assertPermission(actor, action);
  async function allocate(kind, month, key, lease) {
    let value = await store.getCheckpoint(lease.jobId, key);
    if (value) return value;
    value = cloudRun ? kind === 'workflow_transaction' ? await documentDataAdapter.allocateWorkflowTransactionNumber({
      accountingMonth: month,
      requestKey: `line:${lease.jobId}:${key}`
    }) : await documentDataAdapter.allocateAccountingDocumentNumber({
      documentKind: kind,
      accountingMonth: month,
      requestKey: `line:${lease.jobId}:${key}`
    }) : withDocumentIndexDatabase(rootDir, db => allocateDocumentNumber(db, {
      documentKind: kind,
      accountingMonth: month
    }));
    return store.checkpoint({
      ...lease,
      operationKey: key,
      result: {
        ...value,
        documentNo: value.documentNo || value.transactionNo
      }
    });
  }
  const load = (kind, no) => kind === 'expense_request' ? logic.getSubmittedExpenseRequest(rootDir, no) : kind === 'substitute_receipt' ? logic.getSubmittedSubstituteReceipt(rootDir, no) : logic.getWorkflowDocument(rootDir, kind, no);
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
    const record = await get(kind, child.documentNo);
    const stored = record?.payload;
    // Cloud rows written by a web submit hold the raw form without totals; the
    // approval rebuilds them the same way, so review shows the amount it will store.
    const payload = stored && kind === 'expense_request' ? logic.normalizeExpensePayloadForWrite(stored) : stored && kind === 'substitute_receipt' ? logic.normalizeSubstituteReceiptPayloadForWrite(stored) : stored;
    if (!payload || payload.transactionNo !== batch.transactionNo || !batch.templateSnapshot.documentSteps.some(s => s.documentKind === kind)) reject(404, 'ไม่พบเอกสารในธุรกรรมนี้');
    if (payload.stockCostSettlement || payload.receiptType === 'stock_purchase') reject(400, 'เอกสารที่เกี่ยวกับสต็อกต้องอนุมัติบนหน้าเว็บ');
    assertDocumentAccess(actor, payload, ACTIONS.DOCUMENT_READ);
    return {
      tx,
      kind,
      no: child.documentNo,
      payload,
      stored,
      rawFiles: record.rawFiles || [],
      status: payload.status || 'draft',
      amount: twoDecimals(payload.totals?.netPayment ?? payload.totals?.grossAmount ?? payload.totals?.totalAmount),
      // Identifies the exact stored version, whatever order the store returns keys in.
      reviewToken: canonicalHash([kind, child.documentNo, stored])
    };
  }
  const approvalView = ({ kind, no, payload, status, amount }) => ({
    documentKind: kind,
    documentNo: no,
    transactionNo: payload.transactionNo,
    status,
    netPayment: amount,
    ...present(payload, ['approvedAt', 'approvedBy'])
  });
  return {
    async reviewDocument({
      batch,
      documentNo
    }) {
      const target = await approvalTarget(batch, documentNo);
      const { tx, payload, status, rawFiles } = target;
      const evidence = Object.values(payload.evidenceFiles || {}).flat().map(f => f?.originalName || f?.storedName).filter(Boolean);
      let permitted = true;
      try {
        assertDocumentAccess(actor, payload, ACTIONS.DOCUMENT_APPROVE);
      } catch {
        permitted = false;
      }
      const blocked = ['cancellation_pending', 'cancelled'].includes(tx.status);
      return {
        ...approvalView(target),
        canApprove: permitted && !blocked && APPROVAL_PENDING.includes(status),
        reviewToken: target.reviewToken,
        ...present(payload, ['requestTitle', 'title', 'receiptTitle', 'requesterName', 'paymentTargetName', 'payeeName', 'expenseVendorName', 'paymentBankName', 'paymentAccountNo', 'paymentChannel', 'paymentReference', 'expenseDate', 'documentDate', 'receiptDate', 'accountingMonth', 'businessPurpose']),
        ...present(target.stored, ['updatedAt']),
        totals: payload.totals,
        lines: (payload.expenseLines || payload.lines || []).map(l => present(l, ['description', 'category', 'quantity', 'unitCost', 'amountBeforeVat', 'vatAmount', 'withholdingTax', 'lineTotal', 'netPayment'])),
        evidence: evidence.length ? evidence : rawFiles.map(f => f?.name || f?.storedName).filter(Boolean),
        documents: tx.childDocuments.map(d => ({
          documentKind: d.documentKind,
          documentNo: d.documentNo,
          status: d.status
        }))
      };
    },
    async approveDocument({
      batch,
      documentNo,
      reviewToken,
      netPayment
    }) {
      return inApprovalQueue(JSON.stringify([rootDir, documentNo]), async () => {
        const target = await approvalTarget(batch, documentNo);
        const { tx, kind, no, payload, status } = target;
        assertDocumentAccess(actor, payload, ACTIONS.DOCUMENT_APPROVE);
        if (APPROVAL_DONE.includes(status)) {
          const last = (payload.statusHistory || []).filter(h => h.toStatus === 'approved').at(-1);
          // A retry of the approval that already succeeded changes nothing.
          if (last?.via === 'mcp' && last.reviewToken === reviewToken && twoDecimals(netPayment) === target.amount) return {
            ...approvalView(target),
            alreadyApproved: true
          };
          reject(409, `เอกสารนี้อนุมัติไปแล้ว${payload.approvedBy ? ` โดย ${payload.approvedBy}` : ''}`);
        }
        if (['cancellation_pending', 'cancelled'].includes(tx.status)) reject(409, 'Workflow นี้ถูกยกเลิกหรืออยู่ระหว่างการยกเลิก');
        if (!APPROVAL_PENDING.includes(status)) reject(409, 'เอกสารยังไม่อยู่ในสถานะรออนุมัติ ต้องส่งอนุมัติบนหน้าเว็บก่อน');
        if (reviewToken !== target.reviewToken) reject(409, 'เอกสารเปลี่ยนหลังจากที่ตรวจ กรุณาดูรายละเอียดล่าสุดและขอคำยืนยันใหม่');
        if (!target.amount || twoDecimals(netPayment) !== target.amount) reject(409, 'ยอดที่ยืนยันไม่ตรงกับยอดในเอกสาร');
        const common = {
          rootDir,
          approvedBy: `${actorLabel(actor)} (ผ่าน AI/MCP)`,
          audit: {
            via: 'mcp',
            actorUserId: actor.userId,
            reviewToken
          }
        };
        const result = kind === 'expense_request' ? await logic.approveExpenseRequest({
          ...common,
          requestNo: no
        }) : kind === 'substitute_receipt' ? await logic.approveSubstituteReceipt({
          ...common,
          receiptNo: no
        }) : await logic.approveWorkflowDocument({
          ...common,
          documentKind: kind,
          documentNo: no
        });
        try {
          await persist(kind, no, result);
        } catch (e) {
          // Another instance won. Drop the local copy that was never stored.
          if (e.code === 'DOCUMENT_WRITE_CONFLICT') {
            await get(kind, no);
            reject(409, 'เอกสารเปลี่ยนหลังจากที่ตรวจ กรุณาดูรายละเอียดล่าสุดและขอคำยืนยันใหม่');
          }
          throw e;
        }
        const saved = (await load(kind, no)).payload;
        return {
          ...approvalView({
            ...target,
            payload: saved,
            status: saved.status
          }),
          alreadyApproved: false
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
        templateSnapshot: batch.templateSnapshot,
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
      const data = {
        ...payloadForStep(context, step),
        transactionNo: batch.transactionNo,
        workflowTemplateId: batch.templateSnapshot.templateId,
        workflowStepId: step.stepId,
        ownerUserId: actor.userId,
        idempotencyKey: `line:${batch.id}:${step.stepId}`
      };
      // A director reimbursement pays the requester. Preserve the merchant separately.
      if (step.documentKind === 'payment_voucher' && batch.templateSnapshot.templateId === 'director_expense_transfer') {
        if (!data.requesterName?.trim()) throw new Error('ระบุผู้เบิกก่อนสร้างใบสำคัญจ่าย');
        data.expenseVendorName = context.payee.name;
        data.payeeName = data.requesterName;
        data.vendorId = '';
        data.vendorSnapshot = {name:data.requesterName};
      }
      delete data.evidenceFiles;
      await validateStock(data.lines || data.expenseLines || []);
      const uploads = [];
      for (const id of batch.evidenceIds) {
        const item = await intakeStore.getForUser(id, batch.lineUserId);
        const f = await intakeStore.readOriginal(item);
        uploads.push({
          evidenceKey: step.documentKind === 'substitute_receipt' ? 'otherEvidence' : 'receipt',
          originalName: f.fileName,
          type: f.contentType,
          buffer: f.bytes
        });
      }
      const common = {
        rootDir,
        payload: data,
        uploads,
        vendorResolver,
        companySettingsResolver,
        numberAllocator: async () => n
      };
      let result;
      if (step.documentKind === 'expense_request') result = await logic.saveExpenseDraft(common);else if (step.documentKind === 'substitute_receipt') result = await logic.saveSubstituteReceiptDraft(common);else result = await logic.saveWorkflowDocument({
        ...common,
        payload: buildWorkflowDocumentPayload({
          ...data,
          documentNo: no,
          sequence: n.sequence,
          status: 'draft',
          company: await companySettingsResolver()
        })
      });
      await persist(step.documentKind, no, result);
      return {
        ...result,
        documentNo: no
      };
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
        await run('submit', ACTIONS.DOCUMENT_SUBMIT, () => kind === 'expense_request' ? logic.saveExpenseSubmission({
          rootDir,
          payload: {
            requestNo: no
          }
        }) : kind === 'substitute_receipt' ? logic.saveSubstituteReceiptSubmission({
          rootDir,
          payload: {
            receiptNo: no
          },
          createStockMovements: false
        }) : logic.submitWorkflowDocument({
          rootDir,
          documentKind: kind,
          documentNo: no,
          submittedBy: who
        }));
        status = record.status;
      }
      if (['submitted', 'pending_approval'].includes(status)) {
        await run('approve', ACTIONS.DOCUMENT_APPROVE, () => kind === 'expense_request' ? logic.approveExpenseRequest({
          rootDir,
          requestNo: no,
          approvedBy: who
        }) : kind === 'substitute_receipt' ? logic.approveSubstituteReceipt({
          rootDir,
          receiptNo: no,
          approvedBy: who
        }) : logic.approveWorkflowDocument({
          rootDir,
          documentKind: kind,
          documentNo: no,
          approvedBy: who
        }));
        status = record.status;
      }
      if (kind === 'substitute_receipt' && step.receiptType === 'stock_purchase' && status === 'approved') {
        await run('receive', ACTIONS.STOCK_RECEIVE, () => logic.receiveSubstituteReceiptStock({
          rootDir,
          receiptNo: no,
          receivedDate: batch.confirmedContext.invoice.receivedDate,
          receivedBy: who,
          inventoryCloudRepository
        }));
        status = record.status;
      }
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
        completedBy: who
      }));
    },
    async refresh({
      batch
    }) {
      await logic.refreshWorkflowTransaction({
        rootDir,
        transactionNo: batch.transactionNo,
        regeneratePacket: false
      });
      await persistTransaction(batch.transactionNo);
    }
  };
}
module.exports = {
  createLineWorkflowNativeServices
};
