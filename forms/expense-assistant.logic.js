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

// The approver is the real account, so its live role decides. Every other action keeps the restricted actor.
async function approval({actor,body,view,workflow}) {
  const native = workflow.native(actor);
  const {action,documentNo,reviewToken,netPayment} = body;
  const b = view.batch;
  if (b.mode !== "manual") reject(409,"รายการนี้ไม่ได้ใช้โหมดดำเนินการเอง ให้ตรวจสอบบนหน้าเว็บ");
  if (documentNo !== undefined && (typeof documentNo !== "string" || !documentNo)) reject(400,"ระบุเลขที่เอกสาร");
  let result;
  if (action === "review") result = await native.reviewDocument({batch:b,documentNo});
  else {
    if (body.confirmApproval !== true || !documentNo || !/^[a-f0-9]{64}$/.test(reviewToken) || typeof netPayment !== "string")
      reject(400,"ต้องดูรายละเอียดและได้รับคำยืนยันจากเจ้าของก่อนอนุมัติเอกสารแต่ละฉบับ");
    result = await native.approveDocument({batch:b,documentNo,reviewToken,netPayment});
    if (result.status === "approved") result.nextStep = "เปิดหน้าเว็บเพื่อกดเสร็จสิ้นเอกสารก่อนทำขั้นตอนถัดไป การอนุมัตินี้ไม่ได้โอนเงิน";
  }
  return {batchId:b.id,...result,workflowUrl:view.workflowUrl};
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
  const approving = ["review","approve"].includes(action);
  if (!["status","draft"].includes(action) && !approving || !/^[a-f0-9-]{36}$/.test(id)) reject(400,"คำสั่งไม่ถูกต้อง");
  if (approving && !approver) reject(404,"ระบบยังไม่ได้เปิดการอนุมัติเอกสารผ่าน MCP");
  const view = await lookup(id);
  const b = view.batch;
  if (b.source !== "assistant" || b.ownerUserId !== actor.userId || !allowed(b.templateSnapshot)) reject(403,"ไม่มีสิทธิ์");
  if (action==="status") return summary(view);
  if (approving) return approval({actor:approver,body,view,workflow});
  if (body.confirmManual !== true || b.revision !== body.revision || b.confirmedRevision !== undefined ||
      !["needs_review","ready"].includes(b.state) || body.documentNo !== view.edits.documentNo)
    reject(409,"ตรวจสถานะและเลขบิลล่าสุดก่อนสร้างร่าง");
  const checks = summary(view);
  if (checks.errors.length) reject(400,checks.errors.join("\n"));
  const call = (action,body) => workflow.api({actor,id,action,method:action==="review"?"PATCH":"POST",body});
  const reviewed = await call("review",{edits:view.edits,expectedRevision:b.revision});
  await call("confirm",{expectedRevision:reviewed.batch.revision,mode:"manual"});
  return summary(await call("run",{}));
}
module.exports={matchesExpenseKey,expenseAssistant};
