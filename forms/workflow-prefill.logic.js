// Cross-document prefill (Task 6). One canonical transaction context instead
// of N-by-N pairwise mappings: every document kind gets exactly two small
// adapters (toWorkflowContext / applyWorkflowContext) instead of the 42
// pairwise mappings seven kinds would otherwise need.
//
// This module must be pure: no filesystem, no network, no `new Date()`. It is
// also loaded as a plain classic <script> in the browser (see
// forms/workflow-document.logic.browser.js's `window.WorkflowPrefillLogic`
// usage), so — like workflow-document.logic.js — it must never call
// `require(...)` at module-load time; resolveWorkflowLogic() below resolves
// workflow.logic.js lazily, at call time, exactly like that sibling file does.

function resolveWorkflowLogic() {
  if (typeof module !== "undefined" && module.exports) {
    return require("./workflow.logic.js");
  }
  return typeof window !== "undefined" ? window.WorkflowLogic : undefined;
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function toCents(value) {
  const text = cleanText(value).replace(/,/g, "");
  if (!text) return 0;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 100);
}

function money(cents) {
  return (cents / 100).toFixed(2);
}

// Copies `value` onto `patch[key]` only when the source group actually
// supplied it. compactGroup() (above) never puts a blank field onto a
// context group in the first place, so `value === undefined` here means
// "this source document has no such field" (e.g. expense_request's payee
// group never has a `taxId`) -- not "the field happened to be blank". Using
// `value ?? ""` instead of this guard was the bug: it manufactured an empty
// string for a field the source never supplied, which the shared banner
// (forms/workflow-prefill-banner.browser.js) then wrote onto the form *and*
// tagged with a "นำมาจาก <doc>" badge, claiming a value had been carried
// over onto a field that was actually just blank. Leaving the key out of
// the patch entirely lets the banner's own `patch[fieldName] === undefined`
// check skip both the write and the badge, exactly as it already does for
// an unticked group.
function copyIfSupplied(patch, key, value) {
  if (value !== undefined) patch[key] = value;
}

// The three groups a user ticks independently in the UI (Task 4/Task 7).
// `parties` and `sources` are not here: `parties` always rides along
// automatically whenever a source document supplies it (see
// applyWorkflowPrefillGroups below), and `sources` is UI metadata, not a
// user-tickable group. There is deliberately no `totals` group (D10): every
// kind recomputes its own totals from its own lines when it saves.
const PREFILL_GROUPS = ["payee", "purpose", "lines"];

// Kept as a per-kind map (rather than one flat array) purely so a future
// document kind that genuinely cannot support one of these groups has
// somewhere to say so. Today every entry is identical (D10): expense_request
// used to be excluded from `lines` and was the only kind eligible for a
// `totals` group, but the product owner rejected that in favor of
// expense_request mapping line-by-line like every other kind.
const RECEIVABLE_PREFILL_GROUPS = {
  expense_request: ["payee", "purpose", "lines"],
  substitute_receipt: ["payee", "purpose", "lines"],
  purchase_order: ["payee", "purpose", "lines"],
  payment_voucher: ["payee", "purpose", "lines"],
  cash_spend_declaration: ["payee", "purpose", "lines"],
  payee_acknowledgement: ["payee", "purpose", "lines"],
  goods_receipt: ["payee", "purpose", "lines"],
};

// Builds a group object containing only the fields that are actually
// non-blank, and returns undefined (skip the group key entirely) when none of
// them are. This is what makes e.g. a substitute_receipt with a blank
// receiptTitle produce a `purpose` group with only `businessPurpose`, not
// `{ title: "", businessPurpose: "..." }`. Never-auto-copied fields
// (documentNo, documentDate, status, statusHistory, completedAt, completedBy,
// signatures, evidence/raw files) are enforced structurally: this helper (and
// the per-kind field lists that call it) simply never reads them onto the
// context, so there is no separate filter list to bypass.
function compactGroup(fields) {
  const result = {};
  for (const [key, value] of Object.entries(fields)) {
    const text = cleanText(value);
    if (text) result[key] = text;
  }
  return Object.keys(result).length ? result : undefined;
}

function attachVendorMetadata(group, payload = {}) {
  if (!group) return group;
  const result = { ...group };
  const vendorId = cleanText(payload.vendorId);
  if (vendorId) result.vendorId = vendorId;
  if (payload.vendorSnapshot && typeof payload.vendorSnapshot === "object") {
    result.vendorSnapshot = { ...payload.vendorSnapshot };
  }
  return result;
}

