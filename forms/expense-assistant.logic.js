"use strict";
const {createHash,timingSafeEqual} = require("node:crypto");
const {buildReviewedWorkflowContext,validateReviewedWorkflowContext,evidenceIdsForStep,evidenceKeyForStep,evidenceHeading} = require("./line-workflow-review.logic.js");
const {getDocumentTypeDefinition} = require("./workflow.logic.js");
const {paysRequester} = require("./expense-step.logic.js");
const {EVIDENCE_LABELS,getEvidenceRef} = require("./expense-request.logic.js");
const {isSet,attachments,isCompleteDocsTemplate,setTemplate,isCashTemplate,cleanInfo,setSummary,LOCKED,REF_ID,slipRef} = require("./expense-set.logic.js");
const {invoiceRecord,findDuplicates,describe} = require("./expense-duplicates.logic.js");
const {expenseRound} = require("./expense-round.logic.js");
const {findStock,findStockVendors} = require("./stock-lookup.logic.js");
const {ACTIONS,assertDocumentAccess} = require("./authorization.logic.js");

const expenseTemplate = t => /^(director|outsource)_expense_(cash|transfer)$/.test(t?.templateId) &&
  t.documentSteps?.[0]?.documentKind === "expense_request" &&
  t.documentSteps.every(s => s.receiptType !== "stock_purchase" &&
    ["expense_request","payment_voucher","substitute_receipt","cash_spend_declaration","payee_acknowledgement"].includes(s.documentKind));
function reject(statusCode,message,code) { throw Object.assign(new Error(message),{statusCode,...(code && {code})}); }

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

