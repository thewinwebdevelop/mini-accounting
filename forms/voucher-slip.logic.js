"use strict";
const { createHash } = require("node:crypto");
const { writeFile, mkdir } = require("node:fs/promises");
const { fileDigest } = require("./stored-files.logic.js");
const path = require("node:path");
const { inspectMedia } = require("./line-workflow-controller.logic.js");
const { writeWorkflowDocumentFiles } = require("./local-server.logic.js");

function reject(message, statusCode = 400) {
  throw Object.assign(new Error(message), {statusCode});
}
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

// What every transfer slip must be, whatever it closes.
async function checkSlipFile({date, reference, amount, bytes}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0,10) !== date ||
      date > new Date(Date.now()+7*3600000).toISOString().slice(0,10)) reject("ตรวจสอบวันที่โอน");
  if (typeof reference !== "string" || !/^[\p{L}\p{M}\d._ /-]{1,80}$/u.test(reference) || !reference.trim()) reject("ตรวจสอบเลขอ้างอิง");
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) reject("ตรวจสอบยอดโอน");
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 10*1024*1024) reject("กรุณาแนบสลิปไม่เกิน 10 MiB");
  return {sha256:digest(bytes), type:await inspectMedia(bytes, "", 5)};
}
function slipFields(payload, {date, reference, amount, bytes, name, sha256, type}, actor) {
  const ext = {"application/pdf":"pdf","image/png":"png","image/jpeg":"jpg"}[type];
  const storedName = "transferSlip_001." + ext;
  const file = {storedName, originalName: path.basename(name || storedName).slice(0,200),
    type, size: bytes.length, evidenceKey:"transferSlip"};
  const now = new Date().toISOString();
  // The voucher of a monthly set is dated by its transfer. Any other keeps its own date.
  return {updatedAt:now, ...(payload.setRef && {documentDate:date}), paymentDate:date, paymentReference:reference.trim(),
    transferProof:{date, reference:reference.trim(), amount:Number(amount).toFixed(2), sha256,
      storedName, addedAt:now, addedBy:actor},
    evidenceFiles:{...payload.evidenceFiles,transferSlip:[file]},
    rawFiles:[...(payload.rawFiles || []), storedName]};
}

// Only add one full settlement. Never accept a replacement payload or a lifecycle action.
async function prepareSlip(payload, input, actor) {
  if (payload.documentKind !== "payment_voucher" || payload.status !== "completed" || payload.stockCostSettlement) {
    reject("แนบย้อนหลังได้เฉพาะใบสำคัญจ่ายทั่วไปที่เสร็จสิ้นแล้ว", 409);
  }
  const {date, reference, amount} = input;
  const file = await checkSlipFile(input);
  if (Number(amount) !== Number(payload.totals?.netPayment)) reject("ยอดโอนไม่ตรงกับยอดจ่ายสุทธิ");
  const prior = payload.transferProof;
  if (prior && prior.sha256 === file.sha256 && prior.date === date && prior.reference === reference.trim()) return null;
  if (prior || payload.evidenceFiles?.transferSlip?.length) reject("มีสลิปแล้ว ไม่สามารถแทนที่ได้", 409);
  return {...payload, ...slipFields(payload, {...input, ...file}, actor)};
}

async function renderSlip(root, next, bytes) {
  const raw = path.resolve(root, next.folderPath, "raw");
  if (!raw.startsWith(path.resolve(root, "documents") + path.sep)) reject("โฟลเดอร์ไม่ถูกต้อง");
  await mkdir(raw, {recursive:true});
  for (const file of next.rawFiles.slice(0,-1)) {
    if (path.basename(file) !== file || (await fileDigest(path.join(raw,file))).sha256 === next.transferProof.sha256)
      reject("ตรวจสอบไฟล์หลักฐานเดิม อาจมีไฟล์ซ้ำ",409);
  }
  await writeFile(path.join(raw, next.transferProof.storedName), bytes, {flag:"wx"});
  await writeWorkflowDocumentFiles(root, next);
}
module.exports = {prepareSlip, renderSlip, checkSlipFile, slipFields};

const fs = require("node:fs/promises");
const {tmpdir} = require("node:os");
const {getWorkflowDocument} = require("./local-server.logic.js");
const {buildDocumentCloudRecord} = require("./document-data.adapter.js");
const {createDocumentFileSynchronizer} = require("./supabase-document-files.logic.js");
const locks = new Set();

async function attachSlip({rootDir, documentNo, input, actor, cloud}) {
  if (locks.has(documentNo)) reject("กำลังบันทึก กรุณาโหลดใหม่",409);
  locks.add(documentNo);
  let work;
  try {
    const kind = "payment_voucher";
    const record = cloud ? await cloud.repo.getDocument("document:"+kind+":"+documentNo)
                         : await getWorkflowDocument(rootDir,kind,documentNo);
    if (!record || record.payload?.documentNo !== documentNo) reject("ไม่พบใบสำคัญจ่าย",404);
    const p = record.payload;
    const next = await prepareSlip(p,input,actor);
    if (!next && !cloud) return p.transferProof;
    work = await fs.mkdtemp(path.join(tmpdir(),"voucher-slip-"));
    const folder = p.folderPath;
    if (!/^documents\/\d{4}\/\d{2}\/payment_voucher\/[^/\\]+$/.test(folder) ||
        !path.basename(folder).startsWith(documentNo)) reject("ตรวจสอบตำแหน่งเอกสาร");
    const source = path.join(rootDir,folder);
    const staged = path.join(work,folder);
    if (cloud) {
      const files = createDocumentFileSynchronizer({...cloud,rootDir:work});
      await files.materialize({record});
      // Replay after a partial upload repairs the manifest without adding a second slip.
      if (!next) {
        const saved = path.join(staged,"raw",p.transferProof.storedName);
        const existing = await fs.readFile(saved).catch(e => { if (e.code !== "ENOENT") throw e; });
        if (existing && digest(existing) === p.transferProof.sha256) return p.transferProof;
        if (existing) reject("ไฟล์หลักฐานไม่ตรงกับรายการ",409);
      }
      const updated = next || p;
      await renderSlip(work,updated,input.bytes);
      const row = buildDocumentCloudRecord({payload:updated,result:{ownerUserId:record.ownerUserId}});
      if (next && !await cloud.repo.compareAndSwapDocument(row,record.sourceHash)) reject("ข้อมูลเปลี่ยนแล้ว กรุณาโหลดใหม่",409);
      await files.sync({...row,sourceHash:next ? row.sourceHash : record.sourceHash});
    } else {
      await fs.cp(source,staged,{recursive:true});
      await renderSlip(work,next,input.bytes);
      const current = await getWorkflowDocument(rootDir,kind,documentNo);
      if (JSON.stringify(current.payload) !== JSON.stringify(p)) reject("ข้อมูลเปลี่ยนแล้ว กรุณาโหลดใหม่",409);
      await fs.cp(staged,source,{recursive:true});
    }
    return (next || p).transferProof;
  } finally {
    locks.delete(documentNo);
    if (work) await fs.rm(work,{recursive:true,force:true});
  }
}
module.exports.attachSlip = attachSlip;
