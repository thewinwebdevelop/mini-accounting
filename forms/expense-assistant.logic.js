"use strict";
const {createHash,timingSafeEqual} = require("node:crypto");
const {buildReviewedWorkflowContext,validateReviewedWorkflowContext,evidenceIdsForStep,evidenceKeyForStep,evidenceHeading} = require("./line-workflow-review.logic.js");
const {getDocumentTypeDefinition} = require("./workflow.logic.js");
const {paysRequester} = require("./expense-step.logic.js");
const {EVIDENCE_LABELS,getEvidenceRef} = require("./expense-request.logic.js");

const allowed = t => /^(director|outsource)_expense_(cash|transfer)$/.test(t?.templateId) &&
  t.documentSteps?.[0]?.documentKind === "expense_request" &&
  t.documentSteps.every(s => s.receiptType !== "stock_purchase" &&
    ["expense_request","payment_voucher","substitute_receipt","cash_spend_declaration","payee_acknowledgement"].includes(s.documentKind));
function reject(statusCode,message) { throw Object.assign(new Error(message),{statusCode}); }

// What the owner sees before choosing a workflow. The inputs are the ones import
// and the first draft refuse to go without; later steps reuse them.
function describeTemplate({templateId,name,description,documentSteps}) {
  const repaysRequester = documentSteps.some(s=>paysRequester(s.documentKind,templateId));
  return {templateId,name,description:description || "",stepCount:documentSteps.length,
    documentSteps:documentSteps.map((s,i)=>({...s,step:i+1,documentName:getDocumentTypeDefinition(s.documentKind)?.label || s.documentKind})),
    requiredInputs:[
      {field:"paths",label:"ไฟล์บิลต้นฉบับ (PDF/JPG/PNG)"},
      {field:"documentNo",label:"เลขที่บิล"},
      {field:"vendorName",label:"ชื่อผู้ขาย/ผู้รับเงิน"},
      {field:"expenseDate",label:"วันที่บิล"},
      {field:"accountingMonth",label:"เดือนบัญชี"},
      {field:"requesterName",label:repaysRequester ? "ชื่อผู้เบิก (ผู้รับเงินคืนในใบสำคัญจ่าย)" : "ชื่อผู้เบิก"},
      {field:"businessPurpose",label:"วัตถุประสงค์ทางธุรกิจ"},
      {field:"lines",label:"รายการ จำนวน ราคาต่อหน่วย ยอดก่อน VAT และ VAT (ไม่มี VAT ใส่ 0)"}
    ],
    optionalInputs:[
      {field:"taxId",label:"เลขประจำตัวผู้เสียภาษีของผู้ขาย"},
      {field:"requesterRole",label:"ตำแหน่งผู้เบิก"},
      {field:"paymentChannel",label:"ช่องทางชำระเงิน"},
      {field:"paymentReference",label:"เลขอ้างอิงการชำระเงิน"},
      {field:"lines.withholdingTax",label:"ภาษีหัก ณ ที่จ่าย"}
    ]};
}
const touchesStock = t => t.documentSteps?.some(s=>s.receiptType === "stock_purchase" || ["purchase_order","goods_receipt"].includes(s.documentKind));

function matchesExpenseKey(key,expected) {
  return typeof key === "string" && /^[a-f0-9]{64}$/.test(expected || "") &&
    timingSafeEqual(createHash("sha256").update(key).digest(),Buffer.from(expected,"hex"));
}

// What each step's document gets when it is created, for checking before its PDF exists.
function evidenceByStep({batch:b,files}) {
  return b.templateSnapshot.documentSteps.map((s,i)=>({step:i+1,documentKind:s.documentKind,
    documentName:getDocumentTypeDefinition(s.documentKind)?.label || s.documentKind,
    files:evidenceIdsForStep(b,s.stepId).map(id=>({name:files.find(f=>f.id===id)?.name,
      heading:evidenceHeading(s.documentKind,evidenceKeyForStep(b,id,s.documentKind))}))}));
}