function copyVendorMetadata(patch, payee = {}) {
  if (cleanText(payee.vendorId)) patch.vendorId = cleanText(payee.vendorId);
  if (payee.vendorSnapshot && typeof payee.vendorSnapshot === "object") {
    patch.vendorSnapshot = { ...payee.vendorSnapshot };
  }
}

// ---------------------------------------------------------------------------
// expense_request
// ---------------------------------------------------------------------------

function expenseRequestToWorkflowContext(payload = {}) {
  const context = {};

  const payee = compactGroup({
    name: payload.paymentTargetName,
    bankName: payload.paymentBankName,
    accountNo: payload.paymentAccountNo,
  });
  if (payee) context.payee = attachVendorMetadata(payee, payload);

  const purpose = compactGroup({
    title: payload.requestTitle,
    businessPurpose: payload.businessPurpose,
  });
  if (purpose) context.purpose = purpose;

  const parties = compactGroup({
    requesterName: payload.requesterName,
    requesterRole: payload.requesterRole,
  });
  if (parties) context.parties = parties;

  const expenseLines = Array.isArray(payload.expenseLines) ? payload.expenseLines : [];
  const lines = expenseLines.map((line) => {
    const base = money(toCents(line.amountBeforeVat));
    const vat = money(toCents(line.vatAmount));
    const gross = money(toCents(base) + toCents(vat));
    const hasVat = line.vatAmount !== undefined && line.vatAmount !== null && cleanText(line.vatAmount) !== "";
    return {
      description: cleanText(line.description), quantity: "1",
      unitCost: base, lineTotal: gross, stockSkuId: "",
      vatMode: hasVat ? "manual" : "unspecified", vatRate: null,
      amountBeforeVat: hasVat ? base : null, vatAmount: hasVat ? vat : null,
      withholdingTax: money(toCents(line.withholdingTax)),
    };
  });
  if (lines.length) context.lines = lines;

  return context;
}

function applyWorkflowContextToExpenseRequest(context = {}, groups = []) {
  const patch = {};

  if (groups.includes("payee") && context.payee) {
    copyIfSupplied(patch, "paymentTargetName", context.payee.name);
    copyIfSupplied(patch, "paymentBankName", context.payee.bankName);
    copyIfSupplied(patch, "paymentAccountNo", context.payee.accountNo);
    copyVendorMetadata(patch, context.payee);
  }

  if (groups.includes("purpose") && context.purpose) {
    copyIfSupplied(patch, "requestTitle", context.purpose.title);
    copyIfSupplied(patch, "businessPurpose", context.purpose.businessPurpose);
  }

  if (groups.includes("lines") && Array.isArray(context.lines)) {
    patch.expenseLines = context.lines.map((line) => {
      const known = line.vatMode && line.vatMode !== "unspecified" && line.amountBeforeVat != null && line.vatAmount != null;
      return {
        description: cleanText(line.description),
        amountBeforeVat: known ? line.amountBeforeVat : (line.lineTotal ?? "0.00"),
        vatAmount: known ? line.vatAmount : "",
        withholdingTax: line.withholdingTax || "0.00",
        ...(known ? {} : { vatConfirmationRequired: true }),
      };
    });
  }

  // `parties` always rides along when present, regardless of which of the
  // three tickable groups the caller requested.
  if (context.parties) {
    copyIfSupplied(patch, "requesterName", context.parties.requesterName);
    copyIfSupplied(patch, "requesterRole", context.parties.requesterRole);
  }

  return patch;
}

// ---------------------------------------------------------------------------
// substitute_receipt
// ---------------------------------------------------------------------------

function substituteReceiptLineToCanonical(line = {}) {
  return {
    description: cleanText(line.description),
    quantity: cleanText(line.quantity),
    unitCost: cleanText(line.unitCost),
    lineTotal: cleanText(line.lineTotal),
    stockSkuId: cleanText(line.stockSkuId),
  };
}

function substituteReceiptToWorkflowContext(payload = {}) {
  const context = {};

  const payee = compactGroup({
    name: payload.payeeName,
    taxId: payload.payeeTaxId,
  });
  if (payee) context.payee = attachVendorMetadata(payee, payload);

  const purpose = compactGroup({
    title: payload.receiptTitle,
    businessPurpose: payload.businessPurpose,
  });
  if (purpose) context.purpose = purpose;

  const lines = (Array.isArray(payload.lines) ? payload.lines : []).map(substituteReceiptLineToCanonical);
  if (lines.length) context.lines = lines;

  // substitute_receipt has no requester field at all, so `parties` is never
  // set for this kind.
  return context;
}