// What each step's document shows when it is created, for checking before its PDF exists.
function evidenceByStep({batch:b,files}) {
  const ofBills = isSet(b) ? attachments(b) : [];
  return b.templateSnapshot.documentSteps.map((s,i)=>({step:i+1,documentKind:s.documentKind,
    documentName:getDocumentTypeDefinition(s.documentKind)?.label || s.documentKind,
    files:[...ofBills.filter(f=>f.showOn===s.documentKind).map(f=>({name:f.name,attachmentNo:f.attachmentNo,billId:f.billId,heading:evidenceHeading("expense_request",f.evidenceKey)})),
      ...evidenceIdsForStep(b,s.stepId).filter(id=>!ofBills.some(f=>f.id===id)).map(id=>({name:files.find(f=>f.id===id)?.name,
      heading:evidenceHeading(s.documentKind,evidenceKeyForStep(b,id,s.documentKind))}))]}));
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
  prepare_set:"เตรียมเอกสารทั้งชุดด้วย expense_prepare_step แล้วส่ง PDF ทุกใบให้เจ้าของตรวจพร้อมกัน",
  close_set:"อนุมัติครบทั้งชุดแล้ว ถ้าชุดนี้โอนคืนไปแล้ว ห้ามโอนอีก ให้ใช้สลิปเดิมปิดชุดผ่าน expense_set_close พร้อม batchId ถ้ายังไม่โอน ให้โอนเงินให้ผู้ขอเบิกโดยใส่ Ref ID ในบันทึกช่วยจำ แล้วปิดชุดด้วยสลิปผ่าน expense_set_close",
  ask_owner_decision:"สลิปที่บันทึกไว้มีข้อมูลไม่ตรงกับใบเบิก ยังไม่ปิดชุด แสดง slip.mismatches ให้เจ้าของตัดสิน",
  complete_workflow:"ครบทุกขั้นแล้ว ปิด Workflow ได้เลยโดยไม่ต้องถามซ้ำ",
  ask_sync:"ถามเจ้าของว่าต้องการซิงก์ Google Sheet และ Google Drive หรือไม่ แล้วเรียกเฉพาะรายการที่เจ้าของตอบว่าต้องการ",
  open_web:"รายการนี้ดำเนินการต่อบนหน้าเว็บ",
  done:"เสร็จสิ้นทุกขั้นตอนแล้ว",
  none:"Workflow ถูกยกเลิก ไม่มีขั้นตอนถัดไป"
};
// These only prepare drafts. Accepting a possible repeat is the owner's decision, so it
// needs the same switch as an approval.
const SET_ACTIONS = ["set_round","set_create","set_update","set_save_bill","set_remove","set_move","set_arrange","set_status","set_duplicate","set_create_draft"];
const STEP_ACTIONS = ["prepare","pdf"];
const OWNER_ACTIONS = ["review","approve","revise","complete","sync_sheet","sync_drive"];
// These decide about a whole monthly set. Like the owner's actions they need the switch and
// a role that may approve.
const SET_DECISIONS = ["set_approve","set_pull_back","set_close","set_discard_slip"];
// The document team prepares and corrects drafts. The rest is for accounting and the owner,
// whatever the team's own program offers.
const purchases=require("./stock-purchase.logic.js");
const STOCK_ACTIONS = [...purchases.actions,"stock_lines","stock_find","stock_vendors","stock_propose","stock_register"];
const NOT_FOR_DOCS_TEAM = [...STOCK_ACTIONS,"approve","revise","complete","sync_sheet","sync_drive","set_duplicate",...SET_DECISIONS];
const SET_MESSAGE = {
  revise_step:"มีเอกสารในชุดที่ไม่ได้รับอนุมัติ แก้เอกสารเดิมด้วย expense_revise_step ถ้าต้องแก้บิลให้ดึงกลับด้วย expense_set_pull_back แล้วส่ง PDF ทั้งชุดใหม่",
  ask_owner_approval:"ส่ง PDF ทุกใบของชุดให้เจ้าของตรวจพร้อมกัน แล้วรออนุมัติครั้งเดียวด้วย expense_set_approve",
  retry_record:"ปิดชุดแล้ว แต่ยังลง Google Sheet หรือ Google Drive ไม่ครบ แจ้งทีมบัญชีพร้อมสาเหตุ ห้ามแจ้งว่าลงสำเร็จ แล้วเรียก expense_complete_workflow อีกครั้งเพื่อลงเฉพาะส่วนที่ขาด ไม่ต้องถามเจ้าของซ้ำ",
  done:"ปิดชุดและลง Google Sheet กับ Google Drive ของเดือนบัญชีแล้ว"
};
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
  return {...flow,nextStep:awaitsEvidence(view.batch,flow) ? noEvidenceMessage(flow.currentStep) : isSet(view.batch) && SET_MESSAGE[flow.nextAction] || NEXT_MESSAGE[flow.nextAction]};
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
  const slipOf = value => (({slip}) => slip && {slip})(setSummary(value));
  const answer = async data => {
    // A set's slip and documents may have changed since it was read.
    const now = isSet(batch) ? workflow.sets.view(await workflow.store.get(batch.id)) : view;
    return {batchId:batch.id,evidenceByStep:evidenceByStep(now),...(isSet(batch) && slipOf(now.batch)),...data,...(await statusView({view:now,workflow,actor})),workflowUrl:view.workflowUrl};
  };
  // Every document of the set with the one token that approves them together.
  const setReview = () => (owner || worker).reviewSet({batch});
  // Whether the account may approve is only known when the switch is on.
  // A closed monthly set goes into Google by itself. The set stays closed when that fails:
  // the reason is reported beside it and the status asks for another try.
  const recorded = async () => {
    if (!isSet(batch) || !(await worker.workflowStatus({batch})).completedAt) return {};
    try {
      return {record:await owner.recordSet({batch})};
    } catch (error) {
      return {record:{recorded:false,problems:[{message:error.statusCode ? error.message : "ลง Google Sheet และ Google Drive ไม่สำเร็จ"}]}};
    }
  };
  const reviewed = doc => (owner || worker).reviewDocument({batch,documentNo:doc.documentNo});

  if (action === "pdf") {
    if (!documentNo || typeof body.fileName !== "string" || !TOKEN.test(body.sha256)) reject(400,"ระบุ PDF ที่ต้องการ");
    return worker.readDocumentPdf({batch,documentNo,fileName:body.fileName,sha256:body.sha256,offset:body.offset});
  }
  if (SET_DECISIONS.includes(action)) {
    if (!batch.transactionNo) reject(409,"ชุดนี้ยังไม่ได้สร้างร่าง");
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (action === "set_approve") {
      if (body.confirmApproval !== true || !TOKEN.test(body.setReviewToken) || typeof body.netPayment !== "string")
        reject(400,"ต้องส่ง PDF ทุกใบของชุดให้เจ้าของตรวจและได้รับคำยืนยันก่อนอนุมัติ");
      return answer({approved:await owner.approveSet({batch,setReviewToken:body.setReviewToken,netPayment:body.netPayment})});
    }
    if (action === "set_pull_back") {
      if (!reason || reason.length > 1000) reject(400,"ระบุเหตุผลที่ดึงกลับ");
      if (body.confirmNotTransferred !== true) reject(400,"ยืนยันก่อนว่ายังไม่ได้โอนเงินของชุดนี้");
      return answer({pulledBack:await owner.pullBackSet({batch,reason})});
    }
    if (action === "set_discard_slip") {
      if (!reason || reason.length > 1000 || body.confirmOwnerDecision !== true) reject(400,"ต้องให้เจ้าของดูสลิปและตัดสินก่อน แล้วระบุเหตุผล");
      return answer(await owner.discardSlip({batch,reason}));
    }
    const {ownerDecision:decision,files} = body;
    if (decision !== undefined && (decision?.confirmOwnerDecision !== true || typeof decision.reason !== "string" || !decision.reason.trim() || decision.reason.length > 500))
      reject(400,"ต้องให้เจ้าของดูข้อมูลที่ไม่ตรงและตัดสินก่อน แล้วระบุเหตุผล");
    if (!Array.isArray(files) || files.length !== 1 || typeof files[0]?.dataBase64 !== "string") reject(400,"แนบสลิปครั้งละ 1 ไฟล์");
    for (const [name,label] of [["payeeName","ชื่อผู้รับเงินในสลิป"],["amount","ยอดโอน"],["transferDate","วันที่โอน"],["bankReference","เลขอ้างอิงของธนาคารในสลิป"]])
      if (typeof body[name] !== "string" || !body[name].trim() || body[name].length > 200) reject(400,`ระบุ${label}`);
    const closed = await owner.closeSet({batch,webSlips:await workflow.webSlips(),...(decision && {acceptance:{reason:decision.reason.trim()}}),
      slip:{refId:slipRef(body.refId),payeeName:body.payeeName.trim(),amount:body.amount,date:body.transferDate,reference:body.bankReference.trim(),
        name:typeof files[0].name === "string" ? files[0].name : "",bytes:Buffer.from(files[0].dataBase64,"base64")}});
    if (!closed.closed) return answer(closed);
    try {
      // Some workflows still have a step after the voucher.
      const flow = await worker.workflowStatus({batch});
      if (flow.nextAction === "complete_workflow") await owner.completeWorkflow({batch});
    } catch (error) {
      closed.continueError = error.statusCode ? error.message : "ปิดใบสำคัญจ่ายแล้ว แต่ปิด Workflow ไม่สำเร็จ อ่านสถานะแล้วทำต่อ";
      return answer(closed);
    }
    return answer({...closed,...await recorded()});
  }
  if (action === "prepare" && isSet(batch)) {
    if (!batch.transactionNo) reject(409,"ชุดนี้ยังไม่ได้สร้างร่าง ให้ใช้ expense_set_create_draft ก่อน");
    const flow = await worker.workflowStatus({batch});
    if (!flow.steps.some(s=>s.documentKind === "payment_voucher" && s.completed)) {
      if (body.changes) reject(400,"เอกสารของชุดหลายบิลมาจากบิล แก้ที่บิลหรือข้อมูลชุดก่อนเตรียม ถ้าเตรียมแล้วให้แก้ใบนั้นด้วย expense_revise_step");
      await worker.prepareSet({batch});
      return answer(await setReview());
    }
  }
  if (action === "prepare") {
    const doc = await worker.prepareStep({batch,changes:body.changes});
    return answer(doc ? {document:await reviewed(doc)} : {});
  }
  if (action === "review") return answer({document:await owner.reviewDocument({batch,documentNo})});
  if (action === "revise") {
    if (!documentNo || !TOKEN.test(reviewToken) || typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000)
      reject(400,"ระบุเอกสาร เหตุผล และข้อมูลที่เจ้าของให้แก้");
    const document = await owner.reviseStep({batch,documentNo,reviewToken,reason:body.reason.trim(),changes:body.changes});
    if (!isSet(batch)) return answer({document});
    const flow = await worker.workflowStatus({batch});
    if (flow.steps.some(s=>s.documentKind === "payment_voucher" && s.completed)) return answer({document});
    // The documents after it may repeat what was just changed.
    try {
      await worker.prepareSet({batch});
    } catch (error) {
      return answer({document,continueError:error.statusCode ? error.message : "แก้เอกสารแล้ว แต่เตรียมเอกสารที่เหลือไม่สำเร็จ อ่านสถานะแล้วทำต่อ"});
    }
    return answer(await setReview());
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
      return answer(result);
    }
    return answer({...result,...await recorded()});
  }
  if (action === "complete") {
    await owner.completeWorkflow({batch});
    return answer(await recorded());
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

const ID = /^[a-f0-9-]{36}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
// The set's bills and, once it has started, the same progress as any other workflow.
async function setAnswer({batch,workflow,actor,signing}) {
  const flow = await statusView({view:workflow.sets.view(batch),workflow,actor});
  const data = setSummary(batch);
  const request = flow.steps?.[0];
  const open = !request || ["draft","not_started"].includes(request.status);
  if (open && signing) {
    // The same check as at submission, so what is missing shows while bills are still added.
    const payload = {ownerUserId:batch.ownerUserId,requesterName:batch.set.requesterName,expenseSet:{setId:batch.id},
      signerNames:batch.set.reviewerName && batch.set.reviewerPosition ? {reviewer:{name:batch.set.reviewerName,position:batch.set.reviewerPosition}} : {}};
    try {
      data.warnings = [...data.warnings,...(await signing({documentKind:"expense_request",payload,inSet:true})).warnings];
    } catch (error) {
      if (error.code !== "SIGNING_SETTINGS_MISSING") throw error;
      data.submitErrors = [...data.submitErrors,...error.message.split("\n")];
    }
  }
  if (!open) delete data.submitErrors;
  const nextStep = !batch.transactionNo ? "เพิ่มบิลให้ครบ ตรวจ submitErrors และ warnings กับเจ้าของ แล้วสร้างร่างด้วย expense_set_create_draft"
    : open && data.submitErrors.length ? "แก้ submitErrors ให้ครบก่อน แล้วเรียก expense_prepare_step" : flow.nextStep;
  return {...data,...flow,billsLocked:!open,...(!open && {billsLockedReason:LOCKED}),
    ...(!batch.transactionNo && {nextAction:"edit_set"}),nextStep,workflowUrl:workflow.sets.view(batch).workflowUrl};
}
async function setAction({actor,approver,body,workflow,list,canRead,signing}) {
  const {action,batchId:id} = body;
  const {sets,store} = workflow;
  const answer = async (batch,more = {}) => ({...(await setAnswer({batch,workflow,actor,signing})),...more});
  if (action === "set_create") {
    const set = {...cleanInfo(body),accountingMonth:body.accountingMonth};
    if (!MONTH.test(set.accountingMonth || "")) reject(400,"ระบุเดือนบัญชีแบบ YYYY-MM");
    for (const [name,label] of [["title","ชื่อชุด"],["businessPurpose","จุดประสงค์รวมของรอบ"],["requesterName","ผู้ขอเบิก"]]) if (!set[name]) reject(400,`ระบุ${label}`);
    if (!(await list()).some(t=>t.templateId===body.templateId)) reject(400,"เลือก Workflow รายจ่ายที่เปิดใช้");
    // The same heading always means the same set, so a repeated call never makes two.
    const identity = ["set",body.templateId,set.accountingMonth,set.requesterName,set.title];
    let requestId = importId(actor,identity);
    let own = await store.findAssistantImport({actor,requestId});
    while (own) {
      const status = await batchStatus({workflow,actor,batch:own});
      if (status === "cancellation_pending") reject(409,"ชุดเดิมยังยกเลิกไม่เสร็จ ยกเลิกให้สำเร็จบนหน้าเว็บก่อนสร้างใหม่");
      if (status !== "cancelled") break;
      requestId = importId(actor,[...identity,own.id]);
      own = await store.findAssistantImport({actor,requestId});
    }
    return own ? answer(own,{existing:true}) : answer(await sets.create({actor,requestId,templateId:body.templateId,set}));
  }
  if (action === "set_round") {
    if (!MONTH.test(body.accountingMonth || "")) reject(400,"ระบุเดือนบัญชีแบบ YYYY-MM");
    return expenseRound({actor,workflow,signing,accountingMonth:body.accountingMonth});
  }
  if (!ID.test(id)) reject(400,"ระบุชุดที่ต้องการ");
  const batch = await store.getForActor(id,actor);
  if (batch.source !== "assistant" || batch.ownerUserId !== actor.userId || !isSet(batch)) reject(409,"รายการนี้ไม่ใช่ชุดหลายบิล ให้ใช้คำสั่งของบิลเดี่ยว");
  if (action === "set_status") {
    const {files = []} = body;
    if (!Array.isArray(files) || files.length > 300 || files.some(f=>typeof f?.name !== "string" || !TOKEN.test(f.sha256))) reject(400,"ตรวจรายชื่อไฟล์");
    const missing = files.filter(f=>!batch.evidenceHashes.includes(f.sha256)).map(f=>f.name);
    return answer(batch,files.length ? {filesChecked:files.length,filesSaved:files.length-missing.length,missingFiles:missing} : {});
  }
  if (action === "set_update") {
    const info = cleanInfo(body.info);
    if (!Object.keys(info).length) reject(400,"ระบุข้อมูลที่ต้องการแก้");
    for (const name of ["title","businessPurpose","requesterName"]) if (info[name] === "") reject(400,`${name} เว้นว่างไม่ได้`);
    return answer(await sets.edit({id,actor,canRead,change:{type:"info",info}}));
  }
  if (action === "set_save_bill") {
    const saved = await sets.saveBill({id,actor,canRead,billId:body.billId,bill:body.bill,files:body.files});
    return answer(saved.batch,saved.result);
  }
  if (action === "set_remove") {
    const {billId,fileIds} = body;
    if (typeof billId !== "string" || fileIds !== undefined && (!Array.isArray(fileIds) || !fileIds.length || fileIds.some(f=>typeof f !== "string"))) reject(400,"ระบุบิลหรือไฟล์ที่ต้องการลบ");
    return answer(await sets.edit({id,actor,canRead,change:fileIds ? {type:"removeFiles",billId,fileIds:[...new Set(fileIds)]} : {type:"removeBill",billId}}));
  }
  if (action === "set_arrange") {
    const {billOrder = [],evidenceOrder = [],moves = []} = body;
    const names = (list,empty) => Array.isArray(list) && (empty || list.length) && list.length <= 200 && list.every(x=>typeof x === "string");
    if (!names(billOrder,true) || ![evidenceOrder,moves].every(x=>Array.isArray(x) && x.length <= 200) || !billOrder.length && !evidenceOrder.length && !moves.length)
      reject(400,"ระบุลำดับบิล ลำดับไฟล์ หรือไฟล์ที่ต้องการย้าย");
    if (evidenceOrder.some(x=>typeof x?.billId !== "string" || !names(x.fileIds))) reject(400,"ระบุบิลและลำดับไฟล์ของบิล");
    if (moves.some(x=>!Number.isInteger(x?.step) || x.billId === undefined && x.fileIds === undefined ||
      x.billId !== undefined && typeof x.billId !== "string" || x.fileIds !== undefined && !names(x.fileIds))) reject(400,"ระบุบิลหรือไฟล์ และขั้นของเอกสารที่ให้แสดงไฟล์");
    return answer(await sets.edit({id,actor,canRead,change:{type:"arrange",billOrder,evidenceOrder,moves}}));
  }
  if (action === "set_move") {
    const {billIds,toBatchId} = body;
    if (!ID.test(toBatchId) || !Array.isArray(billIds) || !billIds.length || billIds.some(b=>typeof b !== "string")) reject(400,"ระบุบิลและชุดปลายทาง");
    const moved = await sets.move({id,toId:toBatchId,actor,canRead,billIds});
    return {from:await answer(moved.from),to:await answer(moved.to)};
  }
  if (action === "set_duplicate") {
    if (!approver) reject(404,"ระบบยังไม่ได้เปิดการบันทึกคำตัดสินของเจ้าของผ่าน MCP");
    const {billId,matchIds,reason} = body;
    if (body.confirmOwnerDecision !== true || !Array.isArray(matchIds) || typeof reason !== "string" || !reason.trim() || reason.length > 500)
      reject(400,"ต้องให้เจ้าของดูรายการเดิมและตัดสินก่อน แล้วระบุเหตุผล");
    return answer(await sets.edit({id,actor,canRead,change:{type:"duplicateDecision",billId,matchIds,reason:reason.trim(),at:new Date().toISOString()}}));
  }
  if (body.confirmManual !== true || batch.confirmedRevision === undefined && body.revision !== batch.revision) reject(409,"ชุดเปลี่ยนแล้ว อ่านสถานะล่าสุดก่อนสร้างร่าง");
  return answer(await sets.start({id,actor,expectedRevision:body.revision}));
}

async function expenseAssistant({actor,body,workflow,templates,profile,approver,sets=false,signing,team,stock}) {
  const {action} = body;
  if (team === "docs" && (NOT_FOR_DOCS_TEAM.includes(action) || body.duplicateDecision !== undefined))
    reject(403,"ทีมเอกสารเตรียมและแก้ร่างได้เท่านั้น การอนุมัติ ตีกลับ ดึงกลับ ปิดงาน และลง Google Sheet/Drive เป็นของทีมบัญชีหรือเจ้าของ ให้ส่งร่างให้ทีมบัญชีตรวจ","DOCS_TEAM_DENIED");
  if (action === "set_close" && sets && approver && body.batchId === undefined) {
    // Without its Ref ID nobody knows which set the slip pays, so nothing is closed or kept.
    const refId = slipRef(body.refId);
    if (!refId) reject(400,"สลิปไม่มี Ref ID ของชุด จึงยังไม่ปิดงาน ตรวจสลิปหรือระบุ batchId เพื่อให้เจ้าของตัดสิน","SLIP_WITHOUT_REF");
    let found;
    try {
      found = await workflow.store.findSetByRef({refId,actor});
    } catch (error) {
      if (![403,404].includes(error.statusCode)) throw error;
      reject(404,`ไม่พบชุด ${refId} จึงยังไม่ปิดงาน ตรวจ Ref ID ในสลิปอีกครั้ง`,"SLIP_WITHOUT_SET");
    }
    body = {...body,batchId:found.id};
  }
  // A set can be named by the Ref ID that is printed on its documents and bank slip.
  const byRef = sets && REF_ID.test(body.batchId || "");
  const id = byRef ? (await workflow.store.findSetByRef({refId:body.batchId,actor})).id : body.batchId;
  if (byRef) body = {...body,batchId:id};
  const allowed = t => expenseTemplate(t) || sets && isCompleteDocsTemplate(t);
  const canRead = record => {
    try {
      assertDocumentAccess(approver || actor,record,ACTIONS.DOCUMENT_READ);
      return true;
    } catch {
      return false;
    }
  };
  const active = async () => (await templates()).filter(t=>t.active!==false);
  const list = async () => (await active()).filter(allowed);
  if (action === "catalog") {
    const person = await profile();
    const all = await active();
    return {templates:all.filter(allowed).map(t=>({...describeTemplate(t),
      // The steps above are those of a single bill. A set of a cash template has fewer.
      ...(sets && isCashTemplate(t) && {setDocumentSteps:describeTemplate(setTemplate(t)).documentSteps})})),
      // Named so the owner knows the list is not everything on the web. No id: these cannot start here.
      webOnlyTemplates:all.filter(t=>!allowed(t)).map(t=>({name:t.name,description:t.description || "",
        reason:touchesStock(t) ? "มีเอกสารเกี่ยวกับสต็อก ให้เริ่มบนหน้าเว็บ" : "MCP รายจ่ายยังไม่รองรับ ให้เริ่มบนหน้าเว็บ"})),
      nextStep:"แสดงรายการให้เจ้าของเลือกและรอคำตอบ แล้วนำเข้าบิลด้วย templateId ที่เจ้าของเลือก ห้ามเลือกแทน",
      requesterName:[person?.firstName,person?.lastName].filter(Boolean).join(" "),requesterRole:person?.companyPositionLabel};
  }
  if (STOCK_ACTIONS.includes(action)) {
    if (!stock) reject(404,"ระบบยังไม่ได้เปิดงานซื้อสต๊อกผ่าน MCP");
    if(purchases.actions.includes(action)) return purchases.scope.run(true,()=>purchases.purchase({actor,approver,body,workflow,stock,templates}));
    if (["stock_propose","stock_register"].includes(action)) return require("./stock-register.logic.js").registerStock({body,stock,approver});
    if (action === "stock_vendors") return findStockVendors({...body,vendors:await stock.vendors()});
    const [products,stockSkus,categories,shops] = await Promise.all([stock.products(),stock.stockSkus(),stock.categories(),stock.shops()]);
    if(action==="stock_lines") return require("./stock-lines.logic.js").stockLines({products,stockSkus,items:body.items});
    return findStock({items:body.items,limit:body.limit,products,stockSkus,categories,shops});
  }
  const lookup = id => workflow.api({actor,id,method:"GET"});
  if (SET_ACTIONS.includes(action)) {
    if (!sets) reject(404,"ระบบยังไม่ได้เปิดชุดหลายบิลผ่าน MCP");
    return setAction({actor,approver,body,workflow,list,canRead,signing});
  }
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
    const decision = body.duplicateDecision;
    if (decision !== undefined) {
      if (!approver) reject(404,"ระบบยังไม่ได้เปิดการบันทึกคำตัดสินของเจ้าของผ่าน MCP");
      if (decision?.confirmOwnerDecision !== true || !Array.isArray(decision.matchIds) || !decision.matchIds.length || typeof decision.reason !== "string" || !decision.reason.trim() || decision.reason.length > 500)
        reject(400,"ต้องให้เจ้าของดูรายการเดิมและตัดสินก่อน แล้วระบุเหตุผล");
      identity.push("allowed",...[...new Set(decision.matchIds.map(String))].sort());
    }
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
    if (!own) {
      const target = invoiceRecord({id:requestId,ownerUserId:actor.userId,extractedContext:extraction});
      const matches = [];
      for (const r of findDuplicates(target,await workflow.duplicateRecords())) {
        if (decision?.matchIds.includes(r.id)) continue;
        const batch = r.batchId && r.ownerUserId === actor.userId && await store.get(r.batchId);
        if (batch && await batchStatus({workflow,actor,batch}) === "cancelled") continue;
        matches.push({...describe(r,canRead),...(batch && {batchId:batch.id,state:batch.state,...(!isSet(batch) && {reviewUrl:"/line-workflow-review?batchId="+batch.id})})});
      }
      if (matches.length) {
        const first = matches.find(m=>m.batchId && m.state) || matches[0];
        return {existing:true,...first,duplicates:matches,
          warning:"บิลนี้อาจเคยเบิกแล้ว ยังไม่ได้นำเข้า แสดงรายการเดิมให้เจ้าของดูและรอคำตัดสินก่อน"};
      }
    }
    const view = await workflow.importAssistant({actor,body:{requestId,templateId,extraction,files},
      ...(decision && {duplicateDecision:{matchIds:decision.matchIds,reason:decision.reason.trim(),decidedAt:new Date().toISOString()}})}).catch(error=>{
      if (error.statusCode !== 409 || !own || own.state === "collecting") throw error;
      reject(409,`บิลนี้นำเข้าแล้วด้วยข้อมูลหรือไฟล์ที่ไม่ตรงกับครั้งนี้ ชุดเดิมคือ batchId ${own.id} ตรวจด้วย expense_status หากต้องเพิ่มไฟล์หรือเปลี่ยนขั้นของไฟล์ให้ใช้ expense_add_evidence`);
    });
    return {...summary(view),...(restartedFrom && {restartedFrom})};
  }
  const deciding = OWNER_ACTIONS.includes(action) || sets && SET_DECISIONS.includes(action);
  if (!["status","draft","evidence","packet",...STEP_ACTIONS].includes(action) && !deciding || !ID.test(id)) reject(400,"คำสั่งไม่ถูกต้อง");
  if (deciding && !approver) reject(404,"ระบบยังไม่ได้เปิดการอนุมัติเอกสารผ่าน MCP");
  if(stock && team!=="docs" && action==="pdf"){
    const b=await workflow.store.getForActor(id,actor);
    if(b.stock) return stepAction({actor,approver,body,view:{batch:b},workflow});
  }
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
    if(batch?.stock && stock && team!=="docs" && batch.ownerUserId===actor.userId){
      const native=workflow.native(actor);
      await native.checkPurchasePacket(batch);
      return {batchId:batch.id,refId:batch.stock.refId,...await native.readPacketPdf({batch,offset:body.offset})};
    }
    if (!batch || !owned(batch)) reject(404,"ไม่พบรายการนี้ในรายการที่สร้างผ่านบัญชี MCP รายจ่าย จึงดาวน์โหลดชุดรวมเอกสารผ่าน MCP ไม่ได้");
    return {batchId:batch.id,...(await workflow.native(actor).readPacketPdf({batch,offset:body.offset}))};
  }
  const stored = sets && await workflow.store.getForActor(id,actor);
  if (stored && isSet(stored)) {
    if (!owned(stored)) reject(403,"ไม่มีสิทธิ์");
    if (action==="status") return setAnswer({batch:stored,workflow,actor,signing});
    if (action==="evidence") return setAnswer({batch:(await workflow.addEvidence({id,actor,files:body.files})).batch,workflow,actor,signing});
    if (action==="draft") reject(409,"ชุดหลายบิลให้สร้างร่างด้วย expense_set_create_draft");
    let batch = stored;
    if (action==="prepare" && batch.transactionNo) {
      const flow = await workflow.native(actor).workflowStatus({batch});
      // Another copy of a bill may have appeared since it was saved.
      if (flow.steps[0].status === "draft" && flow.workflowStatus === "in_progress") batch = await workflow.sets.edit({id,actor,canRead,change:{type:"info",info:{}}});
    }
    return stepAction({actor,approver,body,view:workflow.sets.view(batch),workflow});
  }
  if (SET_DECISIONS.includes(action)) reject(409,"รายการนี้ไม่ใช่ชุดหลายบิล ให้ใช้คำสั่งของบิลเดี่ยว");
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
