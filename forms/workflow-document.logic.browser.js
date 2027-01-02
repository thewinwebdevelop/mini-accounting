window.addEventListener("DOMContentLoaded", () => {
  const initialize = () => {
  const logic = window.WorkflowDocumentLogic;
  const workflowLogic = window.WorkflowLogic;
  const lifecycleLogic = window.DocumentLifecycleLogic;
  const stockLineLogic = window.StockLineLogic || {
    isUsableStockSku: stockSku => String(stockSku?.status || "") !== "inactive",
    stockSkuLabel: stockSku => [stockSku?.sku, stockSku?.productName].filter(Boolean).join(" - ") || `Stock SKU ${stockSku?.id || ""}`,
  };
  const query = new URLSearchParams(location.search);

  const state = {
    documentKind: query.get("documentKind") || "",
    documentNo: query.get("documentNo") || "",
    transactionNo: query.get("transactionNo") || "",
    workflowTemplateId: query.get("workflowTemplateId") || "",
    workflowStepId: query.get("workflowStepId") || "",
    status: "draft",
    stockSkus: [],
    existingEvidenceFiles: [],
    receivesStock: false,
    stockReceipt: null,
  };

  const form = document.querySelector("#workflowDocumentForm");
  const statusBox = document.querySelector("#workflowDocumentStatus");
  const receivedDateField = document.querySelector("#receivedDateField");
  const receiverFields = [...(document.querySelectorAll?.("[data-receiver-field]") || [])];
  const signersPanel = document.querySelector("#documentSigners");
  const signers = state.documentKind === "payment_voucher" && signersPanel ? window.DocumentSigners?.mount(signersPanel, "payer") : null;
  const goodsReceiptNotice = document.querySelector("#goodsReceiptNotice");
  const stockCostOption = document.querySelector("#stockCostOption");
  const stockCostPayee = document.querySelector("#stockCostPayee");
  const stockCostEvidence = document.querySelector("#stockCostEvidence");
  const stockCostVoucherPdf = document.querySelector("#stockCostVoucherPdf");
  const stockCostSettlement = form.elements.stockCostSettlement;
  const lineItems = document.querySelector("#lineItems");
  const lineTemplate = document.querySelector("#lineTemplate");
  const addLineButton = document.querySelector("#addLine");
  const saveButton = document.querySelector("#saveWorkflowDocument");
  const submitButton = document.querySelector("#submitWorkflowDocument");
  const approveButton = document.querySelector("#approveWorkflowDocument");
  const completeButton = document.querySelector("#completeWorkflowDocument");
  const documentStatusPreview = document.querySelector("#documentStatusPreview");
  const documentNoPreview = document.querySelector("#documentNoPreview");
  const lineCountPreview = document.querySelector("#lineCountPreview");
  const totalAmountPreview = document.querySelector("#totalAmountPreview");
  const amountBeforeVatPreview = document.querySelector("#amountBeforeVatPreview");
  const vatAmountPreview = document.querySelector("#vatAmountPreview");
  const withholdingTaxPreview = document.querySelector("#withholdingTaxPreview");
  const netPaymentPreview = document.querySelector("#netPaymentPreview");
  const reviewModal = window.WorkflowReviewModal?.create({
    dialog: document.querySelector("#workflowReviewDialog"),
    title: document.querySelector("#workflowReviewDialogTitle"),
    content: document.querySelector("#workflowReviewContent"),
    reasonField: document.querySelector("#workflowReviewReasonField"),
    reasonInput: document.querySelector("#workflowReviewReason"),
    reasonError: document.querySelector("#workflowReviewReasonError"),
    confirm: document.querySelector("#workflowReviewConfirm"),
    reject: document.querySelector("#workflowReviewReject"),
    cancel: document.querySelector("#workflowReviewCancel"),
  });
  const pageTitle = document.querySelector("#pageTitle");
  const documentListLink = document.querySelector("#workflowDocumentListLink");
  const mutationButtons = [saveButton, submitButton, approveButton, completeButton].filter(Boolean);
  const vendorPresetSelect = document.querySelector("#vendorPresetSelect");
  const saveVendorPresetCheckbox = document.querySelector("#saveVendorPreset");
  const vendorPicker = window.SharedVendorPicker?.create({
    form,
    select: vendorPresetSelect,
    checkbox: saveVendorPresetCheckbox,
    mapping: { name: ["payeeName"], taxId: ["payeeTaxId"], address: ["payeeAddress"], bankName: ["paymentBankName", "bankName"], accountNo: ["paymentAccountNo", "accountNo"], defaultBusinessPurpose: ["businessPurpose"] },
    onError: (error) => setStatus(error.message || "โหลดรายชื่อผู้ขายไม่สำเร็จ", "error"),
    onChange: (vendor) => {
      if (vendor || !stockCostSettlement) return;
      form.elements.payeeTaxId.value = "";
      form.elements.payeeAddress.value = "";
    },
  });
  let mutationInFlight = false;
  let formDirty = false;
  const implementedActions = new Set(["submit", "approve", "complete"]);

  function todayInputValue() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function currentMonthValue() {
    return todayInputValue().slice(0, 7);
  }

  function toNumber(value) {
    const parsed = Number(String(value ?? "").replace(/,/g, ""));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function money(value) {
    return toNumber(value).toLocaleString("th-TH", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  function setStatus(message, kind = "") {
    statusBox.setAttribute("role", kind === "error" ? "alert" : "status");
    statusBox.className = `status-box active ${kind}`;
    statusBox.textContent = message;
    if (kind === "error") statusBox.scrollIntoView?.({ block: "nearest" });
  }

  function clearStatus() {
    statusBox.className = "status-box";
    statusBox.textContent = "";
  }

  async function api(route, options = {}) {
    const response = await fetch(route, { ...options, cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "บันทึกข้อมูลไม่สำเร็จ");
    return result;
  }

  function applyDocumentKindLabel() {
    const definition = workflowLogic?.getDocumentTypeDefinition?.(state.documentKind);
    if (definition?.label && pageTitle) pageTitle.textContent = definition.label;
  }

  function applyDocumentListLink() {
    if (logic?.LIGHTWEIGHT_DOCUMENT_KINDS?.includes(state.documentKind)) {
      documentListLink?.setAttribute("href", `/workflow-documents?documentKind=${encodeURIComponent(state.documentKind)}`);
    }
  }

  function updateLineSummary(row) {
    const index = [...lineItems.querySelectorAll(".line-item")].indexOf(row) + 1;
    const description = row.querySelector('input[name="description"]')?.value.trim() || "ยังไม่ได้กรอก";
    const title = row.querySelector("[data-line-title]");
    const total = row.querySelector("[data-line-total]");
    const summary = row.querySelector("[data-line-tax-summary]");
    const line = collectLineRow(row);
    const rated = ["exclusive", "inclusive"].includes(line.vatMode);
    row.querySelector("[data-vat-rate]").hidden = !rated;
    row.querySelector("[data-vat-manual]").hidden = line.vatMode !== "manual";
    row.querySelector("[data-unit-cost-label]").textContent = line.vatMode === "inclusive"
      ? "ราคา/หน่วยรวม VAT *"
      : ["exclusive", "manual"].includes(line.vatMode) ? "ราคา/หน่วยก่อน VAT *" : "ราคา/หน่วย *";
    if (title) title.textContent = `รายการ ${index} - ${description}`;
    try {
      const amounts = calculatePreviewTotals(hasLineContent(line) ? [line] : []);
      if (total) total.textContent = `${money(amounts.grossAmount)} บาท`;
      summary.textContent = `ก่อน VAT ${vatMoney(amounts.amountBeforeVat)} · VAT ${vatMoney(amounts.vatAmount)} · หัก ณ ที่จ่าย ${money(amounts.withholdingTax)} · สุทธิ ${money(amounts.netPayment)} บาท`;
    } catch {
      if (total) total.textContent = "ตรวจสอบจำนวนเงิน";
      summary.textContent = "ตรวจสอบจำนวน ราคา และข้อมูลภาษีของรายการ";
    }
  }

  function updateLineSummaries() {
    lineItems.querySelectorAll(".line-item").forEach(updateLineSummary);
  }

  function renderStockSkuOptions(select, selectedId = "") {
    if (!select) return;
    const makeOption = (label, value) => {
      const option = document.createElement("option");
      option.textContent = label;
      option.value = String(value ?? "");
      return option;
    };
    const options = [makeOption("เลือก Stock SKU", "")];
    state.stockSkus.filter(stockLineLogic.isUsableStockSku).forEach((stockSku) => {
      const option = makeOption(stockLineLogic.stockSkuLabel(stockSku), stockSku.id);
      option.dataset.sku = stockSku.sku || "";
      option.dataset.description = stockLineLogic.stockSkuLabel(stockSku);
      option.dataset.unitCost = stockSku.defaultUnitCost || "";
      options.push(option);
    });
    select.replaceChildren(...options);
    select.value = selectedId || "";
    window.SearchableSelect?.enhance(select);
  }

  function refreshStockSkuOptions() {
    lineItems.querySelectorAll(".line-item").forEach((row) => {
      const select = row.querySelector('[name="stockSkuId"]');
      const selectedId = row.dataset.stockSkuId || select?.value || "";
      renderStockSkuOptions(select, selectedId);
      applyStockLineMode(row);
    });
  }

  function applyStockLineMode(row) {
    const checkbox = row.querySelector('[name="isStockItem"]');
    const field = row.querySelector("[data-stock-sku-field]");
    const select = row.querySelector('[name="stockSkuId"]');
    const enabled = !!checkbox?.checked;
    if (field) field.hidden = !enabled;
    if (select) {
      select.required = enabled;
      if (!enabled) select.value = "";
    }
    row.dataset.stockSkuId = enabled ? (select?.value || "") : "";
  }

  function addLine(initial = {}) {
    const fragment = lineTemplate.content.cloneNode(true);
    const row = fragment.querySelector(".line-item");
    row.querySelector('input[name="description"]').value = initial.description || "";
    row.querySelector('input[name="quantity"]').value = initial.quantity || "";
    row.querySelector('input[name="unitCost"]').value = initial.unitCost || "";
    const stockCheckbox = row.querySelector('[name="isStockItem"]');
    const stockSelect = row.querySelector('[name="stockSkuId"]');
    renderStockSkuOptions(stockSelect, initial.stockSkuId || "");
    stockCheckbox.checked = !!initial.stockSkuId;
    row.dataset.stockSkuId = initial.stockSkuId || "";
    row.querySelector('[name="vatMode"]').value = initial.vatMode || "unspecified";
    row.querySelector('[name="vatRate"]').value = initial.vatRate ?? "7";
    row.querySelector('[name="vatAmount"]').value = initial.vatAmount ?? "";
    row.querySelector('[name="withholdingTax"]').value = initial.withholdingTax ?? "";
    stockCheckbox.addEventListener("change", () => {
      applyStockLineMode(row);
      updatePreview();
    });
    stockSelect.addEventListener("change", () => {
      const selected = stockSelect.selectedOptions[0];
      row.dataset.stockSkuId = stockSelect.value || "";
      if (selected?.dataset.description) {
        row.querySelector('input[name="description"]').value = selected.dataset.description;
      }
      if (selected?.dataset.unitCost && !row.querySelector('input[name="unitCost"]').value) {
        row.querySelector('input[name="unitCost"]').value = selected.dataset.unitCost;
      }
      updatePreview();
    });
    applyStockLineMode(row);
    row.addEventListener("input", updatePreview);
    row.addEventListener("change", updatePreview);
    row.querySelector("[data-remove-line]").addEventListener("click", () => {
      if (lineItems.children.length === 1) {
        row.querySelectorAll("input").forEach((field) => { field.value = ""; });
        row.querySelector('[name="vatMode"]').value = "unspecified";
        row.querySelector('[name="vatRate"]').value = "7";
        row.dataset.stockSkuId = "";
        row.querySelector('[name="isStockItem"]').checked = false;
        row.querySelector('[name="stockSkuId"]').value = "";
        applyStockLineMode(row);
      } else {
        row.remove();
      }
      onFormEdit();
    });
    lineItems.appendChild(fragment);
    updateLineSummary(row);
  }

  function collectLineRow(row) {
    const vatMode = row.querySelector('[name="vatMode"]').value;
    return {
      description: row.querySelector('input[name="description"]').value,
      quantity: row.querySelector('input[name="quantity"]').value,
      unitCost: row.querySelector('input[name="unitCost"]').value,
      stockSkuId: row.dataset.stockSkuId || "",
      vatMode,
      vatRate: ["exclusive", "inclusive"].includes(vatMode) ? row.querySelector('[name="vatRate"]').value : null,
      vatAmount: vatMode === "manual" ? row.querySelector('[name="vatAmount"]').value : null,
      withholdingTax: row.querySelector('[name="withholdingTax"]').value,
    };
  }

  function hasLineContent(line) {
    return line.description || line.quantity || line.unitCost || line.stockSkuId || line.vatMode !== "unspecified" || line.withholdingTax;
  }

  function collectLines() {
    return [...lineItems.querySelectorAll(".line-item")].map(collectLineRow).filter(hasLineContent);
  }

  function isStockCostSettlement() {
    return state.documentKind === "payment_voucher" && stockCostSettlement?.checked === true;
  }

  function evidenceInputs() {
    const names = ["evidence_evidence"];
    if (isStockCostSettlement()) names.push("evidence_costSummary", "evidence_transferSlip", "evidence_signedVoucher");
    return names.map((name) => form.querySelector(`[name="${name}"]`)).filter(Boolean);
  }

  function appendUploads(formData) {
    for (const input of evidenceInputs()) {
      for (const file of input.files || []) formData.append(input.name || input.getAttribute("name"), file, file.name);
    }
  }

  function clearSubmittedUploads() {
    for (const input of evidenceInputs()) {
      input.value = "";
      if (Array.isArray(input.files)) input.files = [];
    }
  }

  function updateStockCostFields() {
    if (!stockCostOption) return;
    const enabled = isStockCostSettlement();
    stockCostOption.hidden = state.documentKind !== "payment_voucher";
    stockCostSettlement.disabled = mutationInFlight || state.stockCostSaved || state.status === "completed";
    stockCostPayee.hidden = !enabled;
    stockCostEvidence.hidden = !enabled;
    for (const name of ["payeeTaxId", "payeeAddress", "paymentDate"]) {
      form.elements[name].disabled = !enabled || state.status === "completed";
    }
    stockCostVoucherPdf.hidden = !enabled || state.status !== "approved" || !state.documentNo || !state.savedPaymentDate || formDirty;
    if (!stockCostVoucherPdf.hidden) {
      stockCostVoucherPdf.href = `/workflow-documents/payment_voucher/${encodeURIComponent(state.documentNo)}/pdf/01_payment_voucher.pdf`;
    }
  }

  function updateGoodsReceiptFields() {
    if (!receivedDateField) return;
    const isGoodsReceipt = state.documentKind === "goods_receipt";
    const isAcknowledgement = state.documentKind === "payee_acknowledgement";
    receivedDateField.hidden = !isGoodsReceipt && !isAcknowledgement;
    if (isAcknowledgement) receivedDateField.querySelector("label").textContent = "วันที่รับเงินจริง";
    receiverFields.forEach((field) => { field.hidden = !isGoodsReceipt; });
    if (signersPanel) signersPanel.hidden = !signers;
    form.elements.receivedDate.disabled = state.status === "completed";
    goodsReceiptNotice.hidden = !isGoodsReceipt || !(state.stockReceipt || state.receivesStock);
    goodsReceiptNotice.textContent = state.stockReceipt
      ? `รับสินค้าเข้าคลังแล้ว ${state.stockReceipt.movementIds.length} รายการ วันที่รับ ${state.stockReceipt.receivedDate}`
      : "กรอกจำนวนที่ได้รับจริงและเลือก Stock SKU ทุกรายการ ระบบเพิ่มสต๊อกทันทีเมื่ออนุมัติใบรับของนี้ โดยใช้ยอดที่จ่ายรวม VAT เป็นต้นทุน";
  }

  // Which document adds the stock is written on the workflow transaction.
  async function loadStockReceivingRule() {
    if (state.documentKind !== "goods_receipt" || !state.transactionNo || !workflowLogic?.stockReceivingStep) return;
    const transaction = await api(`/api/workflow-transactions/${encodeURIComponent(state.transactionNo)}`);
    state.receivesStock = !!workflowLogic.stockReceivingStep(transaction);
    updateGoodsReceiptFields();
  }

  const savedFileName = (file) => typeof file === "string" ? file : (file?.storedName || file?.name || "");
  const savedRemovals = window.FilePicker.createSavedRemovals({
    isBusy: () => mutationInFlight,
    canRemove: () => state.status === "draft" && !!state.documentNo,
    onChange: () => { renderExistingEvidenceFiles(state.existingEvidenceFiles); onFormEdit(); },
  });

  function renderExistingEvidenceFiles(files = []) {
    const container = document.querySelector("#existingEvidenceFiles");
    const list = container?.querySelector("[data-existing-evidence-list]");
    if (!container || !list) return;
    list.replaceChildren();
    const entries = Array.isArray(files) ? files : [];
    if (!entries.length) {
      container.hidden = true;
      return;
    }
    entries.forEach((file) => {
      const name = typeof file === "string" ? file : (file?.name || file?.path || "ไฟล์แนบ");
      const url = typeof file === "object" ? file?.url : "";
      const item = document.createElement("li");
      if (url) {
        const link = document.createElement("a");
        link.href = url;
        link.target = "_blank";
        link.rel = "noreferrer";
        link.textContent = name;
        item.appendChild(link);
      } else {
        item.textContent = name;
      }
      const removal = document.createElement("span");
      removal.innerHTML = savedRemovals.buttonHtml(savedFileName(file));
      item.appendChild(removal);
      list.appendChild(item);
    });
    container.hidden = false;
  }

  function collectPayload() {
    return {
      documentKind: state.documentKind,
      documentNo: state.documentNo,
      accountingMonth: form.elements.accountingMonth.value,
      documentDate: form.elements.documentDate.value,
      title: form.elements.title.value,
      requesterName: form.elements.requesterName.value,
      requesterRole: form.elements.requesterRole?.value || "",
      ...(signers ? { signerNames: signers.collect() } : {}),
      payeeName: form.elements.payeeName.value,
      vendorId: form.dataset.vendorId || "",
      ...(isStockCostSettlement() ? {
        stockCostSettlement: true,
        payeeTaxId: form.elements.payeeTaxId.value,
        payeeAddress: form.elements.payeeAddress.value,
        paymentDate: form.elements.paymentDate.value,
      } : {}),
      ...(["goods_receipt", "payee_acknowledgement"].includes(state.documentKind) ? { receivedDate: form.elements.receivedDate?.value || "" } : {}),
      ...(state.documentKind === "goods_receipt" ? {
        receiverName: form.elements.receiverName?.value || "",
        receiverPosition: form.elements.receiverPosition?.value || "",
      } : {}),
      vendorSnapshot: (() => { try { return JSON.parse(form.dataset.vendorSnapshot || "null") || undefined; } catch { return undefined; } })(),
      businessPurpose: form.elements.businessPurpose.value,
      transactionNo: state.transactionNo,
      workflowTemplateId: state.workflowTemplateId,
      workflowStepId: state.workflowStepId,
      lines: collectLines(),
    };
  }

  function setDocumentState(status) {
    const supportsLifecycle = lifecycleLogic?.DOCUMENT_KINDS?.includes(state.documentKind);
    state.status = supportsLifecycle ? lifecycleLogic.normalizeDocumentStatus(state.documentKind, status || "draft") : (status || "draft");
    documentStatusPreview.textContent = lifecycleLogic?.DOCUMENT_STATUS_LABELS?.[state.status] || state.status;
    documentNoPreview.textContent = state.documentNo || "-";
    saveButton.hidden = state.status === "completed";
    const actions = supportsLifecycle && state.documentNo
      ? lifecycleLogic.availableDocumentActions(state.documentKind, state.status).filter((action) => implementedActions.has(action))
      : [];
    submitButton.hidden = !actions.includes("submit");
    approveButton.hidden = !actions.includes("approve");
    completeButton.hidden = !actions.includes("complete");
    form.elements.documentKind.value = state.documentKind;
    form.elements.documentNo.value = state.documentNo;
    form.elements.transactionNo.value = state.transactionNo;
    form.elements.workflowTemplateId.value = state.workflowTemplateId;
    form.elements.workflowStepId.value = state.workflowStepId;
    updateStockCostFields();
    updateGoodsReceiptFields();
  }

  function updatePreview() {
    const lines = collectLines();
    lineCountPreview.textContent = String(lines.length);
    try {
      const totals = calculatePreviewTotals(lines);
      amountBeforeVatPreview.textContent = vatMoney(totals.amountBeforeVat);
      vatAmountPreview.textContent = vatMoney(totals.vatAmount);
      totalAmountPreview.textContent = money(totals.grossAmount);
      withholdingTaxPreview.textContent = money(totals.withholdingTax);
      netPaymentPreview.textContent = money(totals.netPayment);
    } catch {
      // Transient input (e.g. a decimal separator while typing) must not
      // break the form or leave a stale, apparently authoritative total.
      [amountBeforeVatPreview, vatAmountPreview, totalAmountPreview, withholdingTaxPreview, netPaymentPreview]
        .forEach((field) => { field.textContent = "ตรวจสอบจำนวนเงิน"; });
    }
    updateLineSummaries();
    setDocumentState(state.status);
  }

  function vatMoney(value) {
    return value == null ? "ยังไม่ระบุครบ" : money(value);
  }

  function calculatePreviewTotals(lines) {
    const errors = logic.validateWorkflowAmounts(lines);
    if (errors.length) throw new Error(errors.join("\n"));
    return logic.calculateWorkflowAmounts(lines).totals;
  }

  // Cross-document prefill (Task 4/Task 6/Task 7, Item 4 followup): the
  // fetch/render/apply/badge mechanics are shared with
  // forms/substitute-receipt.logic.browser.js and forms/expense-request.html
  // via forms/workflow-prefill-banner.browser.js. Only this shell's own field
  // names differ per group.
  const prefillBanner = window.WorkflowPrefillBanner.create({
    documentKind: state.documentKind,
    transactionNo: state.transactionNo,
    workflowStepId: state.workflowStepId,
    form,
    fields: {
      payee: ["payeeName"],
      // The purpose adapter (applyWorkflowContextToWorkflowDocumentShell)
      // maps both `title` (ชื่อเอกสาร) and `businessPurpose` from the
      // `purpose` group — the HTML already carries a badge slot for both
      // (data-badge-for="title" and "businessPurpose"), so both must be
      // applied, not just businessPurpose.
      purpose: ["title", "businessPurpose"],
      parties: ["requesterName", "requesterRole"],
    },
    applyLines(lines) {
      lineItems.replaceChildren();
      for (const line of lines) addLine(line);
    },
    onApplied: () => updatePreview(),
  });

  function fillForm(payload = {}) {
    formDirty = false;
    form.elements.accountingMonth.value = payload.accountingMonth || currentMonthValue();
    // The server dates the documents of a monthly set.
    state.inExpenseSet = Boolean(payload.inExpenseSet || payload.setRef);
    form.elements.documentDate.value = payload.documentDate || (state.inExpenseSet ? "" : todayInputValue());
    form.elements.documentDate.readOnly = state.inExpenseSet;
    form.elements.documentDate.required = !state.inExpenseSet;
    document.querySelector("#setDateHint").hidden = !state.inExpenseSet;
    for (const name of ["receivedDate", "requesterRole", "receiverName", "receiverPosition"]) {
      if (form.elements[name]) form.elements[name].value = payload[name] || "";
    }
    signers?.load(payload, payload.status || state.status);
    state.stockReceipt = payload.stockReceipt || null;
    form.elements.title.value = payload.title || "";
    form.elements.requesterName.value = payload.requesterName || "";
    form.elements.payeeName.value = payload.payeeName || "";
    if (stockCostSettlement) {
      state.stockCostSaved = payload.stockCostSettlement === true;
      stockCostSettlement.checked = state.stockCostSaved;
      form.elements.payeeTaxId.value = payload.vendorSnapshot?.taxId || "";
      form.elements.payeeAddress.value = payload.vendorSnapshot?.address || "";
      state.savedPaymentDate = payload.paymentDate || "";
      form.elements.paymentDate.value = state.savedPaymentDate;
    }
    if (payload.vendorId) form.dataset.vendorId = payload.vendorId;
    if (payload.vendorSnapshot) form.dataset.vendorSnapshot = JSON.stringify(payload.vendorSnapshot);
    form.elements.businessPurpose.value = payload.businessPurpose || "";
    lineItems.replaceChildren();
    const lines = Array.isArray(payload.lines) && payload.lines.length ? payload.lines : [{}];
    for (const line of lines) addLine(line);
    renderExistingEvidenceFiles([]);
    state.existingEvidenceFiles = [];
    setDocumentState(payload.status || state.status);
    updatePreview();
  }

  function showSlip(payload) {
    const panel = document.querySelector("#lateSlip");
    if (!panel) return;
    panel.hidden = state.documentKind !== "payment_voucher" || state.status !== "completed" || !!payload.stockCostSettlement;
    if (panel.hidden) return;
    const proof = payload.transferProof;
    if (proof?.transfers?.length) {
      document.querySelector("#slipFields").hidden = true;
      document.querySelector("#slipInfo").textContent = proof.transfers.map(item =>
        item.holder + " · " + item.date + " · " + money(item.amount) + " บาท · " + item.reference).join(" / ");
      return;
    }
    const retry = proof && !state.existingEvidenceFiles.some(f => (f?.name || f) === proof.storedName);
    if (retry) {
      document.querySelector("#slipDate").value = proof.date;
      document.querySelector("#slipAmount").value = proof.amount;
      document.querySelector("#slipRef").value = proof.reference;
    }
    document.querySelector("#slipFields").hidden = !retry && (!!proof || !!payload.evidenceFiles?.transferSlip?.length);
    document.querySelector("#slipInfo").textContent = retry ? "ไฟล์ยังไม่ครบ กรุณาส่งสลิปเดิมอีกครั้ง" : proof
      ? `โอนวันที่ ${proof.date} · ${money(proof.amount)} บาท · ${proof.reference}`
      : `ผู้รับเงิน ${payload.payeeName} · ยอดสุทธิ ${money(payload.totals?.netPayment)} บาท`;
  }

  document.querySelector("#attachSlip")?.addEventListener("click", async event => {
    const button = event.currentTarget;
    const file = document.querySelector("#slipFile").files[0];
    const body = new FormData();
    for (const [name,id] of [["date","slipDate"],["reference","slipRef"],["amount","slipAmount"]]) {
      const value = document.querySelector("#"+id).value.trim();
      if (!value) return setStatus("ระบุวันที่ เลขอ้างอิง และยอดโอนให้ครบ","error");
      body.append(name,value);
    }
    if (!file || file.size > 10485760) return setStatus("กรุณาแนบสลิปไม่เกิน 10 MiB","error");
    body.append("evidence_transferSlip",file);
    button.disabled = true;
    try {
      setStatus("กำลังแนบสลิปและสร้าง PDF…");
      await api("/api/workflow-documents/payment_voucher/"+encodeURIComponent(state.documentNo)+"/transfer-slip",{method:"POST",body});
      await loadExistingDocument();
      setStatus("แนบสลิปและสร้าง PDF แล้ว","success");
    } catch (error) { setStatus(error.message,"error"); }
    finally { button.disabled = false; }
  });

  async function loadExistingDocument() {
    if (!state.documentKind || !state.documentNo) return;
    const record = await api(`/api/workflow-documents/${encodeURIComponent(state.documentKind)}/${encodeURIComponent(state.documentNo)}`);
    // Local document APIs wrap editable fields in `payload`; the Supabase
    // adapter promotes those fields to the record root. Accept both shapes so
    // reopening a cloud-backed workflow document restores its saved values.
    const payload = record.payload && typeof record.payload === "object" ? record.payload : record;
    state.status = record.status || payload.status || "draft";
    state.transactionNo = payload.transactionNo || state.transactionNo;
    state.workflowTemplateId = payload.workflowTemplateId || state.workflowTemplateId;
    state.workflowStepId = payload.workflowStepId || state.workflowStepId;
    fillForm({ ...payload, inExpenseSet: record.inExpenseSet });
    savedRemovals.clear();
    state.existingEvidenceFiles = record.rawFiles || payload.rawFiles || [];
    showSlip(payload);
    renderExistingEvidenceFiles(state.existingEvidenceFiles);
    await loadStockReceivingRule();
    setStatus(`โหลดเอกสาร ${state.documentNo} แล้ว`, "success");
  }

  // The printed names come from the server when the document is sent or changed.
  async function refreshSigners(warnings) {
    if (!signers) return;
    const record = await api(`/api/workflow-documents/${encodeURIComponent(state.documentKind)}/${encodeURIComponent(state.documentNo)}`);
    signers.load(record.payload && typeof record.payload === "object" ? record.payload : record, state.status);
    signers.warn(warnings);
  }

  async function resumeExistingWorkflowDocument() {
    if (state.documentNo || !state.transactionNo || !state.workflowStepId) return false;
    try {
      const transaction = await api(`/api/workflow-transactions/${encodeURIComponent(state.transactionNo)}`);
      const child = (transaction.childDocuments || []).find((document) => (
        document.documentKind === state.documentKind && document.workflowStepId === state.workflowStepId
      )) || (transaction.childDocuments || []).find((document) => (
        document.documentKind === state.documentKind && document.documentNo
      ));
      if (!child?.documentNo) return false;
      state.documentNo = child.documentNo;
      await loadExistingDocument();
      return true;
    } catch {
      return false;
    }
  }

  function buildMultipartPayload(payload) {
    const body = new FormData();
    body.append("payload", JSON.stringify({ ...payload, removedEvidenceFiles: savedRemovals.names() }));
    appendUploads(body);
    return body;
  }

  function adoptAuthoritativeResult(result) {
    if (!result || !Object.prototype.hasOwnProperty.call(result, "status")) {
      throw new Error("การตอบกลับจากเซิร์ฟเวอร์ไม่มีสถานะเอกสารที่ยืนยันได้");
    }
    const status = lifecycleLogic.normalizeDocumentStatus(state.documentKind, result.status);
    if (!result.documentNo && !state.documentNo) {
      throw new Error("การตอบกลับจากเซิร์ฟเวอร์ไม่มีเลขที่เอกสารที่ยืนยันได้");
    }
    state.documentNo = result.documentNo || state.documentNo;
    setDocumentState(status);
    renderExistingEvidenceFiles(state.existingEvidenceFiles);
  }

  function setMutationControls(disabled) {
    mutationButtons.forEach((button) => { button.disabled = disabled; });
    form.inert = disabled && isStockCostSettlement();
    updateStockCostFields();
  }

  async function runMutation(work) {
    if (mutationInFlight) return;
    mutationInFlight = true;
    setMutationControls(true);
    try {
      await work();
    } catch (error) {
      setStatus(error.message, "error");
    } finally {
      mutationInFlight = false;
      setMutationControls(false);
    }
  }

  async function saveWorkflowDocumentSubmission({ submitting = false } = {}) {
    clearStatus();
    const payload = collectPayload();
    const errors = logic.validateWorkflowDocumentPayload({ ...payload, setRef: state.inExpenseSet ? {} : undefined });
    if (errors.length) throw new Error(errors.join("\n"));

    const hasUpload = evidenceInputs().some((input) => input.files?.length);
    const body = buildMultipartPayload(payload);
    let result;
    try {
      result = await api("/api/workflow-documents", { method: "POST", body });
    } catch (error) {
      if (!hasUpload) throw error;
      const retry = submitting
        ? "ยังไม่ได้ส่งอนุมัติ กดส่งตรวจอนุมัติอีกครั้งได้โดยใช้ไฟล์เดิม"
        : "กดบันทึกเอกสารอีกครั้งได้โดยใช้ไฟล์เดิม";
      const reason = error instanceof TypeError ? "ตรวจสอบการเชื่อมต่ออินเทอร์เน็ต" : error.message;
      throw new Error(`อัปโหลดไฟล์แนบไม่สำเร็จ
${retry}
${reason}`);
    }

    state.stockCostSaved = payload.stockCostSettlement === true;
    state.savedPaymentDate = payload.paymentDate || "";
    formDirty = false;
    adoptAuthoritativeResult(result);
    let vendorPresetError = "";
    try { await vendorPicker?.saveVendorPresetIfRequested(); } catch (error) { vendorPresetError = `บันทึกเอกสารแล้ว แต่บันทึกผู้ขายไม่สำเร็จ: ${error.message}`; }
    savedRemovals.clear();
    if (Array.isArray(result.rawFiles)) {
      const previous = state.existingEvidenceFiles;
      state.existingEvidenceFiles = result.rawFiles.map(name => previous.find(file => file?.name === name) || (isStockCostSettlement() ? {
        name,
        url: `/workflow-documents/${encodeURIComponent(state.documentKind)}/${encodeURIComponent(state.documentNo)}/raw/${encodeURIComponent(name)}`,
      } : name));
      renderExistingEvidenceFiles(state.existingEvidenceFiles);
    }
    clearSubmittedUploads();
    if (state.status !== "draft") await refreshSigners(result.warnings).catch(() => {});
    setStatus(vendorPresetError || `บันทึกเอกสาร ${state.documentNo} แล้ว\nPDF ${(result.pdfFiles || []).length} ไฟล์`, vendorPresetError ? "error" : "success");
  }

  function buildReviewModel(mode) {
    const payload = collectPayload();
    const selectedFiles = evidenceInputs().flatMap((input) => Array.from(input.files || [])).map((file) => ({ name: file.name }));
    const definition = workflowLogic?.getDocumentTypeDefinition?.(state.documentKind);
    return {
      mode,
      documentLabel: definition?.label || state.documentKind,
      detailUrl: `/api/workflow-documents/${encodeURIComponent(state.documentKind)}/${encodeURIComponent(state.documentNo)}`,
      documentNo: state.documentNo,
      fields: [
        { label: "ชื่อเอกสาร", value: payload.title },
        { label: "ผู้ขอ/ผู้จัดทำ", value: payload.requesterName },
        { label: "ผู้รับเงิน/คู่ค้า", value: payload.payeeName },
        { label: "วัตถุประสงค์ทางธุรกิจ", value: payload.businessPurpose },
        { label: "ยอดสุทธิ", value: netPaymentPreview?.textContent },
        ...(state.documentKind === "goods_receipt" ? [{ label: "วันที่รับสินค้าจริง", value: payload.receivedDate }] : []),
        ...(state.receivesStock ? [{
          label: "ผลต่อสต๊อก",
          value: mode === "approve" ? "เพิ่มสต๊อกตามจำนวนด้านล่างทันทีที่อนุมัติ" : "เพิ่มสต๊อกตามจำนวนด้านล่างเมื่อผู้อนุมัติอนุมัติ",
        }] : []),
      ],
      lines: payload.lines,
      files: [...savedRemovals.keep(state.existingEvidenceFiles, savedFileName), ...selectedFiles],
    };
  }

  function openReview(action) {
    if (!state.documentNo || !reviewModal) return;
    const mode = action === "approve" ? "approve" : "submit";
    const model = buildReviewModel(mode);
    model.onConfirm = () => runMutation(() => transitionWorkflowDocument(action));
    model.onReject = (reason) => runMutation(() => transitionWorkflowDocument("reject", reason));
    reviewModal.open(model);
  }

  async function transitionWorkflowDocument(action, reason = "") {
    if (!state.documentNo) return;
    clearStatus();
    const hasUpload = evidenceInputs().some((input) => input.files?.length);
    if (action === "complete" && isStockCostSettlement() && (formDirty || hasUpload)) {
      throw new Error("บันทึกวันที่โอนและหลักฐานแนบก่อนกดเสร็จสิ้น");
    }
    if (state.receivesStock && ["approve", "complete"].includes(action) && (formDirty || hasUpload)) {
      throw new Error("มีการแก้ไขที่ยังไม่บันทึก กดบันทึกเอกสารก่อน เพื่อให้สต๊อกตรงกับที่เห็นบนหน้านี้");
    }
    if (action === "submit" && (formDirty || hasUpload)) {
      await saveWorkflowDocumentSubmission({ submitting: true });
    }
    const body = action === "complete"
      ? { completedBy: "" }
      : action === "reject"
        ? { rejectedBy: "", reason }
        : {};
    const result = await api(`/api/workflow-documents/${encodeURIComponent(state.documentKind)}/${encodeURIComponent(state.documentNo)}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    adoptAuthoritativeResult(result);
    await refreshSigners(result.warnings).catch(() => {});
    if (result.stockReceipt) {
      state.stockReceipt = result.stockReceipt;
      updateGoodsReceiptFields();
    }
    // Approving the receipt is the confirmation that the goods arrived, so it
    // closes the document too. If that fails, the approved document keeps its
    // complete button and pressing it again never adds the stock twice.
    if (action === "approve" && state.receivesStock) {
      try {
        await transitionWorkflowDocument("complete");
      } catch (error) {
        throw new Error(`อนุมัติแล้ว แต่ยังปิดเอกสารไม่สำเร็จ กดเสร็จสิ้นเพื่อลองอีกครั้ง\n${error.message}`);
      }
      return;
    }
    const messages = {
      submit: `ส่งเอกสาร ${state.documentNo} ตรวจอนุมัติแล้ว`,
      approve: `อนุมัติเอกสาร ${state.documentNo} แล้ว`,
      reject: `ส่งเอกสาร ${state.documentNo} กลับไปแก้ไขแล้ว`,
      complete: result.stockReceipt
        ? `รับสินค้าเข้าคลัง ${result.stockReceipt.movementIds.length} รายการ และปิดเอกสาร ${state.documentNo} แล้ว`
        : `เอกสาร ${state.documentNo} เสร็จสิ้นแล้ว`,
    };
    if (action === "complete" && state.documentKind === "payment_voucher" && !isStockCostSettlement()) {
      showSlip({...collectPayload(),totals:calculatePreviewTotals(collectLines())});
    }
    setStatus(messages[action], "success");
  }

  addLineButton.addEventListener("click", () => {
    addLine();
    onFormEdit();
  });
  saveButton.addEventListener("click", () => runMutation(saveWorkflowDocumentSubmission));
  submitButton.addEventListener("click", () => openReview("submit"));
  approveButton.addEventListener("click", () => openReview("approve"));
  completeButton.addEventListener("click", () => runMutation(() => transitionWorkflowDocument("complete")));
  function onFormEdit() {
    formDirty = true;
    updatePreview();
  }

  form.addEventListener("input", onFormEdit);
  form.addEventListener("change", onFormEdit);
  form.addEventListener("submit", (event) => event.preventDefault());

  window.addEventListener("pageshow", (event) => {
    if (!event.persisted || !state.documentNo || formDirty) return;
    return loadExistingDocument().catch((error) => setStatus(error.message, "error"));
  });

  applyDocumentKindLabel();
  applyDocumentListLink();
  // Establish the editable form synchronously. The stock-SKU request below
  // may be slow on a shared runner; waiting for it before calling fillForm()
  // lets that later callback erase values the user has already entered.
  fillForm();
  vendorPicker?.load();
  api("/api/company-positions").then(({ positions }) => {
    document.querySelector("#companyPositions")?.replaceChildren(...(positions || []).map(({ label }) => new Option(label, label)));
  }).catch(() => {});
  api("/api/inventory/stock-skus")
    .then((result) => { state.stockSkus = result.stockSkus || []; })
    .catch(() => { state.stockSkus = []; })
    .finally(() => {
      refreshStockSkuOptions();
      updatePreview();
      if (state.documentNo) {
        loadExistingDocument().catch((error) => setStatus(error.message, "error"));
      } else {
        resumeExistingWorkflowDocument().then((resumed) => {
          if (!resumed) {
            loadStockReceivingRule().catch((error) => setStatus(error.message, "error"));
            Promise.resolve(window.SweetHouseUserProfileAutofill?.loadProfile(fetch)).then((profileResult) => {
              window.SweetHouseUserProfileAutofill?.autofillNewDocument({
                form,
                isNewDocument: true,
                nameField: form.elements.requesterName,
                positionField: form.elements.requesterRole,
                profile: profileResult?.profile,
              });
            }).catch(() => {}).finally(() => prefillBanner.load());
          }
        });
      }
    });
  };

  const ready = window.SweetHouseAuth?.ready;
  if (ready && typeof ready.then === "function") {
    ready.then(initialize).catch((error) => {
      const statusBox = document.querySelector("#workflowDocumentStatus");
      if (statusBox) {
        statusBox.className = "status-box active error";
        statusBox.textContent = error.message || "ไม่สามารถเข้าสู่ระบบได้";
      }
    });
  } else {
    initialize();
  }
});