function applyWorkflowContextToSubstituteReceipt(context = {}, groups = []) {
  const patch = {};

  if (groups.includes("payee") && context.payee) {
    copyIfSupplied(patch, "payeeName", context.payee.name);
    copyIfSupplied(patch, "payeeTaxId", context.payee.taxId);
    copyVendorMetadata(patch, context.payee);
  }

  if (groups.includes("purpose") && context.purpose) {
    copyIfSupplied(patch, "receiptTitle", context.purpose.title);
    copyIfSupplied(patch, "businessPurpose", context.purpose.businessPurpose);
  }

  if (groups.includes("lines") && Array.isArray(context.lines)) {
    patch.lines = context.lines.map((line) => {
      const mapped = substituteReceiptLineToCanonical(line);
      if (line.vatMode && line.vatMode !== "unspecified") {
        const quantity = Number(line.quantity);
        const gross = toCents(line.lineTotal);
        // This form only has a two-decimal unit price. Never silently round
        // away VAT or withholding when it cannot represent the source money.
        if (!Number.isSafeInteger(quantity) || quantity <= 0 || gross % quantity !== 0 || toCents(line.withholdingTax) !== 0) {
          throw new Error("ไม่สามารถคัดลอกรายการนี้เป็นราคาต่อหน่วยได้พอดี กรุณากรอกใบรับรองแทนใบเสร็จโดยตรวจสอบยอดจ่ายจริง หรือยกเลิกเลือกกลุ่มรายการ");
        }
        mapped.unitCost = money(gross / quantity);
        mapped.lineTotal = money(gross);
      }
      return mapped;
    });
  }

  // No requester field on substitute_receipt — `parties` is never applied.
  return patch;
}

// ---------------------------------------------------------------------------
// the five generic workflow-document shell kinds: purchase_order,
// payment_voucher, cash_spend_declaration, payee_acknowledgement,
// goods_receipt. They all read/write an identical payload shape (Task 4's
// buildWorkflowDocumentPayload), so they share one implementation and are
// only exported under five separate names because WORKFLOW_CONTEXT_ADAPTERS
// dispatches on documentKind.
// ---------------------------------------------------------------------------

function workflowDocumentShellLineToCanonical(line = {}) {
  const result = {
    description: cleanText(line.description), quantity: cleanText(line.quantity),
    unitCost: cleanText(line.unitCost), lineTotal: cleanText(line.lineTotal),
    stockSkuId: cleanText(line.stockSkuId),
  };
  // Absence on old documents remains absence, rather than an invented zero.
  if (line.vatMode) {
    for (const field of ["vatMode", "vatRate", "amountBeforeVat", "vatAmount", "withholdingTax", "netPayment"]) {
      if (line[field] !== undefined) result[field] = line[field];
    }
  }
  return result;
}

function workflowDocumentShellToContext(payload = {}) {
  const context = {};

  // The lightweight shell has no taxId/address/bankName/accountNo fields — a
  // known limitation of the generic shell, not of this adapter.
  const payee = compactGroup({ name: payload.payeeName });
  if (payee) context.payee = attachVendorMetadata(payee, payload);

  const purpose = compactGroup({
    title: payload.title,
    businessPurpose: payload.businessPurpose,
  });
  if (purpose) context.purpose = purpose;

  const parties = compactGroup({ requesterName: payload.requesterName, requesterRole: payload.requesterRole });
  if (parties) context.parties = parties;

  const lines = (Array.isArray(payload.lines) ? payload.lines : []).map(workflowDocumentShellLineToCanonical);
  if (lines.length) context.lines = lines;

  return context;
}

function applyWorkflowContextToWorkflowDocumentShell(context = {}, groups = []) {
  const patch = {};

  if (groups.includes("payee") && context.payee) {
    copyIfSupplied(patch, "payeeName", context.payee.name);
    copyVendorMetadata(patch, context.payee);
  }

  if (groups.includes("purpose") && context.purpose) {
    copyIfSupplied(patch, "title", context.purpose.title);
    copyIfSupplied(patch, "businessPurpose", context.purpose.businessPurpose);
  }

  if (groups.includes("lines") && Array.isArray(context.lines)) {
    patch.lines = context.lines.map(workflowDocumentShellLineToCanonical);
  }

  if (context.parties) {
    copyIfSupplied(patch, "requesterName", context.parties.requesterName);
    copyIfSupplied(patch, "requesterRole", context.parties.requesterRole);
  }

  return patch;
}

