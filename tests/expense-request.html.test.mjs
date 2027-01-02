import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import { buildFakeDomFromHtml } from "./support/fake-dom.mjs";

const htmlPath = new URL("../forms/expense-request.html", import.meta.url);
const filePickerPath = new URL("../forms/file-picker.browser.js", import.meta.url);
const duplicatePath = new URL("../forms/expense-duplicate.browser.js", import.meta.url);
const returnLinkPath = new URL("../forms/workflow-return-link.browser.js", import.meta.url);
const prefillLogicPath = new URL("../forms/workflow-prefill.logic.js", import.meta.url);
const prefillBannerPath = new URL("../forms/workflow-prefill-banner.browser.js", import.meta.url);
const expenseLogicPath = new URL("../forms/expense-request.logic.js", import.meta.url);
const vendorPickerPath = new URL("../forms/vendor-picker.logic.browser.js", import.meta.url);

test("expense form keeps copy/export controls in the backup tools section", async () => {
  const html = await readFile(htmlPath, "utf8");
  const topbar = html.match(/<header class="topbar">([\s\S]*?)<\/header>/)?.[1] ?? "";

  assert.doesNotMatch(topbar, /copyJson|copyMarkdown|submitRequest|saveDraft/);
  assert.match(html, /<details class="section backup-tools">/);
  assert.match(html, /<summary[^>]*>เครื่องมือสำรอง \/ สำหรับตรวจสอบ<\/summary>/);
  assert.match(html, /<button class="button warn" type="button" id="copyJson">Copy JSON<\/button>/);
  assert.match(html, /<button class="button secondary" type="button" id="copyMarkdown">Copy Markdown<\/button>/);
});

test("expense form does not show the obsolete localhost helper hint", async () => {
  const html = await readFile(htmlPath, "utf8");

  assert.doesNotMatch(html, /เปิดผ่าน http:\/\/localhost:8787\/expense-request/);
  assert.doesNotMatch(html, /ปุ่ม Copy ใช้เป็นทางเลือกสำรองเท่านั้น/);
});

