"use strict";

const { isDeepStrictEqual } = require("node:util");

const {
  createLineWorkflowStore
} = require('./line-workflow-store.logic.js');
const {
  reduceLineWorkflowEvent,
  buildWorkflowChoices
} = require('./line-workflow-chat.logic.js');
const {
  normalizeInvoiceExtraction,
  buildReviewedWorkflowContext,
  validateReviewedWorkflowContext,
  assertStepEvidence
} = require('./line-workflow-review.logic.js');
const { placeEvidence } = require('./line-workflow-state.logic.js');
const { EVIDENCE_LABELS } = require('./expense-request.logic.js');
const expenseSets = require('./expense-set.logic.js');
const { billRecord, expenseRecords, findDuplicates, describe } = require('./expense-duplicates.logic.js');
const {
  executeLineWorkflowBatch
} = require('./line-workflow-execution.logic.js');
const {
  ACTIONS,
  assertPermission
} = require('./authorization.logic.js');
const {
  spawn
} = require('node:child_process');
const {
  homedir
} = require('node:os');
const path = require('node:path');
const { plannedStockReceivingStep } = require('./workflow.logic.js');
const {
  createHash
} = require('node:crypto');
const fail = (statusCode, message) => {
  throw Object.assign(new Error(message), {
    statusCode
  });
};
async function inspectMedia(bytes, contentType, maxPages) {
  const pdf = bytes.subarray(0, 5).toString() === '%PDF-';
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!pdf && !png && !jpeg) fail(400, 'รองรับไฟล์ PDF, PNG และ JPEG ที่อ่านได้เท่านั้น');
  const python = process.env.SWEET_HOUSE_PYTHON_BIN || process.env.SWEET_HOUSE_PYTHON || path.join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/python/bin/python3');
  const code = pdf ? 'import sys,io\nfrom pypdf import PdfReader\nr=PdfReader(io.BytesIO(sys.stdin.buffer.read()))\nassert not r.is_encrypted,"Encrypted PDF"\nprint(len(r.pages))' : 'import sys,io\nfrom PIL import Image\nImage.MAX_IMAGE_PIXELS=40000000\ni=Image.open(io.BytesIO(sys.stdin.buffer.read()))\ni.verify()\nprint(1)';
  try {
    const count = await new Promise((resolve, reject) => {
      const child = spawn(python, ['-c', code], {
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let out = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('Inspection timed out'));
      }, 15000);
      child.stdout.on('data', x => {
        out += x;
      });
      child.stderr.resume();
      child.on('error', e => {
        clearTimeout(timer);
        reject(e);
      });
      child.stdin.on('error', () => {});
      child.on('close', exit => {
        clearTimeout(timer);
        exit === 0 ? resolve(Number(out.trim())) : reject(new Error('Invalid media'));
      });
      child.stdin.end(bytes);
    });
    if (!count || count > maxPages) fail(400, 'PDF เกินจำนวนหน้าที่รับได้');
  } catch (e) {
    fail(400, e.statusCode ? e.message : 'ไฟล์เสียหาย มีรหัสผ่าน หรืออ่านไม่ได้');
  }
  return pdf ? 'application/pdf' : png ? 'image/png' : 'image/jpeg';
}
function createLineWorkflowController(o) {
  const {
    rootDir,
    env,
    intakeStore,
    templates,
    scan,
    download,
    reply,
    mediaEvent,
    nativeFactory
  } = o;
  const store = createLineWorkflowStore({
    rootDir,
    env
  });
  const enabled = env.LINE_WORKFLOW_ENABLED === '1';
  let mediaGate = Promise.resolve();
  const maxFiles = Number(env.LINE_WORKFLOW_MAX_FILES || 20),
    maxPages = Number(env.LINE_WORKFLOW_MAX_PDF_PAGES || 100);
  const scopeOf = e => ({
    channelId: String(env.LINE_CHANNEL_ID || 'oa'),
    conversationId: e.source.userId,
    lineUserId: e.source.userId
  });
  const reviewUrl = id => {
    const url = new URL('/line-workflow-review', env.APP_PUBLIC_ORIGIN || env.LINE_INTAKE_MINI_APP_URL || 'https://localhost');
    url.searchParams.set('batchId', id);
    return url.toString();
  };
  const collect = b => ({
    type: 'text',
    text: `${b.templateSnapshot?.name || ''}\nรับแล้ว ${b.evidenceIds.length} ไฟล์ (สูงสุด ${maxFiles} ไฟล์, 20 MiB/ไฟล์, PDF ${maxPages} หน้า)\nส่งใบกำกับภาษีและหลักฐาน แล้วกดส่งครบแล้ว`,
    quickReply: {
      items: [{
        type: 'action',
        action: {
          type: 'camera',
          label: 'ถ่ายรูป'
        }
      }, {
        type: 'action',
        action: {
          type: 'cameraRoll',
          label: 'เลือกรูป'
        }
      }, ...['ส่งครบแล้ว', 'ยกเลิก'].map(text => ({
        type: 'action',
        action: {
          type: 'message',
          label: text,
          text
        }
      }))]
    }
  });
  const reviewReply = b => ({
    type: 'text',
    text: 'รับไฟล์ครบแล้ว เปิดฟอร์มเพื่อตรวจและแก้ไขข้อมูลก่อนสร้างเอกสาร',
    quickReply: {
      items: [{
        type: 'action',
        action: {
          type: 'uri',
          label: 'ตรวจสอบข้อมูล',
          uri: reviewUrl(b.id)
        }
      }]
    }
  });
  async function chat(event) {
    if (!enabled || event.source?.type === 'group' || event.source?.type === 'room' || !event.source?.userId) return null;
    const scope = scopeOf(event);
    let b = await store.findActive({
      scope
    });
    const list = await templates();
    let action = reduceLineWorkflowEvent({
      event,
      batch: b,
      templates: list
    });
    if (['ignore', 'legacy'].includes(action.command)) return null;
    const eventId = event.webhookEventId || event.message?.id;
    if (!eventId) fail(400, 'Missing event identity');
    const claim = await store.acceptEvent({
      scope,
      eventId,
      messageId: event.message?.id
    });
    if (!claim.accepted) return {
      duplicate: true,
      batchId: b?.id
    };
    try {
      let message;
      if (action.command === 'start') {
        if (b && b.confirmedRevision !== undefined) message = reviewReply(b);else {
          b = b || (await store.begin({
            scope,
            eventId
          }));
          b = await store.update({
            id: b.id,
            expectedRevision: b.revision,
            patch: action.patch
          });
          message = buildWorkflowChoices({
            batch: b
          });
        }
      } else if (action.command === 'select') {
        b = await store.update({
          id: b.id,
          expectedRevision: b.revision,
          patch: action.patch
        });
        message = collect(b);
      } else if (action.command === 'attach') {
        if (b.evidenceIds.length >= maxFiles) fail(400, 'เกินจำนวนไฟล์ที่รับได้');
        const media = mediaEvent(event);
        if (!media) fail(400, 'รองรับรูปหรือ PDF เท่านั้น');
        const content = await download(media.messageId);
        const contentType = await inspectMedia(content.bytes, content.contentType, maxPages);
        const previous = mediaGate;
        let release;
        mediaGate = new Promise(resolve => {
          release = resolve;
        });
        await previous;
        try {
          const stored = await intakeStore.create({
            ...media,
            contentType,
            bytes: content.bytes
          });
          b = await store.appendEvidence({
            id: b.id,
            evidenceId: stored.item.id,
            hash: stored.item.sha256,
            maxFiles
          });
        } finally {
          release();
        }
        message = collect(b);
      } else if (action.command === 'finish') {
        b = await store.queueScan({
          id: b.id
        });
        message = reviewReply(b);
      } else if (action.command === 'cancel') {
        b = await store.update({
          id: b.id,
          expectedRevision: b.revision,
          patch: action.patch
        });
        message = {
          type: 'text',
          text: 'ยกเลิกรายการแล้ว'
        };
      } else if (action.command === 'page') message = action.reply;else if (action.command === 'resume') message = b.state === 'selecting' ? buildWorkflowChoices({
        batch: b
      }) : b.state === 'collecting' ? collect(b) : reviewReply(b);else message = {
        type: 'text',
        text: action.command === 'empty' ? 'กรุณาส่งใบกำกับภาษีก่อน' : 'ตัวเลือกหมดอายุ กรุณาเริ่มเลือก workflow ใหม่'
      };
      await store.finishEvent({
        scope,
        eventId,
        status: 'completed'
      });
      if (event.replyToken) try {
        await reply(event.replyToken, [message]);
      } catch (e) {
        console.warn('[line-workflow] reply failed', e.code || 'LINE_REPLY_FAILED');
      }
      return {
        batchId: b?.id,
        command: action.command
      };
    } catch (e) {
      await store.finishEvent({
        scope,
        eventId,
        status: 'retryable'
      });
      if (event.replyToken) try {
        await reply(event.replyToken, [{
          type: 'text',
          text: e.message
        }]);
      } catch {}
      throw e;
    }
  }
  const validSteps = steps => Array.isArray(steps) && steps.length > 0 && new Set(steps).size === steps.length && steps.every(n => Number.isInteger(n) && n > 0);
  async function readFiles(sent) {
    if (!Array.isArray(sent) || !sent.length || sent.length > maxFiles) fail(400, 'กรุณาแนบไฟล์ต้นฉบับตามจำนวนที่ระบบรองรับ');
    const files = [];
    let total = 0;
    for (const file of sent) {
      if (typeof file.dataBase64 !== 'string') fail(400, 'ข้อมูลไฟล์ไม่ถูกต้อง');
      if (file.dataBase64.length > Math.ceil(20 * 1024 * 1024 / 3) * 4) fail(400, 'ไฟล์เกินขนาดที่รองรับ (รวมไม่เกิน 20 MiB)');
      if (file.dataBase64.length % 4 || /[^A-Za-z0-9+/=]/.test(file.dataBase64)) fail(400, 'ข้อมูลไฟล์ไม่ถูกต้อง');
      const bytes = Buffer.from(file.dataBase64, 'base64');
      if (bytes.toString('base64') !== file.dataBase64) fail(400, 'ข้อมูลไฟล์ไม่ถูกต้อง');
      total += bytes.length;
      if (!bytes.length || bytes.length > Number(env.LINE_INTAKE_MAX_BYTES || 20 * 1024 * 1024) || total > 20 * 1024 * 1024) fail(400, 'ไฟล์เกินขนาดที่รองรับ (รวมไม่เกิน 20 MiB)');
      if (file.evidenceType !== undefined && !Object.hasOwn(EVIDENCE_LABELS, file.evidenceType)) fail(400, 'ประเภทหลักฐานไม่ถูกต้อง');
      if (file.evidenceSteps !== undefined && !validSteps(file.evidenceSteps)) fail(400, 'ระบุขั้นของไฟล์เป็นเลขขั้นที่ไม่ซ้ำกัน อย่างน้อย 1 ขั้น');
      const contentType = await inspectMedia(bytes, '', maxPages);
      files.push({
        evidenceType: file.evidenceType,
        evidenceSteps: file.evidenceSteps && [...file.evidenceSteps].sort((x, y) => x - y),
        bytes,
        contentType,
        name: path.basename(String(file.name || 'invoice')),
        hash: createHash('sha256').update(bytes).digest('hex')
      });
    }
    // Identical files are stored once, so they cannot carry two categories or two lists of steps.
    const first = f => files.find(x => x.hash === f.hash);
    if (files.some(f => first(f).evidenceType !== f.evidenceType)) fail(400, 'ไฟล์เดียวกันถูกระบุประเภทหลักฐานไม่ตรงกัน');
    if (files.some(f => String(first(f).evidenceSteps) !== String(f.evidenceSteps))) fail(400, 'ไฟล์เดียวกันถูกระบุขั้นไม่ตรงกัน ให้ส่งไฟล์ครั้งเดียวและระบุทุกขั้นที่ใช้');
    return files;
  }
  // Step numbers count from 1, as the template list shows them.
  function stepIdsOf(template, numbers) {
    return numbers.map(n => template.documentSteps[n - 1]?.stepId || fail(400, `Workflow นี้มี ${template.documentSteps.length} ขั้น ไม่มีขั้น ${n}`));
  }
  // The intake index has one writer at a time, shared with LINE, so local metadata writes cannot replace each other.
  async function withIntakeLock(work) {
    const previous = mediaGate;
    let release;
    mediaGate = new Promise(resolve => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }
  const storeOriginal = (b, key, f) => intakeStore.create({
    eventId: key,
    messageId: key,
    lineUserId: b.lineUserId,
    mediaKind: f.contentType === 'application/pdf' ? 'pdf' : 'image',
    originalName: f.name,
    contentType: f.contentType,
    bytes: f.bytes
  });
  // Authenticated imports use app ownership; their synthetic storage scope is never a LINE recipient.
  async function importAssistant({
    stockPlan,
    body,
    actor,
    duplicateDecision
  }) {
    if (!enabled) fail(404, 'Feature disabled');
    assertPermission(actor, ACTIONS.DOCUMENT_CREATE);
    if (!actor?.userId) fail(403, 'กรุณาเข้าสู่ระบบ');
    if (!/^[a-f0-9-]{36}$/i.test(body.requestId || '')) fail(400, 'ต้องระบุ requestId แบบ UUID');
    if (!body.extraction || typeof body.extraction !== 'object' || Array.isArray(body.extraction)) fail(400, 'กรุณาแนบข้อมูลที่ผู้ช่วยอ่านจากใบกำกับภาษี');
    if (Buffer.byteLength(JSON.stringify(body.extraction)) > 2 * 1024 * 1024) fail(400, 'ข้อมูล JSON ต้องไม่เกิน 2 MiB');
    if (body.extraction.lines && (!Array.isArray(body.extraction.lines) || body.extraction.lines.length > 1000)) fail(400, 'รองรับไม่เกิน 1000 รายการ');
    const extracted = normalizeInvoiceExtraction(body.extraction);
    const files = await readFiles(body.files);
    const placed = files.filter(f => f.evidenceSteps).length;
    if (placed && placed !== files.length) fail(400, 'ระบุขั้นให้ครบทุกไฟล์');
    const digest = createHash('sha256').update(JSON.stringify({
      templateId: body.templateId,
      extracted,...(stockPlan && {stockPlan}),
      // Unchanged for files without a category or steps, so earlier imports can still be repeated.
      files: files.map(f => [f.name, f.hash, ...(f.evidenceType ? [f.evidenceType] : []), ...(f.evidenceSteps ? [f.evidenceSteps] : [])])
    })).digest('hex');
    const existing = await store.findAssistantImport({
      actor,
      requestId: body.requestId
    });
    const template = existing?.templateSnapshot || (await templates()).find(t => t.templateId === body.templateId && t.active !== false);
    if (!template) fail(400, 'กรุณาเลือก workflow ที่เปิดใช้งานในระบบ');
    const stepIds = files.map(f => f.evidenceSteps && stepIdsOf(template, f.evidenceSteps));
    let b = await store.beginAssistantImport({
      actor,
      requestId: body.requestId,
      digest,stockPlan,
      template,
      duplicateDecision
    });
    if (b.state !== 'collecting') return view(b.id, actor);
    return withIntakeLock(async () => {
      b = await store.get(b.id);
      if (b.state !== 'collecting') return view(b.id, actor);
      for (const [i, f] of files.entries()) {
        const stored = await storeOriginal(b, `assistant:${b.id}:${i}`, f);
        b = await store.appendEvidence({
          id: b.id,
          evidenceId: stored.item.id,
          hash: f.hash,
          evidenceType: f.evidenceType,
          stepIds: stepIds[i],
          maxFiles
        });
      }
      await store.update({
        id: b.id,
        expectedRevision: b.revision,
        patch: {
          state: 'needs_review',
          extractedContext: extracted
        }
      });
      return view(b.id, actor);
    });
  }
  // Files that arrive after the import, or a corrected category or step of one already sent.
  async function addEvidence({
    id,
    files: sent,
    actor
  }) {
    if (!enabled) fail(404, 'Feature disabled');
    assertPermission(actor, ACTIONS.DOCUMENT_CREATE);
    if ((await store.getForActor(id, actor)).source !== 'assistant') fail(403, 'ไม่มีสิทธิ์เข้าถึงรายการ');
    const files = await readFiles(sent);
    if (files.some(f => !f.evidenceType || !f.evidenceSteps)) fail(400, 'ระบุประเภทหลักฐานและขั้นให้ครบทุกไฟล์');
    const inSet = expenseSets.isSet(await store.get(id));
    if (inSet && files.some(f => f.evidenceSteps.includes(1))) fail(400, 'ไฟล์ของใบเบิกต้องผูกกับบิล ให้ใช้ expense_set_save_bill');
    await nativeFactory({
      actor,
      store
    }).withOpenSteps({
      batch: { id },
      work: ({ batch, lockedStepIds }) => withIntakeLock(async () => {
        // A file is shown once in a set.
        const ofBill = inSet && files.find(f => batch.bills.some(x => x.evidenceIds.includes(batch.evidenceIds[batch.evidenceHashes.indexOf(f.hash)])));
        if (ofBill) fail(409, `ไฟล์ ${ofBill.name} เป็นหลักฐานของบิลในชุดนี้แล้ว ย้ายไปแสดงกับเอกสารใบอื่นด้วย expense_set_arrange`);
        const placed = files.map(({ hash, name, evidenceType, evidenceSteps }) => ({ hash, name, evidenceType, stepIds: stepIdsOf(batch.templateSnapshot, evidenceSteps) }));
        // One later delivery may add another request of photos even if the initial table was full.
        const limit = inSet ? expenseSets.SET_MAX_FILES : batch.stock ? 2*maxFiles : maxFiles;
        // Refuse before anything is stored. The store checks again when it writes.
        placeEvidence(batch, { files: placed, lockedStepIds, maxFiles: limit });
        for (const [i, f] of files.entries()) {
          if (!batch.evidenceHashes?.includes(f.hash)) placed[i].evidenceId = (await storeOriginal(batch, `assistant:${id}:add:${f.hash}`, f)).item.id;
        }
        await store.placeEvidence({ id, actor, files: placed, lockedStepIds, maxFiles: limit });
      })
    });
    return inSet ? setView(await store.get(id)) : view(id, actor);
  }
  // ---- One request for many bills. Only assistant batches made by createSet get here. ----
  // Names come from the batch: reading every original again would take one query per file.
  const setView = batch => ({
    batch,
    files: batch.evidenceIds.map(id => ({ id, name: batch.evidenceNames[id] })),
    workflowUrl: workflowUrlOf(batch)
  });
  async function getSet(id, actor) {
    if (!enabled) fail(404, 'Feature disabled');
    assertPermission(actor, ACTIONS.DOCUMENT_CREATE);
    const batch = await store.getForActor(id, actor);
    if (batch.source !== 'assistant' || !expenseSets.isSet(batch)) fail(409, 'รายการนี้ไม่ใช่ชุดหลายบิล');
    return batch;
  }
  const duplicateRecords = async () => expenseRecords({ batches: await store.listExpenseBatches({}), documents: await (o.expenseDocuments?.() || []) });
  // The transfer slips already attached to vouchers, on the web or by a set.
  const webSlips = async () => {
    const released = new Set((await store.listExpenseBatches({})).filter(b => b.slipReleased).map(b => b.transactionNo));
    return (await (o.expenseDocuments?.() || [])).map(d => ({ ...d, ...d.payload })).filter(d => d.transferProof && !released.has(d.transactionNo))
    .flatMap(d => (d.transferProof.transfers || [d.transferProof]).map(p => ({
      sha256: p.sha256, reference: p.reference, documentNo: d.documentNo, transactionNo: d.transactionNo, refId: d.setRef?.refId
    })));
  };
  // Checks every bill again, as the other side of a repeat may have arrived or been cancelled.
  async function markDuplicates(id, actor, canRead) {
    const batch = await store.get(id);
    const records = await duplicateRecords();
    const found = Object.fromEntries(batch.bills.map(bill => [bill.billId, findDuplicates(billRecord(batch, bill), records)
      .map(r => describe(r, canRead)).sort((x, y) => x.id < y.id ? -1 : 1)]));
    return store.changeSet({ id, actor, change: { type: 'duplicates', found } });
  }
  // All set changes go through here: the draft request is rewritten from its bills afterwards.
  async function changeSets({ ids, actor, canRead, work }) {
    for (const id of ids) await getSet(id, actor);
    return nativeFactory({ actor, store }).changeSets({ ids, work: async () => {
      const result = await work();
      for (const id of ids) await markDuplicates(id, actor, canRead);
      return result;
    } });
  }
  async function createSet({ actor, requestId, templateId, set }) {
    if (!enabled) fail(404, 'Feature disabled');
    assertPermission(actor, ACTIONS.DOCUMENT_CREATE);
    const template = (await templates()).find(t => t.templateId === templateId && t.active !== false);
    if (!template) fail(400, 'กรุณาเลือก workflow ที่เปิดใช้งานในระบบ');
    return store.beginSet({ actor, requestId, template: expenseSets.setTemplate(template),
      set: { ...set, ...(expenseSets.isCashTemplate(template) && !set.paymentChannel && { paymentChannel: 'เงินสด' }) } });
  }
  // Files are kept one by one, so one that cannot be read never loses the others.
  async function saveSetBill({ id, actor, billId, bill, files: sent = [], canRead }) {
    await getSet(id, actor);
    if (!Array.isArray(sent) || sent.length > maxFiles) fail(400, `ส่งได้ครั้งละไม่เกิน ${maxFiles} ไฟล์ เรียกซ้ำเพื่อส่งไฟล์ที่เหลือ`);
    if (sent.reduce((n, f) => n + String(f?.dataBase64 || '').length, 0) > Math.ceil(20 * 1024 * 1024 / 3) * 4) fail(400, 'ไฟล์รวมกันเกิน 20 MiB ต่อครั้ง ให้แบ่งส่ง');
    const missingFiles = [];
    const read = [];
    for (const f of sent) {
      if (!f?.evidenceType) fail(400, 'ระบุประเภทหลักฐานให้ครบทุกไฟล์');
      try {
        read.push(...await readFiles([f]));
      } catch (error) {
        if (!error.statusCode) throw error;
        missingFiles.push({ name: path.basename(String(f.name || 'invoice')), reason: error.message });
      }
    }
    const result = { filesSent: sent.length, filesSaved: 0, missingFiles, duplicateFiles: [] };
    await changeSets({ ids: [id], actor, canRead, work: () => withIntakeLock(async () => {
      const batch = await store.get(id);
      const files = read.map(f => ({ hash: f.hash, name: f.name, evidenceType: f.evidenceType, evidenceId: f.hash, stepIds: f.evidenceSteps ? stepIdsOf(batch.templateSnapshot, f.evidenceSteps) : [] }));
      const change = list => ({ type: 'bill', billId, bill, files: list, missing: missingFiles.map(f => f.name) });
      // Refuse before anything is stored. The store checks again when it writes.
      expenseSets.changeSet(batch, change(files));
      const kept = [];
      for (const [i, f] of files.entries()) {
        if (batch.evidenceHashes.includes(f.hash) || kept.some(k => k.hash === f.hash)) result.duplicateFiles.push(f.name);
        else try {
          f.evidenceId = (await storeOriginal(batch, `assistant:${id}:add:${f.hash}`, read[i])).item.id;
        } catch (error) {
          console.warn('[line-workflow] original not stored', error.code || error.message);
          missingFiles.push({ name: f.name, reason: 'บันทึกไฟล์ไม่สำเร็จ ส่งไฟล์นี้ใหม่' });
          continue;
        }
        kept.push(f);
      }
      await store.changeSet({ id, actor, change: change(kept) });
      result.filesSaved = kept.length;
    }) });
    return { batch: await store.get(id), result };
  }
  async function editSet({ id, actor, change, canRead }) {
    await changeSets({ ids: [id], actor, canRead, work: () => store.changeSet({ id, actor, change }) });
    return store.get(id);
  }
  async function moveSetBills({ id, toId, actor, billIds, canRead }) {
    await changeSets({ ids: [id, toId], actor, canRead, work: () => store.moveSetBills({ id, toId, actor, billIds }) });
    return { from: await store.get(id), to: await store.get(toId) };
  }
  // Starts the workflow and its draft request. Repeating continues a start that was cut off.
  async function startSet({ id, actor, expectedRevision }) {
    const b = await getSet(id, actor);
    if (b.confirmedRevision === undefined) {
      if (!b.bills.length) fail(400, 'ชุดนี้ยังไม่มีบิล');
      for (const [name, label] of [['businessPurpose', 'จุดประสงค์รวมของรอบ'], ['requesterName', 'ผู้ขอเบิก']]) if (!b.set[name]) fail(400, `ระบุ${label}`);
      await assertTemplateUnchanged(b);
      await store.confirm({ id, expectedRevision, mode: 'manual', context: expenseSets.setContext(b), actor });
    } else if (b.state === 'paused') await store.resume({ id, actor });
    await executeLineWorkflowBatch({ batchId: id, store, native: nativeFactory({ actor, store }) });
    return store.get(id);
  }
  const workflowUrlOf = b => b.transactionNo ? `/workflow-transaction?transactionNo=${encodeURIComponent(b.transactionNo)}` : '';
  async function assertTemplateUnchanged(b) {
    const live = (await templates()).find(t => t.templateId === b.templateSnapshot.templateId);
    const current = live && expenseSets.isSet(b) ? expenseSets.setTemplate(live) : live;
    // Compare the persisted JSON shape. JSONB reorders object keys, but step order matters.
    if (!current || current.active === false || !isDeepStrictEqual(JSON.parse(JSON.stringify(current)), b.templateSnapshot)) fail(409, 'Workflow เปลี่ยนแล้ว กรุณาเริ่มรายการใหม่');
  }
  async function view(id, actor) {
    let b = await store.getForActor(id, actor);
    const files = [];
    for (const evidenceId of b.evidenceIds) {
      const i = await intakeStore.getForUser(evidenceId, b.lineUserId);
      files.push({
        id: i.id,
        name: i.originalName,
        type: i.contentType,
        evidenceLabel: EVIDENCE_LABELS[b.evidenceTypes?.[i.id]] || '',
        url: `/api/line-workflow-batches/${id}/evidence/${i.id}`
      });
    }
    if (b.source !== 'assistant' && b.confirmedRevision === undefined && b.primaryEvidenceId && !b.extractedContext) {
      const item = await intakeStore.getForUser(b.primaryEvidenceId, b.lineUserId);
      const f = await intakeStore.readOriginal(item);
      let result;
      try {
        result = await scan(f);
      } catch (e) {
        result = {
          fields: {},
          warnings: [e.message]
        };
      }
      const extracted = normalizeInvoiceExtraction(result);
      b = await store.update({
        id: b.id,
        expectedRevision: b.revision,
        patch: {
          extractedContext: extracted,
          state: 'needs_review'
        }
      });
    }
    return {
      batch: b,
      files,
      edits: b.reviewedContext || {
        ...b.extractedContext?.fields,
        lines: b.extractedContext?.lines || []
      },
      workflowUrl: workflowUrlOf(b),
      stockStepId: (plannedStockReceivingStep(b.templateSnapshot) || b.templateSnapshot?.documentSteps?.find(s => s.receiptType === 'stock_purchase'))?.stepId || '',
      canAutomatic: ['owner', 'accounting', 'admin'].includes(actor.role)
    };
  }
  async function api({
    id,
    action,
    method,
    body = {},
    actor,
    evidenceId
  }) {
    if (!enabled) fail(404, 'Feature disabled');
    assertPermission(actor, ACTIONS.DOCUMENT_READ);
    let b = await store.getForActor(id, actor);
    if (evidenceId) {
      if (!b.evidenceIds.includes(evidenceId)) fail(403, 'ไม่มีสิทธิ์เข้าถึงไฟล์');
      const item = await intakeStore.getForUser(evidenceId, b.lineUserId);
      return {
        original: await intakeStore.readOriginal(item)
      };
    }
    if (method === 'GET') return view(id, actor);
    if (b.stockPlan || expenseSets.isSet(b)) fail(409, 'ชุดหลายบิลแก้ผ่าน MCP เท่านั้น');
    if (action === 'primary') {
      // Data the assistant read belongs to the whole invoice, not to this file, so
      // choosing another file, or none, keeps it. LINE reads its data from the file.
      const assistant = b.source === 'assistant';
      if (!(assistant && body.primaryEvidenceId === '') && !b.evidenceIds.includes(body.primaryEvidenceId)) fail(400, 'เลือกใบกำกับภาษีหลัก');
      if (body.primaryEvidenceId === (b.primaryEvidenceId || '')) return view(id, actor);
      await store.update({
        id,
        expectedRevision: body.expectedRevision,
        patch: {
          primaryEvidenceId: body.primaryEvidenceId,
          primaryChosen: true,
          ...(assistant ? {} : {
            extractedContext: null,
            reviewedContext: null,
            state: 'needs_review'
          })
        }
      });
      return view(id, actor);
    }
    if (action === 'review') {
      const primaryEvidenceId = b.primaryEvidenceId || '';
      if (body.primaryEvidenceId && body.primaryEvidenceId !== b.primaryEvidenceId) fail(409, 'กรุณาเลือกและอ่านใบกำกับภาษีหลักใหม่ก่อน');
      if (!(b.source === 'assistant' && !primaryEvidenceId) && !b.evidenceIds.includes(primaryEvidenceId)) fail(400, 'เลือกใบกำกับภาษีหลัก');
      const edits = normalizeInvoiceExtraction({
        fields: body.edits,
        lines: body.edits?.lines
      });
      return {
        batch: await store.update({
          id,
          expectedRevision: body.expectedRevision,
          patch: {
            reviewedContext: {
              ...edits.fields,
              lines: edits.lines
            },
            state: 'ready'
          }
        })
      };
    }
    if (action === 'confirm') {
      assertPermission(actor, ACTIONS.DOCUMENT_CREATE);
      if (body.mode === 'automatic') {
        for (const permission of [ACTIONS.DOCUMENT_SUBMIT, ACTIONS.DOCUMENT_APPROVE, ACTIONS.DOCUMENT_COMPLETE]) assertPermission(actor, permission);
        if (b.templateSnapshot.documentSteps.some(s => s.receiptType === 'stock_purchase')) assertPermission(actor, ACTIONS.STOCK_RECEIVE);
      }
      if (b.confirmedRevision === undefined) {
        await assertTemplateUnchanged(b);
        const context = buildReviewedWorkflowContext({
          edits: b.reviewedContext || {}
        });
        const validation = validateReviewedWorkflowContext({
          context,
          template: b.templateSnapshot,
          mode: body.mode
        });
        if (validation.errors.length) fail(400, validation.errors.join('\n'));
        if (body.mode === 'automatic') for (const step of b.templateSnapshot.documentSteps) assertStepEvidence(b, step);
        await o.validateStock(context.lines);
        return store.confirm({
          id,
          expectedRevision: body.expectedRevision,
          mode: body.mode,
          context,
          actor
        });
      }
      return store.confirm({
        id,
        expectedRevision: body.expectedRevision,
        mode: body.mode,
        context: b.confirmedContext,
        actor
      });
    }
    if (action === 'run') {
      await executeLineWorkflowBatch({
        batchId: id,
        store,
        native: nativeFactory({
          actor,
          store
        })
      });
      await notify(id);
      return view(id, actor);
    }
    if (action === 'resume') {
      await store.resume({
        id,
        actor
      });
      return view(id, actor);
    }
    fail(404, 'ไม่พบคำสั่ง');
  }
  async function notify(batchId) {
    if (!o.push) return {
      idle: true
    };
    const job = await store.claimJob({
      batchId,
      kind: 'notice',
      workerId: 'notice',
      leaseMs: 60000
    });
    if (!job) return {
      idle: true
    };
    const lease = {
      jobId: job.id,
      leaseToken: job.leaseToken
    };
    const batch = await store.get(batchId);
    try {
      if (batch.state === job.batchState) {
        const text = batch.state === 'completed' ? 'สร้างและ Complete เอกสารครบทุกขั้นตอนแล้ว' : batch.state === 'manual' ? 'สร้างเอกสารขั้นตอนแรกแล้ว พร้อมให้คุณดำเนินการเอง' : 'มีขั้นตอนที่ต้องตรวจสอบ เปิดรายการเพื่อทำต่อ';
        await o.push({
          to: batch.lineUserId,
          retryKey: job.retryKey,
          messages: [{
            type: 'text',
            text: text + '\n' + reviewUrl(batchId)
          }]
        });
      }
      await store.finishJob({
        ...lease,
        result: {
          notificationSent: true
        }
      });
      return {
        notified: true
      };
    } catch (error) {
      await store.failJob({
        ...lease,
        error: error.message,
        retryAt: Date.now() + 60000
      });
      return {
        notificationPending: true
      };
    }
  }
  async function work() {
    const pending = await store.nextJob({});
    if (!pending) return {
      idle: true
    };
    if (pending.kind === 'notice') return notify(pending.batchId);
    if (pending.kind === 'scan') {
      const job = await store.claimJob({
        kind: 'scan',
        batchId: pending.batchId,
        workerId: 'scan',
        leaseMs: 60000
      });
      if (!job) return {
        idle: true
      };
      const lease = {
        jobId: job.id,
        leaseToken: job.leaseToken
      };
      try {
        const b = await store.get(job.batchId);
        if (b.state === 'cancelled' || b.confirmedRevision !== undefined || b.extractedContext) {
          await store.finishJob({
            ...lease,
            result: {
              state: b.state
            }
          });
          return {
            processed: true
          };
        }
        const item = await intakeStore.getForUser(b.primaryEvidenceId, b.lineUserId);
        const f = await intakeStore.readOriginal(item);
        const result = await scan(f);
        await store.finishJob({
          ...lease,
          result: {
            state: 'needs_review',
            extractedContext: normalizeInvoiceExtraction(result)
          }
        });
        return {
          processed: true
        };
      } catch (error) {
        await store.failJob({
          ...lease,
          error: error.message
        });
        return {
          error: error.message
        };
      }
    }
    const batch = await store.get(pending.batchId);
    let actor;
    try {
      actor = await o.resolveActor(batch);
    } catch (error) {
      const job = await store.claimJob({
        batchId: batch.id,
        kind: 'execute',
        workerId: 'worker',
        leaseMs: 60000
      });
      if (job) await store.failJob({
        jobId: job.id,
        leaseToken: job.leaseToken,
        error: error.message
      });
      return {
        error: error.message
      };
    }
    if (!actor) throw new Error('ไม่พบบัญชีผู้ใช้สำหรับดำเนินการ');
    await executeLineWorkflowBatch({
      batchId: batch.id,
      store,
      native: nativeFactory({
        actor,
        store
      })
    });
    return {
      processed: true
    };
  }
  return {
    chat,
    readStockFiles: readFiles,
    async startStock({id,actor,plan,keys}){
      let b=await store.getForActor(id,actor);
      if(b.stockPlan!==plan.token) fail(409,"ตารางเปลี่ยน");
      if(!b.stock){
        await assertTemplateUnchanged(b);
        if(!isDeepStrictEqual(JSON.parse(JSON.stringify(plan.template)),b.templateSnapshot)) fail(409,"แม่แบบเปลี่ยน");
        b=await store.stockPatch({id,actor,revision:b.revision,keys,patch:{state:"ready",stock:plan.info}});
      }
      if(b.state==="ready") await store.confirm({id,actor,mode:"manual",expectedRevision:b.revision,context:plan.context});
      if(b.state==="paused") await store.resume({id,actor});
      if(b.state!=="manual") await executeLineWorkflowBatch({batchId:id,store,native:nativeFactory({actor,store})});
      return store.get(id);
    },
    importAssistant,
    addEvidence,
    sets: { view: setView, create: createSet, saveBill: saveSetBill, edit: editSet, move: moveSetBills, start: startSet },
    duplicateRecords,
    webSlips,
    api,
    work,
    store,
    native: actor => nativeFactory({
      actor,
      store
    }),
    enabled
  };
}
module.exports = {
  createLineWorkflowController,
  inspectMedia
};
