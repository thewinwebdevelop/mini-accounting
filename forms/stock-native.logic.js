"use strict";
const path=require("node:path");
const fs=require("node:fs/promises");
const logic=require("./local-server.logic.js");
const {fail}=require("./stock-lines.logic.js");
const {ACTIONS,assertDocumentAccess}=require("./authorization.logic.js");

function proofFields(proofs,total,actor){
  const date=proofs.map(p=>p.date).sort().at(-1);
  return {paymentDate:date,transferProof:{amount:total,date,reference:proofs.map(p=>p.reference).join(", "),
    addedAt:new Date().toISOString(),addedBy:actor,transfers:proofs}};
}
function stockFields(batch,step,data){
  const {stock:s}=batch;
  if(step.documentKind==="goods_receipt"){
    data.documentDate=data.receivedDate=s.received.receivedDate;
  }
  if(step.documentKind==="payment_voucher"){
    data.expenseVendorName=data.payeeName;
    data.payeeName=s.payee;
    data.vendorSnapshot={name:s.payee};
    data.documentDate=s.paid.map(p=>p.date).sort().at(-1)||s.orderDate;
  }
  if(step.documentKind==="expense_request") data.businessPurpose+=" · อ้างอิงใบรับรองแทนใบเสร็จ "+s.refId;
  if(step.documentKind==="substitute_receipt"&&s.merchant.length) data.paymentReference=s.merchant.map(p=>p.holder+" "+p.date+" "+p.reference).join(", ");
  return data;
}
function purchaseServices({actor,rootDir,perBatch,progress,assertOpen,nextNumber,createStep,loadTarget,submitStep,
  refreshProgress,reviewView,hasFormPdf,authorizeApproval,change,auditName}){
  return {
    async checkPurchasePacket(batch){
      const state=await progress(batch);
      assertOpen(state);
      if(!state.tx.completedAt || !state.tx.packet?.complete) fail(state.view.packetProblem||"ชุดรวมยังไม่สมบูรณ์");
      const missing=await logic.missingWorkflowFiles(rootDir,batch.transactionNo);
      if(missing.length) fail("ไฟล์หาย "+missing.join(", "));
      const {absolutePath}=await logic.getWorkflowTransactionFile({rootDir,transactionNo:batch.transactionNo,
        section:"pdf",fileName:logic.WORKFLOW_PACKET_PDF_FILE_NAME});
      const files=require("./stored-files.logic.js");
      if((await files.fileDigest(absolutePath)).sha256!==state.tx.packet.sha256) fail("ชุดรวมเปลี่ยนหรือเปิดไม่ได้ ให้รีเฟรชและตรวจไฟล์");
      const expected=new Set([...batch.evidenceHashes,...(batch.stockPaymentHashes||[])]);
      for(const doc of state.tx.childDocuments){
        for(const file of doc.rawFiles||[]){
          const digest=await files.fileDigest(file.absolutePath||path.join(rootDir,doc.folderPath,"raw",file.name));
          if(!expected.delete(digest.sha256)) fail("ไฟล์ประกอบเปลี่ยน "+file.name);
        }
      }
      if(expected.size) fail("มีไฟล์ประกอบไม่ครบ อย่าส่งชุดนี้");
    },
    preparePurchase(batch,onlyReceipt=false){
      return perBatch(batch,async()=>{
        const state=await progress(batch);
        assertOpen(state);
        assertDocumentAccess(actor,state.tx,ACTIONS.DOCUMENT_EDIT);
        const documents=[];
        for(const step of batch.templateSnapshot.documentSteps){
          const kind=step.documentKind;
          if(onlyReceipt && kind!=="goods_receipt" || kind==="goods_receipt"&&!batch.stock.received) continue;
          let no=state.steps.find(d=>d.stepId===step.stepId).documentNo;
          if(!no){
            const number=await nextNumber(kind,batch.confirmedContext.invoice.accountingMonth,"line:"+batch.jobId+":"+step.stepId+":number");
            no=(await createStep({batch,step,context:batch.confirmedContext,number})).documentNo;
          }
          let target=await loadTarget(batch,kind,no);
          if(target.status==="draft"){
            assertDocumentAccess(actor,target.payload,ACTIONS.DOCUMENT_SUBMIT);
            await submitStep(kind,no);
            target=await loadTarget(batch,kind,no);
          }
          if(!["submitted","pending_approval"].includes(target.status)||!hasFormPdf(target.pdfs)||target.amount!==batch.stock.total)
            fail("ตรวจสถานะ PDF และยอด "+no);
          documents.push({...reviewView(target,state),step:documents.length+1,canApprove:false});
        }
        await refreshProgress(batch);
        return documents;
      });
    },
    payPurchase(batch,step,proofs,files){
      return perBatch(batch,async()=>{
        const state=await progress(batch);
        assertOpen(state);
        const kind=step.documentKind,no=step.documentNo;
        const target=await loadTarget(batch,kind,no);
        assertDocumentAccess(actor,target.payload,ACTIONS.DOCUMENT_COMPLETE);
        if(state.current?.documentNo!==no||target.status!=="approved"||target.amount!==batch.stock.total) fail("ตรวจใบสำคัญจ่าย");
        const raw=path.join(rootDir,target.payload.folderPath,"raw");
        await fs.mkdir(raw,{recursive:true});
        const extra=[];
        for(const f of files){
          const storedName="stock-"+f.hash+"."+({"image/jpeg":"jpg","image/png":"png","application/pdf":"pdf"}[f.contentType]);
          await fs.writeFile(path.join(raw,storedName),f.bytes);
          extra.push({evidenceKey:"transferSlip",storedName,originalName:f.name,type:f.contentType,size:f.bytes.length});
        }
        const payment={...proofFields(proofs,target.amount,auditName()),documentDate:proofs.map(p=>p.date).sort().at(-1),
          evidenceFiles:{...target.payload.evidenceFiles,transferSlip:extra},rawFiles:[...(target.payload.rawFiles||[]),...extra.map(f=>f.storedName)]};
        await change(kind,no,()=>logic.completeWorkflowDocument({rootDir,documentKind:kind,documentNo:no,completedBy:auditName(),stockPayment:payment}));
        await refreshProgress(batch);
      });
    },
    async preflightPurchase(documents){
      for(const doc of documents) if(!await authorizeApproval(actor,doc.documentKind)) fail("ตั้งผู้อนุมัติก่อน "+doc.documentKind);
    }
  };
}
module.exports={purchaseServices,stockFields,proofFields};