test("expense form uses placeholders instead of sample values for user-entered fields", async () => {
  const html = await readFile(htmlPath, "utf8");

  assert.doesNotMatch(html, /value="ค่าแพ็คสินค้า"/);
  assert.doesNotMatch(html, /value="คุณตัวอย่าง/);
  assert.doesNotMatch(html, /value="Line: sample-ops"/);
  assert.doesNotMatch(html, /value="กสิกรไทย"/);
  assert.doesNotMatch(html, /value="123-4-56789-0"/);
  assert.doesNotMatch(html, /value="ซองไปรษณีย์ 100 ใบ และถุง OPP 200 ใบ"/);
  assert.doesNotMatch(html, /value="1869\.16"/);
  assert.doesNotMatch(html, /value="130\.84"/);
  assert.doesNotMatch(html, /value="2026-09"/);
  assert.doesNotMatch(html, /value="2026-09-03"/);
  assert.doesNotMatch(html, /<option selected>marketing<\/option>/);
  assert.match(html, /placeholder="เช่น ค่าแพ็คสินค้า"/);
  assert.match(html, /<option value="" selected disabled>เลือกแผนก\/ตำแหน่ง<\/option>/);
});

test("expense requester role is a master-backed searchable select", async () => {
  const html = await readFile(htmlPath, "utf8");
  assert.match(html, /src="\.\/company-position\.browser\.js"/);
  assert.match(html, /companyPositionLoader\.loadInto/);
  assert.doesNotMatch(html, /<option value="เจ้าของบริษัท">เจ้าของบริษัท<\/option>/);
  assert.doesNotMatch(html, /<option value="marketing">marketing<\/option>/);
});

test("expense new-document path loads profile autofill only after existing-document gates", async () => {
  const html = await readFile(htmlPath, "utf8");
  assert.match(html, /src="\.\/user-profile-autofill\.browser\.js"/);
  assert.match(html, /SweetHouseUserProfileAutofill\?\.loadProfile\(fetch\)/);
  assert.match(html, /if \(!resumed\) \{[\s\S]*?isNewDocument: true[\s\S]*?workflowPrefillBanner\.load\(\)/);
});

test("expense form shows automatic document number instead of an editable sequence field", async () => {
  const html = await readFile(htmlPath, "utf8");

  assert.doesNotMatch(html, /name="sequence"/);
  assert.doesNotMatch(html, /ลำดับเอกสาร \*/);
  assert.match(html, /id="requestNoPreview"/);
  assert.match(html, /เลขเอกสารถัดไป/);
  assert.match(html, /refreshRequestNo/);
});

test("expense line template is collapsible with a summary for each item", async () => {
  const html = await readFile(htmlPath, "utf8");
  const template = html.match(/<template id="lineTemplate">([\s\S]*?)<\/template>/)?.[1] ?? "";

  assert.match(template, /<details class="line-row" open>/);
  assert.match(template, /<summary class="line-summary">/);
  assert.match(template, /data-line-title/);
  assert.match(template, /data-line-total/);
  assert.match(html, /function updateLineSummaries/);
});

test("expense lines switch between manual entry and an active Stock SKU", async () => {
  const { elements } = await setupExpenseRequestSandbox({
    stockSkus: [
      { id: 201, sku: "BAG-201", productName: "ถุงแพ็คสินค้า", defaultUnitCost: "12.50", status: "active" },
      { id: 202, sku: "BAG-202", productName: "ถุงที่ปิดใช้งาน", status: "inactive" },
    ],
  });

  const row = elements.lineItems.querySelector(".line-row");
  const checkbox = row.querySelector('[name="isStockItem"]');
  const field = row.querySelector("[data-stock-sku-field]");
  const select = row.querySelector('[name="stockSkuId"]');
  assert.ok(row.querySelector(".stock-item-toggle"), "stock checkbox and label should share one row");

  assert.equal(field.hidden, true);
  assert.equal(select.querySelectorAll("option").length, 2, "inactive SKUs must not be offered");

  checkbox.checked = true;
  checkbox.dispatch("change");
  assert.equal(field.hidden, false);
  assert.equal(select.required, true);

  select.value = "201";
  select.selectedOptions = [select.querySelectorAll("option")[1]];
  select.dispatch("change");
  assert.equal(row.dataset.stockSkuId, "201");
  assert.equal(row.querySelector('[name="lineDescription"]').value, "BAG-201 - ถุงแพ็คสินค้า");
  assert.equal(row.querySelector('[name="lineBeforeVat"]').value, "12.50");

  checkbox.checked = false;
  checkbox.dispatch("change");
  assert.equal(field.hidden, true);
  assert.equal(row.dataset.stockSkuId, "");
  assert.equal(select.value, "");
});

test("expense line item keeps stock controls in full-width rows", async () => {
  const html = await readFile(htmlPath, "utf8");

  assert.match(html, /\.line-row\s*\{[\s\S]*?overflow:\s*visible/);
  assert.match(html, /\.stock-item-field\s*\{[\s\S]*?grid-column:\s*1\s*\/\s*-1/);
  assert.match(html, /\.stock-sku-field\s*\{[\s\S]*?grid-column:\s*1\s*\/\s*-1/);
  assert.match(html, /\.stock-item-toggle input\[type="checkbox"\][\s\S]*?width:\s*15px[\s\S]*?height:\s*15px/);
  assert.match(html, /\.stock-item-toggle\s*\{[\s\S]*?padding-top:\s*8px/);
  assert.match(html, /\.stock-sku-field\[hidden\]\s*\{[\s\S]*?display:\s*none\s*!important/);
});

test("expense form exposes navigation menu and bottom submit bar", async () => {
  const html = await readFile(htmlPath, "utf8");
  const topbar = html.match(/<header class="topbar">([\s\S]*?)<\/header>/)?.[1] ?? "";
  const bottomBar = html.match(/<div class="bottom-action-bar">([\s\S]*?)<\/div>/)?.[1] ?? "";

  assert.match(topbar.trim(), /^<details class="app-menu">/);
  assert.match(topbar, /class="app-menu"/);
  assert.match(topbar, /href="\/expense-requests"/);
  assert.match(topbar, /href="\/expense-request"/);
  assert.match(topbar, /href="\/inventory"/);
  assert.match(topbar, /href="\/inventory-settings"/);
  assert.match(topbar, /href="\/google-drive"/);
  assert.match(topbar, /href="\/company-settings"/);
  assert.match(topbar, /id="resetForm"/);
  assert.match(html, /\.menu-panel \{[\s\S]*?left: 0;/);
  assert.match(bottomBar, /id="saveDraft"/);
  assert.match(bottomBar, /id="submitRequest"/);
  assert.match(html, /id="workflowReviewDialog"/);
  assert.match(html, /id="workflowReviewConfirm"/);
  assert.match(html, /id="workflowReviewReject"/);
  assert.doesNotMatch(topbar, /id="saveDraft"|id="submitRequest"/);
  assert.doesNotMatch(html, /id="draftList"/);
  assert.doesNotMatch(html, /แบบร่างล่าสุด/);
  assert.match(html, /let currentDraftId/);
  assert.match(html, /let currentRequestNo/);
  assert.match(html, /function loadDraft/);
  assert.match(html, /function loadSubmittedRequest/);
  assert.match(html, /\/api\/expense-drafts/);
  assert.match(html, /\/api\/expense-requests\/\$\{encodeURIComponent\(requestNo\)\}/);
  assert.match(html, /new URLSearchParams\(location.search\)\.get\("draftId"\)/);
  assert.match(html, /new URLSearchParams\(location.search\)\.get\("requestNo"\)/);
});

test("expense form submit status reports generated PDF files", async () => {
  const html = await readFile(htmlPath, "utf8");

  assert.match(html, /result\.pdfFiles\?\.length/);
  assert.match(html, /สร้าง PDF/);
});

test("expense form controller adopts numbered draft responses and never posts legacy draft ids", async () => {
  const html = await readFile(htmlPath, "utf8");
  assert.match(html, /legacyReadOnly/);
  assert.match(html, /result\.requestNo/);
  assert.match(html, /result\.status/);
  assert.match(html, /history\.replaceState/);
  assert.match(html, /pending_approval/);
  assert.match(html, /requestNo: currentRequestNo/);
});

test("expense form validates canonical identity, authoritative status, and preserves workflow history", async () => {
  const html = await readFile(htmlPath, "utf8");
  assert.match(html, /REQ-\\d\{4\}.*\\d\{4\}/);
  assert.match(html, /currentStatus !== "draft"/);
  assert.match(html, /workflowTemplateId/);
  assert.match(html, /legacyReadOnly \|\| mutationInFlight/);
  assert.match(html, /target="_blank" rel="noreferrer"/);
});

test("pending expense requests remain editable and save through the numbered endpoint", async () => {
  const { elements, form, fetchLog } = await setupExpenseRequestSandbox({
    search: "?requestNo=REQ-2026-09-0001",
    saveResponse: {
      requestNo: "REQ-2026-09-0001",
      status: "pending_approval",
      evidenceFiles: {},
      rawFiles: [],
      payload: {
        requestNo: "REQ-2026-09-0001",
        status: "pending_approval",
        accountingMonth: "2026-09",
        requestType: "reimbursement",
        requesterName: "ผู้ขอ",
        businessPurpose: "ก่อนแก้ไข",
        paymentTargetName: "ร้านทดสอบ",
        expenseLines: [{ description: "สินค้า", amountBeforeVat: "10", vatAmount: "0", withholdingTax: "0" }],
      },
    },
  });

  assert.equal(elements.saveDraft.hidden, false);
  assert.equal(elements.submitRequest.hidden, true);
  form.elements.businessPurpose.value = "แก้ไขหลังส่ง";
  elements.saveDraft.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.ok(fetchLog.some((url) => url.includes("/api/expense-requests/REQ-2026-09-0001")));
  assert.equal(fetchLog.some((url) => url.includes("/api/expense-drafts")), false);
});

test("expense request restores requester role and exposes approve/complete lifecycle actions", async () => {
  const { elements, form, fetchLog } = await setupExpenseRequestSandbox({
    search: "?requestNo=REQ-2026-09-0001",
    saveResponse: {
      requestNo: "REQ-2026-09-0001",
      status: "pending_approval",
      payload: {
        requestNo: "REQ-2026-09-0001",
        status: "pending_approval",
        accountingMonth: "2026-09",
        requestType: "reimbursement",
        requesterName: "ผู้ขอ",
        requesterRole: "marketing",
        businessPurpose: "ทดสอบ lifecycle",
        paymentTargetName: "ร้านทดสอบ",
        expenseLines: [{ description: "สินค้า", amountBeforeVat: "10", vatAmount: "0", withholdingTax: "0" }],
      },
      evidenceFiles: {},
      rawFiles: [],
    },
    approveResponse: { requestNo: "REQ-2026-09-0001", status: "approved", pdfFiles: [] },
    completeResponse: { requestNo: "REQ-2026-09-0001", status: "completed", pdfFiles: [] },
  });

  assert.equal(form.elements.requesterRole.value, "marketing");
  assert.equal(elements.approveRequest.hidden, false, "pending approval must show approve action");
  assert.equal(elements.completeRequest.hidden, true, "pending approval must not show complete action");

  elements.approveRequest.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fetchLog.some((url) => url.endsWith("/api/expense-requests/REQ-2026-09-0001/approve")));
  assert.equal(elements.completeRequest.hidden, false, "approved request must show complete action");

  elements.completeRequest.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fetchLog.some((url) => url.endsWith("/api/expense-requests/REQ-2026-09-0001/complete")));
  assert.equal(elements.completeRequest.hidden, true, "completed request must hide complete action");
});

test("expense approval review surfaces backend errors instead of leaving the confirm action silent", async () => {
  const { context, elements } = await setupExpenseRequestSandbox({
    search: "?requestNo=REQ-2026-09-0001",
    withReviewModal: true,
    approveFailure: true,
    saveResponse: {
      requestNo: "REQ-2026-09-0001",
      status: "pending_approval",
      payload: { requestNo: "REQ-2026-09-0001", status: "pending_approval", accountingMonth: "2026-09", expenseLines: [] },
      evidenceFiles: {},
      rawFiles: [],
    },
  });

  elements.approveRequest.dispatch("click");
  await context.window._reviewModel.onConfirm();
  assert.match(elements.saveStatus.textContent, /approve failed/);
  assert.equal(elements.saveStatus.className, "status-box active error");
});

// --- Task 9: workflow context wiring --------------------------------------

test("expense request form preserves workflow context query params", async () => {
  const html = await readFile(htmlPath, "utf8");
  assert.match(html, /transactionNo/);
  assert.match(html, /workflowTemplateId/);
  assert.match(html, /workflowStepId/);
  assert.match(html, /returnTo/);
  assert.match(html, /กลับไปที่ Workflow/);
  assert.match(html, /workflow-return-link\.browser\.js/);
  assert.match(html, /sanitizeWorkflowReturnTo/);
});

test("expense form resumes the existing workflow request before offering prefill", async () => {
  const { elements, fetchLog } = await setupExpenseRequestSandbox({
    search: "?transactionNo=TXN-2026-09-0001&workflowTemplateId=tpl-1&workflowStepId=step-1",
    workflowTransactionResponse: {
      childDocuments: [{
        documentKind: "expense_request",
        documentNo: "REQ-2026-09-0007",
        workflowStepId: "step-1",
        status: "draft",
      }],
    },
    saveResponse: {
      requestNo: "REQ-2026-09-0007",
      status: "draft",
      payload: { requestNo: "REQ-2026-09-0007", status: "draft", expenseLines: [] },
      evidenceFiles: {},
      rawFiles: [],
    },
  });

  assert.equal(elements.requestNoPreview.value, "REQ-2026-09-0007");
  assert.ok(fetchLog.some((url) => url === "/api/workflow-transactions/TXN-2026-09-0001"));
  assert.ok(fetchLog.some((url) => url === "/api/expense-requests/REQ-2026-09-0007"));
  assert.equal(fetchLog.some((url) => url.includes("/prefill")), false, "an existing workflow document must not offer prefill");
});

test("expense request form shows the cross-document prefill banner", async () => {
  const html = await readFile(htmlPath, "utf8");
  assert.match(html, /workflow-prefill\.logic\.js/);
  assert.match(html, /id="workflowPrefillBanner"/);
  assert.match(html, /#workflowPrefillGroups\s*\{[\s\S]*?display:\s*grid/);
  assert.match(html, /\.prefill-group input\[type="checkbox"\]\s*\{[\s\S]*?width:\s*18px[\s\S]*?min-height:\s*18px/);
  assert.match(html, /\.prefill-group span\s*\{[\s\S]*?min-width:\s*0/);
  assert.match(html, /ใช้ข้อมูลเดิม/);
  assert.match(html, /กรอกใหม่/);
});

test("expense request form hides the return link markup by default", async () => {
  const html = await readFile(htmlPath, "utf8");
  const returnLinkMatch = html.match(/<a[^>]*id="workflowReturnLink"[^>]*>/);
  assert.ok(returnLinkMatch, "expected a #workflowReturnLink anchor");
  assert.match(returnLinkMatch[0], /hidden/);
});

test("expense request form loads workflow-return-link.browser.js and workflow-prefill.logic.js before its own controller script", async () => {
  const html = await readFile(htmlPath, "utf8");
  const returnLinkIndex = html.indexOf("workflow-return-link.browser.js");
  const prefillLogicIndex = html.indexOf("workflow-prefill.logic.js");
  const controllerIndex = html.indexOf('window.addEventListener("DOMContentLoaded"');
  assert.ok(returnLinkIndex !== -1 && prefillLogicIndex !== -1 && controllerIndex !== -1);
  assert.ok(returnLinkIndex < controllerIndex, "return-link helper must load before the page controller");
  assert.ok(prefillLogicIndex < controllerIndex, "workflow-prefill.logic.js must load before the page controller");
  assert.ok(returnLinkIndex < prefillLogicIndex, "return-link helper loads before workflow-prefill.logic.js");
});

// --- Genuine execution: the inline controller actually runs -------------
//
// String-matching the source (above) proves the right tokens exist, but not
// that they are wired together correctly. This is exactly the trap called
// out for this task: a banner whose apply button does nothing, or a
// `groups` argument that is silently ignored, would still pass every
// string-match test above. The tests below extract the real inline
// <script> from forms/expense-request.html and execute it for real inside a
// vm sandbox with a minimal fake DOM, the same technique
// tests/workflow-document.html.test.mjs uses for the generic shell.

function extractInlineControllerScript(html) {
  const start = html.indexOf('window.addEventListener("DOMContentLoaded"');
  assert.ok(start !== -1, "expected an inline DOMContentLoaded controller script");
  const end = html.indexOf("</script>", start);
  assert.ok(end !== -1, "expected a closing </script> after the controller");
  return html.slice(start, end);
}

// FakeNode and the HTML-to-fake-DOM derivation live in
// tests/support/fake-dom.mjs (Item 7 followup): elements, form.elements, and
// the #lineTemplate content below now all come from actually parsing
// forms/expense-request.html, not from a hand-typed literal that could
// silently drift from the real markup.

// Sets up the real inline controller script from forms/expense-request.html
// in a require-less vm sandbox against a fake DOM derived from the same real
// HTML text, runs its DOMContentLoaded handler, and waits for the
// fire-and-forget loadWorkflowPrefill() fetch chain to settle. Evidence
// upload cards ([data-evidence-card]) are real elements from the parsed
// HTML now (previously stubbed out entirely) -- the controller wires drag/
// drop and file-input listeners onto them during boot exactly like a real
// page load, which is unrelated to the workflow wiring under test but no
// longer needs to be faked away.
async function setupExpenseRequestSandbox({ search = "", prefillResponse = null, workflowTransactionResponse = null, nextRequestNo = "REQ-2026-09-0001", saveResponse = null, approveResponse = null, completeResponse = null, approveFailure = false, withReviewModal = false, detailFailureCount = 0, vendorPickerFailure = false, vendorPickerVendors = [], stockSkus = [] } = {}) {
  const html = await readFile(htmlPath, "utf8");
  const script = extractInlineControllerScript(html);
  const { elementsById, document: fakeDocument } = buildFakeDomFromHtml(html);

  const form = elementsById.expenseForm;
  form._requestType = "reimbursement";

  class FakeFormData {
    constructor(targetForm) {
      this._entries = [];
      this._form = targetForm;
    }

    append(key, value) {
      this._entries.push([key, value]);
    }

    get(key) {
      const found = this._entries.find(([entryKey]) => entryKey === key);
      if (found) return found[1];
      if (this._form && key === "requestType") {
        const selected = this._form.querySelectorAll('input[name="requestType"]')
          .find((input) => input.checked && !input.disabled);
        return selected?.value || null;
      }
      return null;
    }
  }

  const fetchLog = [];
  const capturedPayloads = [];
  const stubFetch = async (url, options = {}) => {
    fetchLog.push(url);
    if (options.body?.get?.("payload")) capturedPayloads.push(JSON.parse(options.body.get("payload")));
    if (url.includes("/prefill")) {
      return { ok: true, json: async () => prefillResponse ?? { availableGroups: [] } };
    }
    if (url.includes("/api/workflow-transactions/") && !url.includes("/prefill")) {
      return { ok: true, json: async () => workflowTransactionResponse ?? {} };
    }
    if (url.includes("/api/expense-requests/next")) {
      return { ok: true, json: async () => ({ sequence: "1", requestNo: nextRequestNo }) };
    }
    if (url === "/api/vendors") {
      return { ok: true, json: async () => ({ vendors: vendorPickerVendors }) };
    }
    if (url === "/api/inventory/stock-skus") {
      return { ok: true, json: async () => ({ stockSkus }) };
    }
    if (url.includes("/api/expense-requests/REQ-") && url.endsWith("/approve")) {
      if (approveFailure) return { ok: false, json: async () => ({ error: "approve failed" }) };
      return { ok: true, json: async () => approveResponse ?? { requestNo: "REQ-2026-09-0001", status: "approved", pdfFiles: [] } };
    }
    if (url.includes("/api/expense-requests/REQ-") && url.endsWith("/complete")) {
      return { ok: true, json: async () => completeResponse ?? { requestNo: "REQ-2026-09-0001", status: "completed", pdfFiles: [] } };
    }
    if (url.includes("/api/expense-requests/REQ-")) {
      if (detailFailureCount > 0) {
        detailFailureCount -= 1;
        return { ok: false, json: async () => ({ error: "detail unavailable" }) };
      }
      return { ok: true, json: async () => saveResponse ?? {} };
    }
    if (url.includes("/api/expense-drafts")) {
      return { ok: true, json: async () => saveResponse ?? {} };
    }
    if (url.includes("/api/expense-requests")) {
      return { ok: true, json: async () => saveResponse ?? {} };
    }
    return { ok: true, json: async () => ({}) };
  };

  const window = {};
  window.document = fakeDocument;
  window.fetch = stubFetch;
  window.addEventListener = (type, handler) => {
    (window._handlers ??= {})[type] = handler;
  };

  const context = vm.createContext({
    window,
    document: fakeDocument,
    location: { search, protocol: "http:" },
    URLSearchParams,
    FormData: FakeFormData,
    // Bare `fetch(...)` resolves through the sandbox's global object, which
    // is this context object itself, not our separate `window` property.
    fetch: stubFetch,
    navigator: {},
  });

  vm.runInContext(await readFile(expenseLogicPath, "utf8"), context);
  vm.runInContext(await readFile(vendorPickerPath, "utf8"), context);
  vm.runInContext(await readFile(filePickerPath, "utf8"), context);
  vm.runInContext(await readFile(duplicatePath, "utf8"), context);
  if (vendorPickerFailure) {
    window.SharedVendorPicker = {
      create: () => ({
        load: async () => [],
        saveVendorPresetIfRequested: async () => { throw new Error("vendor API unavailable"); },
      }),
    };
  }
  vm.runInContext(await readFile(returnLinkPath, "utf8"), context);
  // workflow-return-link.browser.js is a plain classic script (no
  // `window.` assignment, per its own test coverage) — in a real browser,
  // top-level function declarations attach to the real global object,
  // which *is* `window`. This vm sandbox uses a separate plain `window`
  // object, so bridge the one function the controller calls through
  // `window.sanitizeWorkflowReturnTo`.
  context.window.sanitizeWorkflowReturnTo = context.sanitizeWorkflowReturnTo;
  vm.runInContext(await readFile(prefillLogicPath, "utf8"), context);
  vm.runInContext(await readFile(prefillBannerPath, "utf8"), context);
  if (withReviewModal) {
    window.WorkflowReviewModal = {
      create: () => ({
        open: (model) => { window._reviewModel = model; },
      }),
    };
  }
  vm.runInContext(script, context);

  const bootResult = context.window._handlers.DOMContentLoaded();
  await bootResult;
  // loadWorkflowPrefill() is fired-and-forgotten at the end of the boot
  // sequence; let its fetch -> json -> renderWorkflowPrefillBanner
  // microtask chain fully settle before the test touches the DOM.
  await new Promise((resolve) => setTimeout(resolve, 10));

  return { context, elements: elementsById, form, fetchLog, capturedPayloads };
}

function getPrefillCheckbox(container, group) {
  return container.querySelectorAll('input[type="checkbox"]').find((checkbox) => checkbox.value === group);
}

test("opened with no workflow context: no prefill fetch fires and the return link/banner stay hidden", async () => {
  const { elements, fetchLog } = await setupExpenseRequestSandbox({ search: "" });

  assert.equal(elements.workflowReturnLink.hidden, true, "return link must stay hidden with no returnTo");
  assert.equal(elements.workflowPrefillBanner.hidden, true, "prefill banner must stay hidden with no transactionNo/workflowStepId");
  assert.ok(
    !fetchLog.some((url) => url.includes("/prefill")),
    "no prefill request should fire when transactionNo/workflowStepId are absent",
  );
});

test("opened with a workflow transactionNo but an unsafe returnTo: the return link stays hidden", async () => {
  const { elements } = await setupExpenseRequestSandbox({
    search: "?transactionNo=TXN-2026-09-0001&workflowTemplateId=tpl-1&workflowStepId=step-1&returnTo=https://evil.example",
    prefillResponse: { availableGroups: [] },
  });

  assert.equal(elements.workflowReturnLink.hidden, true, "an absolute/off-site returnTo must never surface as a clickable link");
});

test("opened from a workflow step: hidden fields are populated and a safe returnTo shows the return link", async () => {
  const { elements, form, fetchLog } = await setupExpenseRequestSandbox({
    search: "?transactionNo=TXN-2026-09-0001&workflowTemplateId=tpl-1&workflowStepId=step-1&returnTo=%2Fworkflow-transaction%3FtransactionNo%3DTXN-2026-09-0001",
    prefillResponse: { availableGroups: [] },
  });

  assert.equal(form.elements.transactionNo.value, "TXN-2026-09-0001");
  assert.equal(form.elements.workflowTemplateId.value, "tpl-1");
  assert.equal(form.elements.workflowStepId.value, "step-1");
  assert.equal(elements.workflowReturnLink.hidden, false);
  assert.equal(elements.workflowReturnLink.href, "/workflow-transaction?transactionNo=TXN-2026-09-0001");
  assert.ok(
    fetchLog.some((url) => url.includes("/api/workflow-transactions/TXN-2026-09-0001/prefill") && url.includes("documentKind=expense_request") && url.includes("stepId=step-1")),
    "must fetch the prefill endpoint for the right transaction/documentKind/stepId",
  );
});

test("applyWorkflowPrefillPatch fills only ticked groups, leaving unticked fields untouched", async () => {
  const prefillResponse = {
    availableGroups: ["payee", "purpose", "lines"],
    sources: { payee: "PO-2026-09-0001", purpose: "PO-2026-09-0001", lines: "PO-2026-09-0001" },
    context: {},
  };
  const { context, elements, form } = await setupExpenseRequestSandbox({
    search: "?transactionNo=TXN-2026-09-0001&workflowTemplateId=tpl-1&workflowStepId=step-1",
    prefillResponse,
  });

  assert.equal(elements.workflowPrefillBanner.hidden, false, "banner must appear when availableGroups is non-empty");

  const testPatch = {
    paymentTargetName: "ร้านค้าทดสอบ",
    businessPurpose: "วัตถุประสงค์ทดสอบ",
    expenseLines: [{ description: "ค่าทดสอบ" }],
  };
  context.window.WorkflowPrefillLogic = { applyWorkflowPrefillGroups: () => testPatch };

  getPrefillCheckbox(elements.workflowPrefillGroups, "payee").checked = true;
  getPrefillCheckbox(elements.workflowPrefillGroups, "purpose").checked = false;
  getPrefillCheckbox(elements.workflowPrefillGroups, "lines").checked = false;

  elements.workflowPrefillApply.dispatch("click");

  assert.equal(form.elements.paymentTargetName.value, "ร้านค้าทดสอบ", "the ticked payee group must be applied");
  assert.equal(form.elements.businessPurpose.value, "", "an unticked purpose group must be left untouched");
  assert.equal(elements.workflowPrefillBanner.hidden, true, "the banner closes after apply");

  const badge = form.querySelector('[data-badge-for="paymentTargetName"]');
  assert.equal(badge.hidden, false, "a prefilled field must carry a visible source badge");
  assert.match(badge.textContent, /PO-2026-09-0001/);

  const purposeBadge = form.querySelector('[data-badge-for="businessPurpose"]');
  assert.equal(purposeBadge.hidden, true, "an untouched field must not gain a source badge");
});

test("real workflow-prefill.logic.js fills an expense_request end to end through the apply button", async () => {
  const canonicalContext = {
    payee: { name: "ร้านค้าจริง", bankName: "ธนาคารจริง", accountNo: "111-1-11111-1" },
    purpose: { title: "หัวข้อจริง", businessPurpose: "วัตถุประสงค์จริงจากเอกสารก่อนหน้า" },
    lines: [{ description: "สินค้า A", quantity: "1", unitCost: "500.00", lineTotal: "500.00", stockSkuId: "" }],
  };
  const prefillResponse = {
    availableGroups: ["payee", "purpose", "lines"],
    sources: { payee: "PO-2026-09-0001", purpose: "PO-2026-09-0001", lines: "PO-2026-09-0001" },
    context: canonicalContext,
  };
  const { elements, form } = await setupExpenseRequestSandbox({
    search: "?transactionNo=TXN-2026-09-0001&workflowTemplateId=tpl-1&workflowStepId=step-1",
    prefillResponse,
  });

  getPrefillCheckbox(elements.workflowPrefillGroups, "payee").checked = true;
  getPrefillCheckbox(elements.workflowPrefillGroups, "purpose").checked = true;
  getPrefillCheckbox(elements.workflowPrefillGroups, "lines").checked = true;

  elements.workflowPrefillApply.dispatch("click");

  assert.equal(form.elements.paymentTargetName.value, "ร้านค้าจริง");
  assert.equal(form.elements.businessPurpose.value, "วัตถุประสงค์จริงจากเอกสารก่อนหน้า");
  const lineDescriptions = elements.lineItems
    .querySelectorAll(".line-row")
    .map((row) => row.querySelector('[name="lineDescription"]').value);
  assert.deepEqual(lineDescriptions, ["สินค้า A"], "the expenseLines patch must replace the line rows");
});

test("expense requester-role prefill keeps the searchable select trigger synchronized", async () => {
  const banner = await readFile(prefillBannerPath, "utf8");
  assert.match(banner, /element\.tagName === "SELECT"/);
  assert.match(banner, /element\.dispatchEvent\(new Event\("change"/);
});

test("collectData includes the workflow context fields in the saved payload shape", async () => {
  const html = await readFile(htmlPath, "utf8");
  // The three workflow keys must appear inside collectData()'s returned
  // object literal so they are carried into buildExpensePayload/POST body.
  const collectDataBody = html.match(/function collectData\(\)\s*\{([\s\S]*?)\n\s{4}\}/)?.[1] ?? "";
  assert.match(collectDataBody, /transactionNo: fields\.transactionNo\.value/);
  assert.match(collectDataBody, /workflowTemplateId: fields\.workflowTemplateId\.value/);
  assert.match(collectDataBody, /workflowStepId: fields\.workflowStepId\.value/);
});

test("REQ POST success keeps committed identity when detail GET fails, then reloads with GET only", async () => {
  const saved = { requestNo: "REQ-2026-09-0001", status: "draft", evidenceFiles: {}, rawFiles: [], payload: {} };
  const { elements, fetchLog } = await setupExpenseRequestSandbox({
    saveResponse: saved,
    detailFailureCount: 1,
  });
  elements.saveDraft.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(elements.reloadSavedRequest.hidden, false);
  assert.equal(elements.requestNoPreview.value, "REQ-2026-09-0001");
  assert.equal(fetchLog.filter((url) => url.includes("/api/expense-drafts")).length, 1);

  elements.reloadSavedRequest.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(elements.reloadSavedRequest.hidden, true);
  assert.equal(fetchLog.filter((url) => url.includes("/api/expense-drafts")).length, 1, "reload must not repost");
});

test("expense submit keeps vendor preset failure warning after successful detail reload", async () => {
  const saved = {
    requestNo: "REQ-2026-09-0001",
    status: "pending_approval",
    evidenceFiles: {},
    rawFiles: [],
    payload: {
      accountingMonth: "2026-09",
      requestType: "reimbursement",
      requesterName: "ผู้ขอ",
      businessPurpose: "ทดสอบ",
      paymentTargetName: "ร้านทดสอบ",
      expenseLines: [{ description: "ของทดสอบ", amountBeforeVat: "10", vatAmount: "0", withholdingTax: "0" }],
    },
  };
  const { elements, form } = await setupExpenseRequestSandbox({ saveResponse: saved, vendorPickerFailure: true });
  form.elements.accountingMonth.value = "2026-09";
  form.elements.requesterName.value = "ผู้ขอ";
  form.elements.businessPurpose.value = "ทดสอบ";
  form.elements.paymentTargetName.value = "ร้านทดสอบ";
  elements.addLine.dispatch("click");
  const row = elements.lineItems.querySelector(".line-row");
  row.querySelector('[name="lineDescription"]').value = "ของทดสอบ";
  row.querySelector('[name="lineBeforeVat"]').value = "10";
  elements.submitRequest.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(elements.saveStatus.textContent, /บันทึกผู้ขายไม่สำเร็จ/);
  assert.match(elements.saveStatus.textContent, /vendor API unavailable/);
});

test("real expense controller selects an active vendor and submits its identity with the edited fields", async () => {
  const savedVendor = {
    id: "VENDOR-E2E-EXPENSE",
    name: "ผู้ขายจาก preset",
    taxId: "0105551234567",
    bankName: "ธนาคารตัวอย่าง",
    accountNo: "1234567890",
    paymentChannel: "โอนผ่านบัญชีบริษัท",
    defaultBusinessPurpose: "ค่าใช้จ่ายจากผู้ขาย preset",
    status: "active",
  };
  const { elements, form, capturedPayloads } = await setupExpenseRequestSandbox({
    vendorPickerVendors: [savedVendor],
    saveResponse: { requestNo: "REQ-2026-09-0001", status: "draft", pdfFiles: [] },
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  elements.vendorPresetSelect.value = savedVendor.id;
  elements.vendorPresetSelect.dispatch("change");
  assert.equal(form.elements.paymentTargetName.value, savedVendor.name);
  assert.equal(form.elements.paymentBankName.value, savedVendor.bankName);
  assert.equal(form.elements.businessPurpose.value, savedVendor.defaultBusinessPurpose);
  assert.equal(form.dataset.vendorId, savedVendor.id);

  form.elements.requestTitle.value = "เอกสารจาก expense picker";
  form.elements.requesterName.value = "ผู้ทดสอบ";
  form.elements.businessPurpose.value = "ทดสอบ picker";
  const line = form.querySelector('input[name="lineDescription"]');
  const amount = form.querySelector('input[name="lineBeforeVat"]');
  line.value = "สินค้า";
  amount.value = "100";
  elements.saveDraft.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(capturedPayloads.at(-1).vendorId, savedVendor.id);
  assert.equal(capturedPayloads.at(-1).paymentTargetName, savedVendor.name);
});

test("expense submit keeps the selected request type while mutation controls are disabled", async () => {
  const saved = {
    requestNo: "REQ-2026-09-0001",
    status: "pending_approval",
    evidenceFiles: {},
    rawFiles: [],
    payload: {
      accountingMonth: "2026-09",
      requestType: "reimbursement",
      requesterName: "ผู้ขอ",
      businessPurpose: "ทดสอบประเภทคำขอ",
      paymentTargetName: "ร้านทดสอบ",
      expenseLines: [{ description: "ของทดสอบ", amountBeforeVat: "10", vatAmount: "0", withholdingTax: "0" }],
    },
  };
  const { elements, form, capturedPayloads } = await setupExpenseRequestSandbox({ saveResponse: saved });
  form.elements.accountingMonth.value = "2026-09";
  form.elements.requesterName.value = "ผู้ขอ";
  form.elements.businessPurpose.value = "ทดสอบประเภทคำขอ";
  form.elements.paymentTargetName.value = "ร้านทดสอบ";
  const row = form.querySelector(".line-row");
  row.querySelector('[name="lineDescription"]').value = "ของทดสอบ";
  row.querySelector('[name="lineBeforeVat"]').value = "10";

  elements.submitRequest.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(capturedPayloads.at(-1).requestType, "reimbursement");
});

test("expense controller restores fields from a flattened Supabase detail response", async () => {
  const cloudResponse = {
    requestNo: "REQ-2026-09-0001",
    status: "draft",
    accountingMonth: "2026-09",
    requestTitle: "ค่าแพ็คสินค้า",
    requestType: "reimbursement",
    requesterName: "ผู้ขอ",
    businessPurpose: "ซื้อวัสดุแพ็คสินค้า",
    paymentTargetName: "ผู้ขายจาก Supabase",
    expenseLines: [{ description: "กล่อง", amountBeforeVat: "100", vatAmount: "0", withholdingTax: "0" }],
    evidenceFiles: {},
    rawFiles: [],
  };
  const { elements, form } = await setupExpenseRequestSandbox({ saveResponse: cloudResponse });
  form.elements.accountingMonth.value = "2026-09";
  form.elements.requestTitle.value = cloudResponse.requestTitle;
  form.elements.requesterName.value = cloudResponse.requesterName;
  form.elements.businessPurpose.value = cloudResponse.businessPurpose;
  form.elements.paymentTargetName.value = cloudResponse.paymentTargetName;
  const row = form.querySelector(".line-row");
  row.querySelector('[name="lineDescription"]').value = "กล่อง";
  row.querySelector('[name="lineBeforeVat"]').value = "100";

  elements.saveDraft.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(form.elements.requesterName.value, cloudResponse.requesterName);
  assert.equal(form.elements.businessPurpose.value, cloudResponse.businessPurpose);
  assert.equal(form.elements.paymentTargetName.value, cloudResponse.paymentTargetName);
  assert.equal(elements.errors.textContent, "");
});

test("expense controller renders an old inactive vendor snapshot when no active preset is available", async () => {
  const oldSnapshot = {
    name: "ผู้ขายเก่าจาก snapshot",
    taxId: "0105550000001",
    bankName: "ธนาคารเดิม",
    accountNo: "0001112222",
    paymentChannel: "โอนบัญชีเดิม",
  };
  const { elements, form } = await setupExpenseRequestSandbox({
    search: "?requestNo=REQ-2026-09-0099",
    vendorPickerVendors: [],
    saveResponse: {
      requestNo: "REQ-2026-09-0099",
      status: "draft",
      payload: {
        requestNo: "REQ-2026-09-0099",
        status: "draft",
        accountingMonth: "2026-09",
        requestType: "direct_payment",
        requesterName: "ผู้ทดสอบ",
        requestTitle: "เอกสารเก่า",
        businessPurpose: "ทดสอบ snapshot",
        paymentTargetName: oldSnapshot.name,
        paymentBankName: oldSnapshot.bankName,
        paymentAccountNo: oldSnapshot.accountNo,
        paymentChannel: oldSnapshot.paymentChannel,
        vendorId: "VENDOR-INACTIVE",
        vendorSnapshot: oldSnapshot,
        expenseLines: [{ description: "สินค้าเก่า", amountBeforeVat: "100" }],
      },
      evidenceFiles: {},
    },
  });

  assert.equal(form.elements.paymentTargetName.value, oldSnapshot.name);
  assert.equal(form.elements.paymentBankName.value, oldSnapshot.bankName);
  assert.equal(form.elements.paymentAccountNo.value, oldSnapshot.accountNo);
  assert.equal(form.dataset.vendorId, "VENDOR-INACTIVE");
  assert.equal(elements.vendorPresetSelect.value, "", "inactive vendor is not offered as a new selection");
});