// goods_receipt starts with the source quantity as an editable default. The
// user can still reduce it when the delivery is short; keeping the value here
// makes the normal full-delivery workflow complete without retyping quantities.
function applyWorkflowContextToGoodsReceipt(context = {}, groups = []) {
  const patch = applyWorkflowContextToWorkflowDocumentShell(context, groups);
  if (Array.isArray(patch.lines)) {
    patch.lines = patch.lines.map((line) => ({
      ...line,
      ...(line.vatMode ? { withholdingTax: "0.00" } : {}),
      ...(line.vatMode === "manual" ? { vatAmount: "" } : {}),
    }));
  }
  return patch;
}

const purchaseOrderToWorkflowContext = workflowDocumentShellToContext;
const paymentVoucherToWorkflowContext = workflowDocumentShellToContext;
const cashSpendDeclarationToWorkflowContext = workflowDocumentShellToContext;
const payeeAcknowledgementToWorkflowContext = workflowDocumentShellToContext;
const goodsReceiptToWorkflowContext = workflowDocumentShellToContext;

const applyWorkflowContextToPurchaseOrder = applyWorkflowContextToWorkflowDocumentShell;
const applyWorkflowContextToPaymentVoucher = applyWorkflowContextToWorkflowDocumentShell;
const applyWorkflowContextToCashSpendDeclaration = applyWorkflowContextToWorkflowDocumentShell;
const applyWorkflowContextToPayeeAcknowledgement = applyWorkflowContextToWorkflowDocumentShell;

// ---------------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------------

const WORKFLOW_CONTEXT_ADAPTERS = {
  expense_request: {
    toWorkflowContext: expenseRequestToWorkflowContext,
    applyWorkflowContext: applyWorkflowContextToExpenseRequest,
  },
  substitute_receipt: {
    toWorkflowContext: substituteReceiptToWorkflowContext,
    applyWorkflowContext: applyWorkflowContextToSubstituteReceipt,
  },
  purchase_order: {
    toWorkflowContext: purchaseOrderToWorkflowContext,
    applyWorkflowContext: applyWorkflowContextToPurchaseOrder,
  },
  payment_voucher: {
    toWorkflowContext: paymentVoucherToWorkflowContext,
    applyWorkflowContext: applyWorkflowContextToPaymentVoucher,
  },
  cash_spend_declaration: {
    toWorkflowContext: cashSpendDeclarationToWorkflowContext,
    applyWorkflowContext: applyWorkflowContextToCashSpendDeclaration,
  },
  payee_acknowledgement: {
    toWorkflowContext: payeeAcknowledgementToWorkflowContext,
    applyWorkflowContext: applyWorkflowContextToPayeeAcknowledgement,
  },
  goods_receipt: {
    toWorkflowContext: goodsReceiptToWorkflowContext,
    applyWorkflowContext: applyWorkflowContextToGoodsReceipt,
  },
};

// ---------------------------------------------------------------------------
// context builder + group applier
// ---------------------------------------------------------------------------

function isGroupNonEmpty(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (!value || typeof value !== "object") return false;
  return Object.values(value).some((field) => field !== undefined && field !== null && field !== "");
}