function summary(view) {
  const {batch:b,edits} = view;
  const context = buildReviewedWorkflowContext({edits});
  const errors = validateReviewedWorkflowContext({context,template:b.templateSnapshot,mode:"manual"}).errors;
  return {batchId:b.id,state:b.state,revision:b.revision,templateId:b.templateSnapshot.templateId,templateName:b.templateSnapshot.name,
    documentNo:edits.documentNo,vendorName:edits.vendorName,expenseDate:edits.expenseDate,
    businessPurpose:edits.businessPurpose,requesterName:edits.requesterName,
    netPayment:(context.lines.reduce((n,l)=>n+Math.round(Number(l.netPayment)*100),0)/100).toFixed(2),
    warnings:b.extractedContext?.warnings,errors,files:view.files.map(f=>f.name),
    evidence:view.files.map(f=>{
      const evidenceType = b.evidenceTypes?.[f.id] || "receipt";
      return {name:f.name,evidenceType,ref:getEvidenceRef(evidenceType),label:EVIDENCE_LABELS[evidenceType],
        steps:b.templateSnapshot.documentSteps.flatMap((s,i)=>evidenceIdsForStep(b,s.stepId).includes(f.id) ? [i+1] : [])};
    }),evidenceByStep:evidenceByStep(view),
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

// The next step has no document yet and no file was assigned to it. Its evidence, such as
// a refund slip, often exists only by now, and cannot be added once the document is made.
const awaitsEvidence = (batch,flow) => flow.nextAction === "prepare_step" && flow.currentStep?.status === "not_started" &&
  !evidenceIdsForStep(batch,flow.currentStep.stepId).length;
const noEvidenceMessage = ({step,label,documentKind}) => `ขั้น ${step} ${label} ยังไม่มีไฟล์หลักฐาน ถ้ามีไฟล์ให้เพิ่มด้วย expense_add_evidence ก่อน แล้วเรียก expense_prepare_step` +
  (documentKind === "substitute_receipt" ? " ขั้นนี้ต้องมีอย่างน้อย 1 ไฟล์" : " ถ้าขั้นนี้ไม่มีไฟล์ให้เรียก expense_prepare_step ได้เลย");

async function statusView({view,workflow,actor}) {
  const flow = await workflow.native(actor).workflowStatus({batch:view.batch});
  if (!flow) return {nextAction:"review_import",nextStep:"ตรวจข้อมูลบิลกับเจ้าของ แล้วสร้างร่างแรก"};
  return {...flow,nextStep:awaitsEvidence(view.batch,flow) ? noEvidenceMessage(flow.currentStep) : NEXT_MESSAGE[flow.nextAction]};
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
  const answer = async data => ({batchId:batch.id,evidenceByStep:evidenceByStep(view),...data,...(await statusView({view,workflow,actor})),workflowUrl:view.workflowUrl});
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
      const flow = await worker.workflowStatus({batch});
      if (awaitsEvidence(batch,flow)) return answer(result);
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

function importId(actor,parts) {
  const hex = createHash("sha256").update(JSON.stringify(["expense-mcp",actor.userId,...parts])).digest("hex");
  return [hex.slice(0,8),hex.slice(8,12),"4"+hex.slice(13,16),"8"+hex.slice(17,20),hex.slice(20,32)].join("-");
}

// Cancelling a workflow changes its transaction, not the batch that started it.
async function batchStatus({workflow,actor,batch}) {
  if (batch.state === "cancelled" || !batch.transactionNo) return batch.state;
  return (await workflow.native(actor).workflowStatus({batch})).workflowStatus;
}

async function expenseAssistant({actor,body,workflow,templates,profile,approver}) {
  const {action,batchId:id} = body;
  const active = async () => (await templates()).filter(t=>t.active!==false);
  const list = async () => (await active()).filter(allowed);
  if (action === "catalog") {
    const person = await profile();
    const all = await active();
    return {templates:all.filter(allowed).map(describeTemplate),
      // Named so the owner knows the list is not everything on the web. No id: these cannot start here.
      webOnlyTemplates:all.filter(t=>!allowed(t)).map(t=>({name:t.name,description:t.description || "",
        reason:touchesStock(t) ? "มีเอกสารเกี่ยวกับสต็อก ให้เริ่มบนหน้าเว็บ" : "MCP รายจ่ายยังไม่รองรับ ให้เริ่มบนหน้าเว็บ"})),
      nextStep:"แสดงรายการให้เจ้าของเลือกและรอคำตอบ แล้วนำเข้าบิลด้วย templateId ที่เจ้าของเลือก ห้ามเลือกแทน",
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
    // Once a workflow is cancelled the next id follows from its batch, so repeats and
    // simultaneous requests still meet in the same new batch.
    const {store} = workflow;
    let requestId = importId(actor,identity);
    let own = await store.findAssistantImport({actor,requestId});
    let restartedFrom;
    while (own) {
      const status = await batchStatus({workflow,actor,batch:own});
      if (status === "cancellation_pending") reject(409,"รายการเดิมยังยกเลิกไม่เสร็จ ยกเลิกให้สำเร็จบนหน้าเว็บก่อนนำเข้าใหม่");
      if (status !== "cancelled") break;
      restartedFrom = {batchId:own.id,transactionNo:own.transactionNo};
      requestId = importId(actor,[...identity,own.id]);
      own = await store.findAssistantImport({actor,requestId});
    }
    if (!own) for (const other of await store.findExpenseInvoices({actor,documentNo:identity[1]})) {
      if (await batchStatus({workflow,actor,batch:other}) === "cancelled") continue;
      return {existing:true,batchId:other.id,state:other.state,transactionNo:other.transactionNo,
        reviewUrl:"/line-workflow-review?batchId="+other.id,warning:"เลขบิลซ้ำ ตรวจผู้ขายและชุดเดิมก่อนดำเนินการ"};
    }
    const view = await workflow.importAssistant({actor,body:{requestId,templateId,extraction,files}}).catch(error=>{
      if (error.statusCode !== 409 || !own || own.state === "collecting") throw error;
      reject(409,`บิลนี้นำเข้าแล้วด้วยข้อมูลหรือไฟล์ที่ไม่ตรงกับครั้งนี้ ชุดเดิมคือ batchId ${own.id} ตรวจด้วย expense_status หากต้องเพิ่มไฟล์หรือเปลี่ยนขั้นของไฟล์ให้ใช้ expense_add_evidence`);
    });
    return {...summary(view),...(restartedFrom && {restartedFrom})};
  }
  const deciding = OWNER_ACTIONS.includes(action);
  if (!["status","draft","evidence","packet",...STEP_ACTIONS].includes(action) && !deciding || !/^[a-f0-9-]{36}$/.test(id)) reject(400,"คำสั่งไม่ถูกต้อง");
  if (deciding && !approver) reject(404,"ระบบยังไม่ได้เปิดการอนุมัติเอกสารผ่าน MCP");
  const owned = b => b.source === "assistant" && b.ownerUserId === actor.userId && allowed(b.templateSnapshot);
  if (action==="packet") {
    // Read from the store: lookup scans a LINE invoice that was never scanned, which is a write.
    let batch;
    try {
      batch = await workflow.store.getForActor(id,actor);
    } catch (error) {
      if (![403,404].includes(error.statusCode)) throw error;
    }
    // A 403 would make the client blame its key.
    if (!batch || !owned(batch)) reject(404,"ไม่พบรายการนี้ในรายการที่สร้างผ่านบัญชี MCP รายจ่าย จึงดาวน์โหลดชุดรวมเอกสารผ่าน MCP ไม่ได้");
    return {batchId:batch.id,...(await workflow.native(actor).readPacketPdf({batch}))};
  }
  const view = await lookup(id);
  const b = view.batch;
  if (!owned(b)) reject(403,"ไม่มีสิทธิ์");
  if (action==="status") return {...summary(view),...(await statusView({view,workflow,actor}))};
  if (action==="evidence") {
    const added = await workflow.addEvidence({id,actor,files:body.files});
    return {...summary(added),...(await statusView({view:added,workflow,actor}))};
  }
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
