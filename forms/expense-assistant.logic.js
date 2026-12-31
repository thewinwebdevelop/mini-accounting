"use strict";
const {createHash,timingSafeEqual} = require("node:crypto");
const {buildReviewedWorkflowContext,validateReviewedWorkflowContext} = require("./line-workflow-review.logic.js");

const allowed = t => /^(director|outsource)_expense_(cash|transfer)$/.test(t?.templateId) &&
  t.documentSteps?.[0]?.documentKind === "expense_request" &&
  t.documentSteps.every(s => s.receiptType !== "stock_purchase" &&
    ["expense_request","payment_voucher","substitute_receipt","cash_spend_declaration","payee_acknowledgement"].includes(s.documentKind));
function reject(statusCode,message) { throw Object.assign(new Error(message),{statusCode}); }

function matchesExpenseKey(key,expected) {
  return typeof key === "string" && /^[a-f0-9]{64}$/.test(expected || "") &&
    timingSafeEqual(createHash("sha256").update(key).digest(),Buffer.from(expected,"hex"));
}

function summary(view) {
  const {batch:b,edits} = view;
  const context = buildReviewedWorkflowContext({edits});
  const errors = validateReviewedWorkflowContext({context,template:b.templateSnapshot,mode:"manual"}).errors;
  return {batchId:b.id,state:b.state,revision:b.revision,templateId:b.templateSnapshot.templateId,
    documentNo:edits.documentNo,vendorName:edits.vendorName,expenseDate:edits.expenseDate,
    businessPurpose:edits.businessPurpose,requesterName:edits.requesterName,
    netPayment:(context.lines.reduce((n,l)=>n+Math.round(Number(l.netPayment)*100),0)/100).toFixed(2),
    warnings:b.extractedContext?.warnings,errors,files:view.files.map(f=>f.name),
    reviewUrl:"/line-workflow-review?batchId="+b.id,workflowUrl:view.workflowUrl,
    transactionNo:b.transactionNo,steps:b.steps,error:b.error};
}

const NEXT_MESSAGE = {
  prepare_step:"เตรียมเอกสารขั้นปัจจุบัน แล้วส่ง PDF ให้เจ้าของตรวจ",
  revise_step:"เอกสารขั้นปัจจุบันไม่ได้รับอนุมัติ แก้เอกสารเดิมแล้วส่ง PDF ใหม่ให้เจ้าของตรวจ",
  ask_owner_approval:"ส่ง PDF ให้เจ้าของตรวจและรอคำอนุมัติก่อนทำต่อ",
  complete_workflow:"ครบทุกขั้นแล้ว ปิด Workflow ได้เลยโดยไม่ต้องถามซ้ำ",
  ask_sync:"ถามเจ้าของว่าต้องการซิงก์ Google Sheet และ Google Drive หรือไม่ แล้วเรียกเฉพาะรายการที่เจ้าของตอบว่าต้องการ",
  open_web:"รายการนี้ดำเนินการต่อบนหน้าเว็บ",
  done:"เสร็จสิ้นทุกขั้นตอนแล้ว",
  none:"Workflow ถูกยกเลิก ไม่มีขั้นตอนถัดไป"
};
const STEP_ACTIONS = ["prepare","pdf"];
const OWNER_ACTIONS = ["review","approve","revise","complete","sync_sheet","sync_drive"];
const TOKEN = /^[a-f0-9]{64}$/;

async function statusView({view,workflow,actor}) {
  const flow = await workflow.native(actor).workflowStatus({batch:view.batch});
  if (!flow) return {nextAction:"review_import",nextStep:"ตรวจข้อมูลบิลกับเจ้าของ แล้วสร้างร่างแรก"};
  return {...flow,nextStep:NEXT_MESSAGE[flow.nextAction]};
}

// Preparing uses the restricted actor. Decisions use the real account, so its
// live role decides.
async function stepAction({actor,approver,body,view,workflow}) {
  const {action,documentNo,reviewToken} = body;
  const batch = view.batch;
  if (batch.mode !== "manual") reject(409,"รายการนี้ไม่ได้ใช้โหมดดำเนินการเอง ให้ตรวจสอบบนหน้าเว็บ");
  if (documentNo !== undefined && (typeof documentNo !== "string" || !documentNo)) reject(400,"ระบุเลขที่เอกสาร");
  const worker = workflow.native(actor);
  const owner = approver && workflow.native(approver);
  const answer = async data => ({batchId:batch.id,...data,...(await statusView({view,workflow,actor})),workflowUrl:view.workflowUrl});
  // Whether the account may approve is only known when the switch is on.
  const reviewed = doc => (owner || worker).reviewDocument({batch,documentNo:doc.documentNo});

  if (action === "pdf") {
    if (!documentNo || typeof body.fileName !== "string" || !TOKEN.test(body.sha256)) reject(400,"ระบุ PDF ที่ต้องการ");
    return worker.readDocumentPdf({batch,documentNo,fileName:body.fileName,sha256:body.sha256});
  }
  if (action === "prepare") {
    const doc = await worker.prepareStep({batch,changes:body.changes});
    return answer(doc ? {document:await reviewed(doc)} : {});
  }
  if (action === "review") return answer({document:await owner.reviewDocument({batch,documentNo})});
  if (action === "revise") {
    if (!documentNo || !TOKEN.test(reviewToken) || typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000)
      reject(400,"ระบุเอกสาร เหตุผล และข้อมูลที่เจ้าของให้แก้");
    return answer({document:await owner.reviseStep({batch,documentNo,reviewToken,reason:body.reason.trim(),changes:body.changes})});
  }
  if (action === "approve") {
    if (body.confirmApproval !== true || !documentNo || !TOKEN.test(reviewToken) || typeof body.netPayment !== "string")
      reject(400,"ต้องส่ง PDF ให้เจ้าของตรวจและได้รับคำยืนยันก่อนอนุมัติเอกสารแต่ละฉบับ");
    const approved = await owner.approveStep({batch,documentNo,reviewToken,netPayment:body.netPayment});
    // The approval is stored. A problem in what follows is reported beside it,
    // and the status shows where to continue.
    const result = {approved};
    try {
      const doc = await worker.prepareStep({batch});
      if (doc) result.document = await reviewed(doc);
      else if (!(await worker.workflowStatus({batch})).completedAt) await owner.completeWorkflow({batch});
    } catch (error) {
      result.continueError = error.statusCode ? error.message : "อนุมัติแล้ว แต่ทำขั้นตอนถัดไปไม่สำเร็จ อ่านสถานะแล้วทำต่อ";
    }
    return answer(result);
  }
  if (action === "complete") {
    await owner.completeWorkflow({batch});
    return answer({});
  }
  if (body.confirmSync !== true) reject(400,"ต้องถามเจ้าของก่อนซิงก์แต่ละรายการ");
  return answer({sync:await owner.syncWorkflow({batch,target:action === "sync_drive" ? "drive" : "sheet"})});
}