// Precedence: the most recently `completed` child document wins per group; an
// earlier `completed` document only fills a group that no later `completed`
// document supplied. Only documents whose *workflow* status
// (normalizeDocumentWorkflowStatus, Task 2 — not native status) is
// "completed" are ever used as a source.
//
// Recency is the document's `workflowStepId` ("step-001", "step-002", …),
// NOT `completedAt`. Workflow order is the authoritative source precedence;
// timestamps may be missing on legacy records or equal in deterministic test
// fixtures. workflowStepId sorts lexicographically into template order, and a
// separate binding rule already forces documents to be produced in strict
// template order (a step after the first incomplete step is `blocked`) — so
// step order IS completion order, deterministically, with no dependence on
// whether a clock value was ever stamped. Do not switch this back to
// completedAt.
//
// Sources are sorted by workflowStepId descending (latest step first) and
// only fill a group that is still empty, which is precedence stated the
// other way around: the first (latest) source to supply a non-empty group
// wins, and earlier sources fill only what's left empty. Documents with no
// workflowStepId (or an equal one) fall back to descending array index —
// callers pass documents in template step order, so a later array position
// is a later step.
function buildWorkflowPrefillContext(childDocuments = [], targetDocumentKind, options = {}) {
  const normalizeDocumentWorkflowStatus = resolveWorkflowLogic()?.normalizeDocumentWorkflowStatus;

  const context = { payee: {}, purpose: {}, lines: [], parties: {} };
  const sources = {};
  let receiptDate = "";

  const completedInOrder = childDocuments
    .map((doc, index) => ({ doc, index, normalized: normalizeDocumentWorkflowStatus(doc) }))
    .filter((entry) => entry.normalized.workflowStatus === "completed")
    .sort((a, b) => {
      const left = a.doc.workflowStepId || "";
      const right = b.doc.workflowStepId || "";
      if (left === right) return b.index - a.index;
      return left > right ? -1 : 1;
    });

  for (const { doc, normalized } of completedInOrder) {
    const adapter = WORKFLOW_CONTEXT_ADAPTERS[doc.documentKind];
    if (!adapter) continue;
    if (targetDocumentKind === "substitute_receipt" && !receiptDate) {
      receiptDate = cleanText(doc.documentDate || doc.expenseDate || doc.receiptDate);
    }
    const partial = adapter.toWorkflowContext(doc);
    for (const group of ["payee", "purpose", "parties"]) {
      if (!sources[group] && isGroupNonEmpty(partial[group])) {
        context[group] = partial[group];
        sources[group] = normalized.documentNo;
      }
    }
    if (!sources.lines && isGroupNonEmpty(partial.lines)) {
      context.lines = partial.lines;
      sources.lines = normalized.documentNo;
    }
  }

  return { context, sources, ...(receiptDate ? { receiptDate } : {}) };
}

// Filters the requested groups down to the ones the target kind can actually
// receive, always folds `parties` in when present (never user-tickable), and
// delegates the actual field mapping to that kind's own applyWorkflowContext.
function applyWorkflowPrefillGroups(context, targetDocumentKind, groups = []) {
  const adapter = WORKFLOW_CONTEXT_ADAPTERS[targetDocumentKind];
  if (!adapter) return {};
  const receivable = RECEIVABLE_PREFILL_GROUPS[targetDocumentKind] || [];
  const requested = groups.filter((group) => receivable.includes(group));
  const filteredContext = {
    ...Object.fromEntries(requested.map((group) => [group, context[group]])),
    // buildWorkflowPrefillContext seeds context.parties as {} when no source
    // document ever supplied one (e.g. every source is a substitute_receipt,
    // which never emits parties), so a plain `context.parties` here would
    // fold that empty object in as if it were real data — the applier's own
    // `if (context.parties)` guard treats {} as truthy, so it happily writes
    // out an empty requesterName/requesterRole and clears whatever the user
    // had already typed. Only fold parties in when it actually has fields.
    ...(isGroupNonEmpty(context.parties) ? { parties: context.parties } : {}),
  };
  return adapter.applyWorkflowContext(filteredContext, requested);
}

const WorkflowPrefillLogic = {
  PREFILL_GROUPS,
  RECEIVABLE_PREFILL_GROUPS,
  WORKFLOW_CONTEXT_ADAPTERS,
  expenseRequestToWorkflowContext,
  applyWorkflowContextToExpenseRequest,
  substituteReceiptToWorkflowContext,
  applyWorkflowContextToSubstituteReceipt,
  purchaseOrderToWorkflowContext,
  applyWorkflowContextToPurchaseOrder,
  paymentVoucherToWorkflowContext,
  applyWorkflowContextToPaymentVoucher,
  cashSpendDeclarationToWorkflowContext,
  applyWorkflowContextToCashSpendDeclaration,
  payeeAcknowledgementToWorkflowContext,
  applyWorkflowContextToPayeeAcknowledgement,
  goodsReceiptToWorkflowContext,
  applyWorkflowContextToGoodsReceipt,
  buildWorkflowPrefillContext,
  applyWorkflowPrefillGroups,
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = WorkflowPrefillLogic;
} else {
  window.WorkflowPrefillLogic = WorkflowPrefillLogic;
}
