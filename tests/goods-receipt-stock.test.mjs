import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { createTestSession, sessionCookie } from "../e2e/fixtures/auth.fixture.mjs";
import inventoryLogic from "../forms/inventory.logic.js";
import serverLogic from "../forms/local-server.logic.js";
import workflowLogic from "../forms/workflow.logic.js";
import workflowDocumentLogic from "../forms/workflow-document.logic.js";

const TEMPLATE = "stock_no_tax_invoice_company_bank";
const RECEIVED_DATE = "2026-09-21";

async function withStockWorkflow(run) {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-goods-receipt-"));
  try {
    const product = inventoryLogic.createProduct(rootDir, { productCode: "GR", name: "สินค้า GR", category: "เสื้อ" });
    const sku = inventoryLogic.createStockSku(rootDir, { productId: product.id, sku: "GR-M", defaultUnitCost: "100" });
    const transaction = await serverLogic.startWorkflowTransaction({
      rootDir, templateId: TEMPLATE, accountingMonth: "2026-09", title: "ซื้อสต๊อก", now: () => "2026-09-20T08:00:00.000Z",
    });
    await run({ rootDir, sku, transaction, step: workflowLogic.stockReceivingStep(transaction) });
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

async function saveGoodsReceipt({ rootDir, sku, transaction, step }, { sequence = "1", ...overrides } = {}) {
  const payload = workflowDocumentLogic.buildWorkflowDocumentPayload({
    documentKind: "goods_receipt",
    sequence,
    accountingMonth: "2026-09",
    documentDate: "2026-09-21",
    receivedDate: RECEIVED_DATE,
    title: "รับสินค้า",
    businessPurpose: "รับสินค้าเข้าคลัง",
    transactionNo: transaction.transactionNo,
    workflowTemplateId: transaction.workflowTemplateId,
    workflowStepId: step.stepId,
    lines: [{ stockSkuId: String(sku.id), sku: sku.sku, description: "สินค้า GR", quantity: "4", unitCost: "125" }],
    ...overrides,
  });
  await serverLogic.saveWorkflowDocument({ rootDir, payload, uploads: [] });
  return payload.documentNo;
}

async function approve(rootDir, documentNo) {
  await serverLogic.submitWorkflowDocument({ rootDir, documentKind: "goods_receipt", documentNo });
  await serverLogic.approveWorkflowDocument({ rootDir, documentKind: "goods_receipt", documentNo });
}

const complete = (rootDir, documentNo, extra = {}) => serverLogic.completeWorkflowDocument({
  rootDir, documentKind: "goods_receipt", documentNo, completedBy: "คลัง", ...extra,
});
const onHand = (rootDir, sku) => inventoryLogic.getStockCard(rootDir, sku.id).balance.quantityOnHand;
const status = async (rootDir, documentNo) => (await serverLogic.getWorkflowDocument(rootDir, "goods_receipt", documentNo)).payload.status;

// Same contract as the Supabase repository: replaying one idempotency key with
// the same goods returns the first movement, with other goods it is refused.
function fakeCloudInventory() {
  const rows = [];
  let queue = Promise.resolve();
  return {
    rows,
    listStockMovementsByReference: async (type, no) => rows.filter((row) => row.referenceType === type && row.referenceNo === no),
    applyStockMovements: (records) => (queue = queue.catch(() => {}).then(() => records.map((record) => {
      const existing = rows.find((row) => row.idempotencyKey === record.idempotencyKey);
      if (existing) {
        if (["stockSkuId", "quantity", "unitCost", "movementDate", "referenceNo"].some((key) => String(existing[key]) !== String(record[key]))) {
          throw Object.assign(new Error("conflict"), { code: "IDEMPOTENCY_CONFLICT" });
        }
        return existing;
      }
      const row = { ...record, id: rows.length + 1 };
      rows.push(row);
      return row;
    }))),
  };
}

test("only a new stock workflow stamps its goods receipt as the stock step", () => {
  const start = (documentSteps) => workflowLogic.buildWorkflowTransactionPayload({
    sequence: 1, accountingMonth: "2026-09", title: "x", template: { templateId: "t", name: "t", documentSteps },
  });
  const purchase = { stepId: "s", documentKind: "substitute_receipt", receiptType: "stock_purchase" };
  const goods = { stepId: "g", documentKind: "goods_receipt" };
  assert.equal(workflowLogic.stockReceivingStep(start([purchase, goods]))?.stepId, "g");
  for (const [label, steps] of [
    ["no goods receipt", [purchase]],
    ["no stock purchase", [{ ...purchase, receiptType: "general_expense" }, goods]],
    ["goods receipt first", [goods, purchase]],
    ["two goods receipts", [purchase, goods, { ...goods, stepId: "g2" }]],
    ["a stamp declared by the template", [{ ...goods, receivesStock: true }]],
  ]) assert.equal(workflowLogic.stockReceivingStep(start(steps)), null, label);
  assert.equal(workflowLogic.stockReceivingStep({ templateSnapshot: { documentSteps: [purchase, goods] } }), null, "a transaction from before the rule");
});

test("goods receipt validation needs a real past date, a SKU, a quantity and a cost", () => {
  const line = { stockSkuId: "7", description: "x", quantity: "3", unitCost: "100" };
  const errors = (payload) => workflowDocumentLogic.validateGoodsReceiptStock(payload, "2026-09-21");
  assert.deepEqual(errors({ receivedDate: "2026-09-21", lines: [line] }), []);
  assert.match(errors({ lines: [line] }).join(), /ระบุวันที่รับสินค้าจริง/);
  assert.match(errors({ receivedDate: "2026-02-30", lines: [line] }).join(), /ระบุวันที่รับสินค้าจริง/);
  assert.match(errors({ receivedDate: "2026-09-22", lines: [line] }).join(), /อนาคต/);
  assert.match(errors({ receivedDate: "2026-09-21", lines: [] }).join(), /อย่างน้อย 1/);
  assert.match(errors({ receivedDate: "2026-09-21", lines: [{ ...line, stockSkuId: "" }] }).join(), /เลือก Stock SKU/);
  assert.match(errors({ receivedDate: "2026-09-21", lines: [{ ...line, quantity: "0" }] }).join(), /จำนวนที่รับจริง/);
  assert.match(errors({ receivedDate: "2026-09-21", lines: [{ ...line, unitCost: "0" }] }).join(), /ราคาต่อหน่วย/);
});

test("the VAT paid is part of the stock cost while the company is not VAT registered", () => {
  const [line] = workflowDocumentLogic.goodsReceiptStockLines({
    lines: [{ stockSkuId: "7", description: "x", quantity: "2", unitCost: "100", vatMode: "exclusive", vatAmount: "14" }],
  });
  assert.equal(line.unitCost, "107.00");
});

test("a completed goods receipt adds stock once, even when pressed repeatedly or at the same time", () => withStockWorkflow(async (context) => {
  const { rootDir, sku } = context;
  const documentNo = await saveGoodsReceipt(context);
  await approve(rootDir, documentNo);
  assert.equal(onHand(rootDir, sku), 0, "approval alone leaves the stock unchanged");

  const [first] = await Promise.all([complete(rootDir, documentNo), complete(rootDir, documentNo), complete(rootDir, documentNo)]);
  await complete(rootDir, documentNo);
  assert.equal(first.status, "completed");
  assert.equal(onHand(rootDir, sku), 4);
  const movements = inventoryLogic.listStockMovementsByReference(rootDir, "goods_receipt", documentNo);
  assert.equal(movements.length, 1);
  assert.equal(movements[0].movementDate, RECEIVED_DATE);

  const saved = (await serverLogic.getWorkflowDocument(rootDir, "goods_receipt", documentNo)).payload;
  assert.equal(saved.receivedDate, RECEIVED_DATE);
  assert.deepEqual(saved.stockReceipt.movementIds, [movements[0].id]);
  assert.equal(saved.stockReceipt.receivedBy, "คลัง");
}));

test("two goods receipts of one workflow cannot both add stock", () => withStockWorkflow(async (context) => {
  const { rootDir, sku } = context;
  const documents = [await saveGoodsReceipt(context), await saveGoodsReceipt(context, { sequence: "2" })];
  for (const documentNo of documents) await approve(rootDir, documentNo);
  const results = await Promise.allSettled(documents.map((documentNo) => complete(rootDir, documentNo)));
  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
  assert.match(results.find((result) => result.status === "rejected").reason.message, /รับสินค้าเข้าคลังด้วยใบรับของ GR-.* แล้ว/);
  assert.equal(onHand(rootDir, sku), 4);
}));

test("a goods receipt that is incomplete or on the wrong step is refused before any stock moves", () => withStockWorkflow(async (context) => {
  const { rootDir, sku } = context;
  const submit = (documentNo) => serverLogic.submitWorkflowDocument({ rootDir, documentKind: "goods_receipt", documentNo });
  await assert.rejects(submit(await saveGoodsReceipt(context, { receivedDate: "" })), /วันที่รับสินค้าจริง/);
  await assert.rejects(submit(await saveGoodsReceipt(context, { sequence: "2", lines: [{ description: "x", quantity: "1", unitCost: "1" }] })), /เลือก Stock SKU/);
  await assert.rejects(submit(await saveGoodsReceipt(context, { sequence: "3", workflowStepId: "step-001" })), /ไม่ได้ผูกกับขั้นตอนรับสินค้า/);
  await assert.rejects(submit(await saveGoodsReceipt(context, { sequence: "4", transactionNo: "TXN-2026-09-9999" })), /ไม่พบธุรกรรมของใบรับของ/);
  assert.equal(onHand(rootDir, sku), 0);
}));

test("one unknown SKU leaves every line of the goods receipt unposted", () => withStockWorkflow(async (context) => {
  const { rootDir, sku } = context;
  const documentNo = await saveGoodsReceipt(context, { lines: [
    { stockSkuId: String(sku.id), description: "จริง", quantity: "4", unitCost: "125" },
    { stockSkuId: "999999", description: "ไม่มี", quantity: "1", unitCost: "10" },
  ] });
  await approve(rootDir, documentNo);
  await assert.rejects(complete(rootDir, documentNo));
  assert.equal(onHand(rootDir, sku), 0);
  assert.equal(await status(rootDir, documentNo), "approved");
}));

test("completing again after the stock was added but the document was not saved adopts that stock", () => withStockWorkflow(async (context) => {
  const { rootDir, sku } = context;
  const documentNo = await saveGoodsReceipt(context);
  await approve(rootDir, documentNo);
  inventoryLogic.createPurchaseInMovementsForReference(rootDir, {
    referenceType: "goods_receipt", referenceNo: documentNo,
    lines: [{ stockSkuId: sku.id, quantity: 4, unitCost: "125.00", movementDate: RECEIVED_DATE }],
  });
  assert.equal((await complete(rootDir, documentNo)).status, "completed");
  assert.equal(onHand(rootDir, sku), 4);
}));

test("stock already added with other quantities stops the goods receipt instead of closing it", () => withStockWorkflow(async (context) => {
  const { rootDir, sku } = context;
  const documentNo = await saveGoodsReceipt(context);
  await approve(rootDir, documentNo);
  inventoryLogic.createPurchaseInMovementsForReference(rootDir, {
    referenceType: "goods_receipt", referenceNo: documentNo,
    lines: [{ stockSkuId: sku.id, quantity: 3, unitCost: "125.00", movementDate: RECEIVED_DATE }],
  });
  await assert.rejects(complete(rootDir, documentNo), /ไม่ตรงกับรายการปัจจุบัน/);
  assert.equal(await status(rootDir, documentNo), "approved");
  assert.equal(onHand(rootDir, sku), 3);
}));

test("Cloud inventory: a retry replays, and a second receipt of the step cannot add stock", () => withStockWorkflow(async (context) => {
  const { rootDir, sku, transaction, step } = context;
  const cloud = fakeCloudInventory();
  const documentNo = await saveGoodsReceipt(context);
  await approve(rootDir, documentNo);
  await complete(rootDir, documentNo, { inventoryCloudRepository: cloud });
  await complete(rootDir, documentNo, { inventoryCloudRepository: cloud });
  assert.equal(cloud.rows.length, 1);
  assert.equal(cloud.rows[0].idempotencyKey, `goods_receipt:${transaction.transactionNo}:${step.stepId}:0`);
  assert.equal(onHand(rootDir, sku), 0, "Cloud receiving does not touch the local database");

  // Another Cloud Run instance does not know the first receipt yet.
  await assert.rejects(cloud.applyStockMovements([{ ...cloud.rows[0], referenceNo: "GR-2026-09-0002" }]), { code: "IDEMPOTENCY_CONFLICT" });
  assert.equal(cloud.rows.length, 1);
}));

test("cancelling the workflow takes the goods receipt's stock back once", () => withStockWorkflow(async (context) => {
  const { rootDir, sku, transaction } = context;
  const documentNo = await saveGoodsReceipt(context);
  await approve(rootDir, documentNo);
  await complete(rootDir, documentNo);
  assert.equal(onHand(rootDir, sku), 4);
  const cancel = () => serverLogic.cancelWorkflowTransaction({
    rootDir, transactionNo: transaction.transactionNo, confirmed: true, cancelledBy: "เจ้าของ", requestedAt: "2026-09-22T09:00:00.000Z",
    sheetDeleter: async ({ sourceKey }) => ({ sourceKey, status: "not_found", deletedCount: 0, checkedLocations: [] }),
  });
  assert.equal((await cancel()).status, "cancelled");
  assert.equal((await cancel()).status, "cancelled");
  assert.equal(onHand(rootDir, sku), 0);
}));

async function saveStockSubstituteReceipt({ rootDir, sku, transaction }) {
  const { receiptNo } = await serverLogic.saveSubstituteReceiptSubmission({
    rootDir,
    payload: {
      accountingMonth: "2026-09", receiptDate: "2026-09-20", receiptTitle: "ซื้อสต๊อก", receiptType: "stock_purchase",
      payeeName: "ผู้ขาย", businessPurpose: "ซื้อสินค้า",
      transactionNo: transaction.transactionNo, workflowTemplateId: transaction.workflowTemplateId, workflowStepId: "step-002",
      lines: [{ stockSkuId: String(sku.id), sku: sku.sku, description: "สินค้า GR", quantity: "4", unitCost: "125" }],
    },
    uploads: [{ evidenceKey: "paymentSlip", originalName: "slip.jpg", type: "image/jpeg", buffer: Buffer.from("slip") }],
  });
  await serverLogic.approveSubstituteReceipt({ rootDir, receiptNo, approvedBy: "บัญชี", expenseRecorder: async () => ({ syncStatus: "not_required" }) });
  return receiptNo;
}

test("a new workflow's substitute receipt closes on payment without stock, and refuses to receive", () => withStockWorkflow(async (context) => {
  const { rootDir, sku } = context;
  const receiptNo = await saveStockSubstituteReceipt(context);
  await assert.rejects(serverLogic.receiveSubstituteReceiptStock({ rootDir, receiptNo, receivedDate: RECEIVED_DATE, receivedBy: "คลัง" }));
  await serverLogic.completeSubstituteReceipt({ rootDir, receiptNo, completedBy: "บัญชี" });
  assert.equal(onHand(rootDir, sku), 0);
}));

test("a workflow started before the rule still receives on its substitute receipt and never twice", () => withStockWorkflow(async (context) => {
  const { rootDir, sku, transaction } = context;
  const file = join(rootDir, transaction.folderPath, "data", "workflow-transaction.json");
  const stored = JSON.parse(await readFile(file, "utf8"));
  for (const step of stored.templateSnapshot.documentSteps) delete step.receivesStock;
  await writeFile(file, JSON.stringify(stored));

  const receiptNo = await saveStockSubstituteReceipt(context);
  await assert.rejects(serverLogic.completeSubstituteReceipt({ rootDir, receiptNo, completedBy: "บัญชี" }), "the old rule receives before closing");
  await serverLogic.receiveSubstituteReceiptStock({ rootDir, receiptNo, receivedDate: RECEIVED_DATE, receivedBy: "คลัง" });
  await serverLogic.completeSubstituteReceipt({ rootDir, receiptNo, completedBy: "บัญชี" });
  assert.equal(onHand(rootDir, sku), 4);

  const documentNo = await saveGoodsReceipt(context, { receivedDate: "" });
  await approve(rootDir, documentNo);
  await complete(rootDir, documentNo);
  assert.equal(onHand(rootDir, sku), 4);
}));

test("HTTP: a client cannot fake the stock receipt, and an employee cannot add stock", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-goods-receipt-api-"));
  const secret = "x".repeat(32);
  // Nobody is named as an approver, so the role decides. Everything else stays unreachable.
  const supabase = createServer((request, response) => {
    if (!request.url.startsWith("/rest/v1/document_approver_revisions?")) return request.socket.destroy();
    response.writeHead(200, { "content-type": "application/json" }).end("[]");
  }).listen(0, "127.0.0.1");
  await once(supabase, "listening");
  const child = spawn(process.execPath, ["local-server.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env, PORT: "0", SWEET_HOUSE_ROOT_DIR: rootDir, SWEET_HOUSE_AUTH_MODE: "line", SWEET_HOUSE_SESSION_SECRET: secret,
      LINE_CHANNEL_ID: "channel-1", SUPABASE_URL: `http://127.0.0.1:${supabase.address().port}`, SUPABASE_SERVICE_ROLE_KEY: "server-key",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const port = await new Promise((resolve, reject) => {
      let output = "";
      const read = (chunk) => { output += chunk; const match = output.match(/localhost:(\d+)/); if (match) resolve(match[1]); };
      child.stdout.on("data", read); child.stderr.on("data", read);
      child.once("exit", () => reject(new Error(output)));
    });
    const call = async (role, route, body, method = "POST") => {
      const { name, value } = sessionCookie(createTestSession({ userId: role, lineUserId: role, role, secret }));
      const form = body instanceof FormData;
      const response = await fetch(`http://localhost:${port}${route}`, {
        method, headers: { cookie: `${name}=${value}`, ...(form ? {} : { "content-type": "application/json" }) },
        body: method === "GET" ? undefined : form ? body : JSON.stringify(body || {}),
      });
      return { status: response.status, body: await response.json() };
    };
    const ok = async (...args) => { const result = await call(...args); assert.ok(result.status < 300, `${args[1]}: ${JSON.stringify(result.body)}`); return result.body; };

    const { product } = await ok("owner", "/api/inventory/products", { productCode: "HTTP", name: "สินค้า", category: "เสื้อ" });
    const { stockSku } = await ok("owner", "/api/inventory/stock-skus", { productId: product.id, sku: "HTTP-M", defaultUnitCost: "100" });
    const transaction = await ok("employee", "/api/workflow-transactions", { templateId: TEMPLATE, accountingMonth: "2026-09", title: "ซื้อ" });
    const step = transaction.templateSnapshot.documentSteps.at(-1);
    const form = new FormData();
    form.append("payload", JSON.stringify({
      documentKind: "goods_receipt", accountingMonth: "2026-09", documentDate: "2026-09-21", receivedDate: RECEIVED_DATE, title: "รับ",
      businessPurpose: "รับสินค้า", transactionNo: transaction.transactionNo, workflowStepId: step.stepId,
      stockReceipt: { movementIds: [1], receivedBy: "ปลอม" },
      lines: [{ stockSkuId: String(stockSku.id), sku: stockSku.sku, description: "x", quantity: "2", unitCost: "50" }],
    }));
    const { documentNo } = await ok("employee", "/api/workflow-documents", form);
    const route = `/api/workflow-documents/goods_receipt/${documentNo}`;
    const saved = await ok("employee", route, null, "GET");
    assert.equal((saved.payload || saved).stockReceipt, undefined);
    assert.equal((saved.payload || saved).receivedDate, RECEIVED_DATE);
    await ok("employee", `${route}/submit`);

    for (const [target, body] of [
      [`${route}/approve`], [`${route}/complete`],
      ["/api/inventory/purchase-in", { stockSkuId: stockSku.id, quantity: 1, unitCost: 1, movementDate: RECEIVED_DATE }],
    ]) assert.equal((await call("employee", target, body)).status, 403, target);

    // Employees maintain the catalogue, including new SKUs; only adding stock needs the stock role.
    await ok("employee", "/api/inventory/products", { productCode: "E", name: "E", category: "เสื้อ" });
    const { stockSku: employeeSku } = await ok("employee", "/api/inventory/stock-skus", { productId: product.id, sku: "E", defaultUnitCost: "10" });
    assert.equal((await call("employee", "/api/inventory/purchase-in", { stockSkuId: employeeSku.id, quantity: 1, unitCost: 1, movementDate: RECEIVED_DATE })).status, 403);
    for (const { id } of [stockSku, employeeSku]) {
      const { balance, movements } = await ok("employee", `/api/inventory/stock-card?stockSkuId=${id}`, null, "GET");
      assert.equal(Number(balance?.quantityOnHand || 0), 0);
      assert.equal(movements.length, 0);
    }

    await ok("accounting", `${route}/approve`);
    assert.equal((await call("employee", `${route}/complete`)).status, 403);
    const completed = await ok("accounting", `${route}/complete`);
    assert.equal(completed.stockReceipt.movementIds.length, 1);
    const card = await ok("owner", `/api/inventory/stock-card?stockSkuId=${stockSku.id}`, null, "GET");
    assert.equal(card.balance.quantityOnHand, 2);
  } finally {
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    supabase.close();
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});