async function expenseAssistant({actor,body,workflow,templates,profile,approver}) {
  const {action,batchId:id} = body;
  const list = async () => (await templates()).filter(t=>t.active!==false && allowed(t));
  if (action === "catalog") {
    const person = await profile();
    return {templates:(await list()).map(({templateId,name,documentSteps})=>({templateId,name,documentSteps})),
      requesterName:[person?.firstName,person?.lastName].filter(Boolean).join(" "),requesterRole:person?.companyPositionLabel};
  }
  const lookup = id => workflow.api({actor,id,method:"GET"});
  if (action === "import") {
    const {templateId,extraction,files} = body;
    if (!(await list()).some(t=>t.templateId===templateId)) reject(400,"เลือก Workflow รายจ่ายที่เปิดใช้");
    const fields = extraction?.fields;
    if (!fields?.documentNo?.trim() || !fields.vendorName?.trim() || !extraction.lines?.length ||
        extraction.lines.some(l=>l.stockSkuId)) reject(400,"ระบุเลขบิล ผู้ขาย และรายการรายจ่ายที่ไม่รับสต๊อก");
    const identity = [fields.taxId?.trim() || fields.vendorName.trim(),fields.documentNo.trim()].map(s=>s.normalize().toUpperCase());
    // Stable per owner and invoice, independent of filenames, retries and transport sessions.
    const hex = createHash("sha256").update(JSON.stringify(["expense-mcp",actor.userId,...identity])).digest("hex");
    const requestId = [hex.slice(0,8),hex.slice(8,12),"4"+hex.slice(13,16),"8"+hex.slice(17,20),hex.slice(20,32)].join("-");
    const existing = await workflow.store.findExpenseInvoice({actor,documentNo:identity[1]});
    if (existing && existing.importRequestId !== requestId) {
      return {existing:true,batchId:existing.id,state:existing.state,transactionNo:existing.transactionNo,
        reviewUrl:"/line-workflow-review?batchId="+existing.id,warning:"เลขบิลซ้ำ ตรวจผู้ขายและชุดเดิมก่อนดำเนินการ"};
    }
    const view = await workflow.importAssistant({actor,body:{requestId,templateId,extraction,files}});
    return summary(view);
  }
  const deciding = OWNER_ACTIONS.includes(action);
  if (!["status","draft",...STEP_ACTIONS].includes(action) && !deciding || !/^[a-f0-9-]{36}$/.test(id)) reject(400,"คำสั่งไม่ถูกต้อง");
  if (deciding && !approver) reject(404,"ระบบยังไม่ได้เปิดการอนุมัติเอกสารผ่าน MCP");
  const view = await lookup(id);
  const b = view.batch;
  if (b.source !== "assistant" || b.ownerUserId !== actor.userId || !allowed(b.templateSnapshot)) reject(403,"ไม่มีสิทธิ์");
  if (action==="status") return {...summary(view),...(await statusView({view,workflow,actor}))};
  if (deciding || STEP_ACTIONS.includes(action)) return stepAction({actor,approver,body,view,workflow});
  if (body.confirmManual !== true || b.revision !== body.revision || b.confirmedRevision !== undefined ||
      !["needs_review","ready"].includes(b.state) || body.documentNo !== view.edits.documentNo)
    reject(409,"ตรวจสถานะและเลขบิลล่าสุดก่อนสร้างร่าง");
  const checks = summary(view);
  if (checks.errors.length) reject(400,checks.errors.join("\n"));
  const call = (action,body) => workflow.api({actor,id,action,method:action==="review"?"PATCH":"POST",body});
  const reviewed = await call("review",{edits:view.edits,expectedRevision:b.revision});
  await call("confirm",{expectedRevision:reviewed.batch.revision,mode:"manual"});
  const started = await call("run",{});
  return {...summary(started),...(await statusView({view:started,workflow,actor}))};
}
module.exports={matchesExpenseKey,expenseAssistant};
