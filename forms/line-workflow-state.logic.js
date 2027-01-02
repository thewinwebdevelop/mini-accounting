"use strict";

const {
  randomUUID
} = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const expenseSets = require('./expense-set.logic.js');
const fail = (statusCode, message) => {
  throw Object.assign(new Error(message), {
    statusCode,
    code: 'LINE_WORKFLOW_STATE_ERROR'
  });
};
// The file the invoice data belongs to: a tax invoice, else a receipt. Files without
// a category (LINE, web import) are sent invoice first. Empty when none can be one.
function defaultPrimary({ evidenceIds, evidenceTypes = {} }) {
  const first = type => evidenceIds.find(id => evidenceTypes[id] === type);
  return first('fullTaxInvoice') || first('receipt') || first(undefined) || '';
}
// The default follows the files until someone chooses, or the data is confirmed.
function primaryAfter(b, next) {
  const current = b.primaryEvidenceId || '';
  // Batches from before the choice was recorded: neither default means it was chosen.
  const chosen = b.primaryChosen ?? ![b.evidenceIds[0] || '', defaultPrimary(b)].includes(current);
  return chosen || b.confirmedRevision !== undefined ? current : defaultPrimary(next);
}
// Puts files on workflow steps and returns the changed fields. A file is known by
// its content, so sending it again replaces its category and steps. Steps in
// lockedStepIds already have a document: what is on them stays, nothing is added.
function placeEvidence(b, { files, lockedStepIds = [], maxFiles }) {
  if (!['needs_review', 'ready', 'manual'].includes(b.state)) fail(409, 'รายการนี้เพิ่มไฟล์ไม่ได้ในสถานะปัจจุบัน');
  const all = b.templateSnapshot.documentSteps.map(s => s.stepId);
  const evidenceIds = [...b.evidenceIds];
  const evidenceHashes = [...b.evidenceHashes || []];
  const evidenceTypes = { ...b.evidenceTypes };
  const evidenceSteps = { ...b.evidenceSteps };
  const evidenceNames = { ...b.evidenceNames };
  for (const f of files) {
    const at = evidenceHashes.indexOf(f.hash);
    const id = at < 0 ? f.evidenceId : evidenceIds[at];
    const locked = at < 0 ? [] : (evidenceSteps[id] || all).filter(s => lockedStepIds.includes(s));
    const refused = f.stepIds.filter(s => lockedStepIds.includes(s) && !locked.includes(s)).map(s => all.indexOf(s) + 1);
    if (refused.length) fail(409, `ขั้น ${refused.join(', ')} มีเอกสารแล้ว เพิ่มไฟล์ผ่านคำสั่งนี้ไม่ได้ ให้แก้หลักฐานของเอกสารนั้นบนหน้าเว็บ`);
    if (locked.length && f.evidenceType !== (evidenceTypes[id] || 'receipt')) fail(409, 'ไฟล์นี้อยู่ในเอกสารที่สร้างแล้ว เปลี่ยนประเภทหลักฐานไม่ได้');
    if (at < 0) {
      if (evidenceIds.length >= maxFiles) fail(400, 'เกินจำนวนไฟล์ที่รับได้');
      evidenceIds.push(id);
      evidenceHashes.push(f.hash);
      evidenceNames[id] = f.name;
    }
    evidenceTypes[id] = f.evidenceType;
    evidenceSteps[id] = all.filter(s => locked.includes(s) || f.stepIds.includes(s));
  }
  if (expenseSets.isSet(b)) return { evidenceIds, evidenceHashes, evidenceTypes, evidenceSteps, evidenceNames };
  return { evidenceIds, evidenceHashes, evidenceTypes, evidenceSteps, primaryEvidenceId: primaryAfter(b, { evidenceIds, evidenceTypes }) };
}
const key = s => JSON.stringify([s.channelId, s.conversationId, s.lineUserId]);
function transition(state, method, a) {
  state.batches ||= {};
  state.events ||= {};
  state.jobs ||= {};
  state.operations ||= {};
  const get = id => state.batches[id] || fail(404, 'ไม่พบรายการ');
  const owned = (id, actor) => {
    const b = get(id);
    if (b.source === 'assistant' ? !actor?.userId || b.ownerUserId !== actor.userId : !actor?.lineUserId || b.lineUserId !== actor.lineUserId || b.ownerUserId && b.ownerUserId !== actor.userId) fail(403, 'ไม่มีสิทธิ์เข้าถึงรายการ');
    return b;
  };
  const update = (b, p) => Object.assign(b, p, {
    revision: b.revision + 1
  });
  const editableSet = (id, actor) => {
    const b = owned(id, actor);
    if (!expenseSets.isSet(b)) fail(409, 'รายการนี้ไม่ใช่ชุดหลายบิล');
    if (!['ready', 'manual'].includes(b.state)) fail(409, 'ชุดนี้แก้บิลไม่ได้ในสถานะปัจจุบัน');
    return b;
  };
  const queueNotice = b => {
    if (b.source === 'assistant') return;
    const id = b.id + ':notice:' + b.state;
    if (!state.jobs[id]) state.jobs[id] = {
      id,
      batchId: b.id,
      status: 'queued',
      kind: 'notice',
      batchState: b.state,
      retryKey: randomUUID(),
      leaseUntil: 0,
      retryAt: 0
    };
  };
  const lease = () => {
    const j = state.jobs[a.jobId];
    if (!j || j.status !== 'running' || j.leaseToken !== a.leaseToken || j.leaseUntil <= (a.now ?? Date.now())) fail(409, 'Worker lease expired');
    return j;
  };
  switch (method) {
    case 'getForActor':
      return owned(a.id, a.actor);
    case 'get':
      return get(a.id);
    case 'findActive':
      return Object.values(state.batches).find(b => key(b) === key(a.scope) && !['cancelled', 'completed', 'manual'].includes(b.state)) || null;
    case 'findSetByRef':
      {
        const b = Object.values(state.batches).find(b => b.refId === a.refId);
        return b ? owned(b.id, a.actor) : fail(404, `ไม่พบชุด ${a.refId}`);
      }
    case 'findByTransaction':
      return Object.values(state.batches).find(b => b.transactionNo === a.transactionNo) || null;
    case 'findExpenseInvoices':
      return Object.values(state.batches).filter(b => b.source === 'assistant' &&
        b.ownerUserId === a.actor.userId && b.state !== 'cancelled' &&
        String(b.reviewedContext?.documentNo || b.extractedContext?.fields?.documentNo || '').trim().normalize().toUpperCase() === a.documentNo);
    case 'findAssistantImport':
      return Object.values(state.batches).find(b => b.source === 'assistant' && b.ownerUserId === a.actor.userId && b.importRequestId === a.requestId) || null;
    case 'stockByRef': {
      const b=Object.values(state.batches).find(x=>x.stock && x.stock.refId===a.refId && x.ownerUserId===a.actor.userId);
      if(!b) fail(404,'ไม่พบ Ref ID ซื้อสต๊อก');
      return b;
    }
    case 'stockPatch': {
      const b=owned(a.id,a.actor);
      if(!b.stockPlan||b.revision!==a.revision) fail(409,'ข้อมูลเปลี่ยน ตรวจสถานะล่าสุด');
      if(a.keys?.length){
        transition(state,'assertSlipFree',a);
        for(const k of a.keys) (state.slips||={})[k]={setId:b.id,refId:b.stock?.refId||a.patch.stock.refId,transactionNo:b.transactionNo};
      }
      return update(b,a.patch);
    }
    case 'beginAssistantImport':
      {
        const old = transition(state, 'findAssistantImport', a);
        if (old) {
          if (old.importDigest !== a.digest) fail(409, 'รหัสนำเข้านี้ใช้กับข้อมูลอื่นแล้ว กรุณาเริ่มรายการใหม่');
          return old;
        }
        const b = {
          id: randomUUID(),
          source: 'assistant',
          channelId: 'assistant',
          conversationId: a.requestId,
          lineUserId: 'assistant:' + a.actor.userId,
          ownerUserId: a.actor.userId,
          importRequestId: a.requestId,
          importDigest: a.digest,
          ...(a.stockPlan && {stockPlan:a.stockPlan}),
          ...(a.duplicateDecision && { duplicateDecision: a.duplicateDecision }),
          templateSnapshot: a.template,
          state: 'collecting',
          revision: 1,
          evidenceIds: [],
          steps: [],
          createdAt: new Date().toISOString()
        };
        state.batches[b.id] = b;
        return b;
      }
    case 'begin':
      {
        if (!a.scope?.channelId || !a.scope.lineUserId || !a.scope.conversationId) fail(400, 'Missing scope');
        const old = transition(state, 'findActive', a);
        if (old) return old;
        const b = {
          id: randomUUID(),
          ...a.scope,
          state: 'selecting',
          revision: 1,
          ownerUserId: '',
          evidenceIds: [],
          steps: [],
          createdAt: new Date().toISOString()
        };
        state.batches[b.id] = b;
        return b;
      }
    case 'update':
      {
        const b = get(a.id);
        if (b.revision !== a.expectedRevision) fail(409, 'ข้อมูลเปลี่ยนแล้ว กรุณาโหลดใหม่');
        if (b.confirmedRevision !== undefined) fail(409, 'ยืนยันรายการแล้ว');
        const allowed = ['state', 'templateChoices', 'templateSnapshot', 'evidenceIds', 'primaryEvidenceId', 'primaryChosen', 'extractedContext', 'reviewedContext', 'error'];
        if (expenseSets.isSet(b)) fail(409, 'ชุดหลายบิลแก้ผ่านคำสั่งจัดการบิลเท่านั้น');
        if (Object.keys(a.patch).some(k => !allowed.includes(k))) fail(400, 'Invalid field');
        return update(b, a.patch);
      }
    case 'appendEvidence':
      {
        const b = get(a.id);
        if (b.state !== 'collecting') fail(409, 'ส่งไฟล์ครบแล้ว กรุณาเริ่มรายการใหม่');
        b.evidenceHashes ||= [];
        if (b.evidenceHashes.includes(a.hash)) return b;
        if (b.evidenceIds.length >= a.maxFiles) fail(400, 'เกินจำนวนไฟล์ที่รับได้');
        const evidenceIds = [...b.evidenceIds, a.evidenceId];
        const evidenceTypes = a.evidenceType ? { ...b.evidenceTypes, [a.evidenceId]: a.evidenceType } : b.evidenceTypes;
        return update(b, {
          evidenceIds,
          evidenceHashes: [...b.evidenceHashes, a.hash],
          ...(evidenceTypes ? { evidenceTypes } : {}),
          ...(a.stepIds ? { evidenceSteps: { ...b.evidenceSteps, [a.evidenceId]: a.stepIds } } : {}),
          primaryEvidenceId: primaryAfter(b, { evidenceIds, evidenceTypes })
        });
      }
    case 'placeEvidence':
      {
        const b = owned(a.id, a.actor);
        const patch = placeEvidence(b, a);
        // Repeating the same call keeps the revision the caller already has.
        return isDeepStrictEqual({ ...b, ...patch }, b) ? b : update(b, patch);
      }
    case 'beginSet':
      {
        const old = transition(state, 'findAssistantImport', a);
        if (old) return old;
        const b = {
          id: randomUUID(), source: 'assistant', channelId: 'assistant', conversationId: a.requestId,
          lineUserId: 'assistant:' + a.actor.userId, ownerUserId: a.actor.userId, importRequestId: a.requestId,
          templateSnapshot: a.template, state: 'ready', revision: 1,
          refId: expenseSets.nextRefId(state.setNumbers ||= {}, a.set.accountingMonth),
          set: a.set, bills: [], evidenceIds: [], evidenceHashes: [], evidenceTypes: {}, evidenceSteps: {}, evidenceNames: {},
          primaryEvidenceId: '', primaryChosen: true, steps: [], createdAt: new Date().toISOString()
        };
        state.batches[b.id] = b;
        return b;
      }
    case 'changeSet':
      {
        const b = editableSet(a.id, a.actor);
        const patch = expenseSets.changeSet(b, a.change);
        // Repeating the same change keeps the revision the caller already has.
        return patch ? update(b, patch) : b;
      }
    case 'moveSetBills':
      {
        const from = editableSet(a.id, a.actor);
        const to = editableSet(a.toId, a.actor);
        const moved = expenseSets.moveBills(from, to, a.billIds);
        return { from: update(from, moved.from), to: update(to, moved.to) };
      }
    // One transfer slip closes one set. A slip is known by its file and by the bank's own
    // reference, and stays with the set that recorded it first.
    case 'assertSlipFree':
      {
        owned(a.id, a.actor);
        const used = a.keys.map(k => state.slips?.[k]).find(s => s && s.setId !== a.id);
        if (used) fail(409, `สลิปนี้ใช้กับชุด ${used.refId}${used.transactionNo ? ` (${used.transactionNo})` : ''} ไปแล้ว หนึ่งสลิปใช้ปิดได้ชุดเดียว`);
        return true;
      }
    case 'findSlip':
      return a.keys.map(k => state.slips?.[k]).find(Boolean) || null;
    case 'recordSlip':
      {
        const b = owned(a.id, a.actor);
        transition(state, 'assertSlipFree', { ...a, keys: a.slip.keys });
        for (const k of a.slip.keys) (state.slips ||= {})[k] = { setId: b.id, refId: b.refId, transactionNo: b.transactionNo };
        return update(b, { slip: a.slip });
      }
    case 'settleSlip':
      {
        const b = owned(a.id, a.actor);
        for (const [k, s] of Object.entries(state.slips || {})) if (s.setId === b.id && !a.keys.includes(k)) delete state.slips[k];
        return b.slip && b.slip.status !== 'closed' ? update(b, { slip: { ...b.slip, status: 'closed' } }) : b;
      }
    case 'discardSlip':
      {
        const b = owned(a.id, a.actor);
        const slip = b.slip || a.cancelled && !b.slipReleased && a.slip;
        if (!slip || slip.status === 'closed' && !a.cancelled) fail(409, 'ชุดนี้ไม่มีสลิปที่รอเจ้าของตัดสิน');
        for (const [k, s] of Object.entries(state.slips || {})) if (s.setId === b.id) delete state.slips[k];
        return update(b, { slip: null, ...(a.cancelled && { slipReleased: true }), slipHistory: [...(b.slipHistory || []), { ...slip, status: 'discarded', ...(a.cancelled && { afterCancellation: true }), reason: a.reason, decidedAt: a.at, decidedBy: a.by }] });
      }
    case 'listExpenseBatches':
      // Everyone's, as the same bill may have been claimed by someone else.
      return Object.values(state.batches).filter(b => b.state !== 'cancelled' && (b.bills || b.reviewedContext || b.extractedContext))
        .map(({ id, bills, set, reviewedContext, extractedContext, transactionNo, createdAt, source, ownerUserId, refId, slipReleased }) => ({ id, bills, set, reviewedContext, extractedContext, transactionNo, createdAt, source, ownerUserId, refId, slipReleased }));
    case 'listSetsThrough':
      {
        // This user's monthly sets up to a month. Every Ref ID was counted when it was given
        // out, so one that is not among them is named instead of being left out in silence.
        const sets = Object.values(state.batches).filter(b => b.bills && b.refId);
        const found = new Map(sets.map(b => [b.refId, b]));
        const missing = [];
        for (const [month, count] of Object.entries(state.setNumbers || {})) {
          const accountingMonth = `${month.slice(0, 4)}-${month.slice(4)}`;
          if (accountingMonth > a.accountingMonth) continue;
          for (let n = 1; n <= count; n++) {
            const refId = `EXP${month}${String(n).padStart(2, '0')}`;
            const b = found.get(refId);
            if (b?.source === 'assistant' && b.ownerUserId === a.actor.userId) continue;
            missing.push({ refId, accountingMonth, reason: b ? 'เป็นชุดของผู้ใช้อื่น บัญชีนี้ไม่มีสิทธิ์อ่าน' : 'ไม่พบข้อมูลของชุดนี้ในระบบ' });
          }
        }
        return { missing, sets: sets.filter(b => b.source === 'assistant' && b.ownerUserId === a.actor.userId && b.set.accountingMonth <= a.accountingMonth)
          .sort((x, y) => x.set.accountingMonth.localeCompare(y.set.accountingMonth) || x.refId.length - y.refId.length || x.refId.localeCompare(y.refId)) };
      }
    case 'queueScan':
      {
        const b = get(a.id);
        if (b.state !== 'collecting' || !b.evidenceIds.length) fail(409, 'ไม่มีไฟล์รออ่าน');
        const id = randomUUID();
        state.jobs[id] = {
          id,
          batchId: b.id,
          status: 'queued',
          kind: 'scan',
          primaryEvidenceId: b.primaryEvidenceId,
          leaseUntil: 0,
          retryAt: 0
        };
        return update(b, {
          state: 'scanning',
          jobId: id
        });
      }
    case 'nextJob':
      return Object.values(state.jobs).find(j => j.status === 'queued' && j.retryAt <= Date.now() || j.status === 'running' && j.leaseUntil <= Date.now()) || null;
    case 'confirm':
      {
        const b = owned(a.id, a.actor);
        if (!['manual', 'automatic'].includes(a.mode)) fail(400, 'Invalid mode');
        if (b.confirmedRevision !== undefined) {
          if (b.confirmedRevision !== a.expectedRevision || b.mode !== a.mode) fail(409, 'รายการนี้ถูกยืนยันแล้ว');
          return {
            batch: b,
            jobId: b.jobId,
            idempotent: true
          };
        }
        if (b.state !== 'ready' || b.revision !== a.expectedRevision) fail(409, 'กรุณาตรวจสอบข้อมูลล่าสุด');
        const id = randomUUID();
        update(b, {
          confirmedRevision: a.expectedRevision,
          confirmedContext: a.context,
          mode: a.mode,
          ownerUserId: a.actor.userId,
          state: 'running',
          jobId: id
        });
        state.jobs[id] = {
          id,
          batchId: b.id,
          status: 'queued',
          leaseUntil: 0,
          retryAt: 0
        };
        return {
          batch: b,
          jobId: id,
          idempotent: false
        };
      }
    case 'reviseContext':
      {
        // A step edited after confirmation: later steps are filled from the new
        // values. Merged here so concurrent writers cannot drop each other's.
        const b = owned(a.id, a.actor);
        if (b.mode !== 'manual' || !b.confirmedContext) fail(409, 'รายการนี้ไม่ได้ใช้โหมดดำเนินการเอง');
        const confirmedContext = { ...b.confirmedContext };
        for (const k of ['invoice', 'payee', 'purpose', 'parties']) if (a.changes[k]) confirmedContext[k] = { ...confirmedContext[k], ...a.changes[k] };
        if (a.changes.lines) confirmedContext.lines = a.changes.lines;
        // A set builds its request from these, so a corrected heading must not come back.
        const set = a.request && b.set && { ...b.set, ...Object.fromEntries(Object.entries({ ...a.changes.purpose, ...a.changes.parties, ...a.changes.invoice })
          .filter(([k]) => expenseSets.INFO_FIELDS.includes(k))) };
        return update(b, { confirmedContext, ...(set && { set }) });
      }
    case 'acceptEvent':
      {
        const k = key(a.scope) + ':' + a.eventId;
        const old = state.events[k] || Object.values(state.events).find(e => e.scope === key(a.scope) && a.messageId && e.messageId === a.messageId);
        if (old && old.status !== 'retryable' && !(old.status === 'pending' && old.at + 60000 < Date.now())) return {
          accepted: false
        };
        state.events[k] = {
          scope: key(a.scope),
          messageId: a.messageId,
          status: 'pending',
          at: Date.now()
        };
        return {
          accepted: true
        };
      }
    case 'finishEvent':
      {
        const e = state.events[key(a.scope) + ':' + a.eventId];
        if (e) e.status = a.status;
        return true;
      }
    case 'claimJob':
      {
        const now = a.now ?? Date.now();
        const j = Object.values(state.jobs).find(j => (!a.batchId || j.batchId === a.batchId) && (!a.kind || (j.kind || 'execute') === a.kind) && (j.status === 'queued' && j.retryAt <= now || j.status === 'running' && j.leaseUntil <= now));
        if (!j) return null;
        Object.assign(j, {
          status: 'running',
          leaseToken: randomUUID(),
          leaseUntil: now + (a.leaseMs || 120000)
        });
        return {
          ...j,
          batch: get(j.batchId)
        };
      }
    case 'renew':
      {
        const j = lease();
        j.leaseUntil = (a.now ?? Date.now()) + (a.leaseMs || 120000);
        return true;
      }
    case 'checkpoint':
      {
        lease();
        const k = a.jobId + ':' + a.operationKey;
        const old = state.operations[k];
        if (old && JSON.stringify(old) !== JSON.stringify(a.result)) fail(409, 'Operation already reserved');
        return state.operations[k] = a.result;
      }
    case 'getCheckpoint':
      return state.operations[a.jobId + ':' + a.operationKey] || null;
    case 'progress':
      {
        const j = lease();
        return update(get(j.batchId), a.patch);
      }
    case 'finishJob':
      {
        const j = lease();
        j.status = 'completed';
        const b = get(j.batchId);
        if (j.kind === 'scan' && (b.state !== 'scanning' || b.jobId !== j.id || b.state === 'cancelled' || b.confirmedRevision !== undefined || b.extractedContext || j.primaryEvidenceId !== b.primaryEvidenceId)) return b;
        const result = update(b, a.result);
        if ((j.kind || 'execute') === 'execute') queueNotice(result);
        return result;
      }
    case 'failJob':
      {
        const j = lease();
        const b = get(j.batchId);
        if (j.kind === 'notice') {
          Object.assign(j, {
            status: 'queued',
            retryAt: a.retryAt || Date.now() + 60000
          });
          return b;
        }
        if (j.kind === 'scan' && (b.state !== 'scanning' || b.jobId !== j.id || b.state === 'cancelled' || b.confirmedRevision !== undefined || b.extractedContext || j.primaryEvidenceId !== b.primaryEvidenceId)) {
          j.status = 'completed';
          return b;
        }
        Object.assign(j, {
          status: a.retryAt ? 'queued' : 'paused',
          retryAt: a.retryAt || 0
        });
        const result = update(get(j.batchId), {
          state: 'paused',
          error: String(a.error)
        });
        if ((j.kind || 'execute') === 'execute') queueNotice(result);
        return result;
      }
    case 'resume':
      {
        const b = owned(a.id, a.actor);
        if (b.state !== 'paused') fail(409, 'รายการไม่อยู่ในสถานะทำต่อ');
        state.jobs[b.jobId].status = 'queued';
        return update(b, {
          state: state.jobs[b.jobId].kind === 'scan' ? 'scanning' : 'running',
          error: ''
        });
      }
    default:
      fail(400, 'Invalid operation');
  }
}
function bindStore(invoke) {
  const store = {};
  for (const method of ['stockPatch','stockByRef','get', 'queueScan', 'nextJob', 'appendEvidence', 'findActive', 'findByTransaction', 'findExpenseInvoices', 'findAssistantImport', 'beginAssistantImport', 'begin', 'update', 'confirm', 'reviseContext', 'placeEvidence', 'beginSet', 'findSetByRef', 'changeSet', 'moveSetBills', 'assertSlipFree', 'findSlip', 'recordSlip', 'settleSlip', 'discardSlip', 'listExpenseBatches', 'listSetsThrough', 'acceptEvent', 'finishEvent', 'claimJob', 'checkpoint', 'renew', 'progress', 'finishJob', 'failJob', 'resume']) store[method] = a => invoke(method, a);
  store.get = id => invoke('get', typeof id === 'string' ? {
    id
  } : id);
  store.getForActor = (id, actor) => invoke('getForActor', {
    id,
    actor
  });
  store.getCheckpoint = (jobId, operationKey) => invoke('getCheckpoint', {
    jobId,
    operationKey
  });
  return store;
}
module.exports = {
  transition,
  placeEvidence,
  bindStore
};
