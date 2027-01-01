import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import inventory from "../forms/inventory.logic.js";
import inventoryDb from "../forms/inventory-db.logic.js";

const {
  createProductCategory,
  createProduct,
  createSaleSku,
  createStockSku,
  getInventoryProductDetail,
  getSaleSku,
  listSaleSkus,
  listInventoryStockGroups,
  listProductCategories,
  listProducts,
  listStockSkus,
  saveProductImage,
  saveStockSkuImage,
  updateProductCategory,
  updateProduct,
  updateSaleSku,
  updateStockSku,
  reversePurchaseInMovementsByReference,
} = inventory;

test("reversePurchaseInMovementsByReference reverses every original purchase atomically, including an inactive SKU", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-reversal-"));

  try {
    const product = createProduct(rootDir, { productCode: "REV-A", name: "สินค้า reversal", category: "เสื้อ" });
    const firstSku = createStockSku(rootDir, {
      productId: product.id,
      sku: "REV-A-BLACK-M",
      color: "ดำ",
      size: "M",
      defaultUnitCost: "120",
    });
    const secondSku = createStockSku(rootDir, {
      productId: product.id,
      sku: "REV-A-WHITE-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "130",
    });
    const first = createPurchaseInMovement(rootDir, {
      stockSkuId: firstSku.id,
      movementDate: "2026-09-20",
      quantity: 2,
      unitCost: "120.50",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0001",
    }, { now: () => "2026-09-20T01:00:00.000Z" });
    const second = createPurchaseInMovement(rootDir, {
      stockSkuId: secondSku.id,
      movementDate: "2026-09-20",
      quantity: 3,
      unitCost: "130.25",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0001",
    }, { now: () => "2026-09-20T01:01:00.000Z" });

    updateStockSku(rootDir, secondSku.id, {
      productId: product.id,
      sku: secondSku.sku,
      color: secondSku.color,
      size: secondSku.size,
      barcode: secondSku.barcode,
      defaultUnitCost: secondSku.defaultUnitCost,
      status: "inactive",
    });

    const result = reversePurchaseInMovementsByReference({
      rootDir,
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0001",
      expectedOriginalMovementIds: [first.id, second.id],
      reversalDate: "2026-09-21",
      cancellationReference: "workflow_transaction:TXN-2026-09-0001",
      now: () => "2026-09-21T02:00:00.000Z",
    });

    assert.equal(result.status, "reversed");
    assert.deepEqual(result.reversals.map((item) => ({
      originalMovementId: item.originalMovementId,
      stockSkuId: item.stockSkuId,
      quantity: item.quantity,
      movementDate: item.movementDate,
    })), [
      { originalMovementId: first.id, stockSkuId: firstSku.id, quantity: 2, movementDate: "2026-09-21" },
      { originalMovementId: second.id, stockSkuId: secondSku.id, quantity: 3, movementDate: "2026-09-21" },
    ]);
    assert.deepEqual(result.reversals.map((item) => item.reversalMovementId).sort((a, b) => a - b), result.reversals.map((item) => item.reversalMovementId).sort((a, b) => a - b));

    const reversalDb = inventoryDb.openInventoryDatabase(rootDir);
    inventoryDb.ensureInventorySchema(reversalDb);
    const reversalRows = reversalDb.prepare(`
      SELECT stock_sku_id, quantity, unit_cost, total_cost, movement_date, reference_type, reference_no
      FROM stock_movements
      WHERE movement_type = 'adjustment_out'
      ORDER BY id ASC
    `).all();
    assert.deepEqual(reversalRows.map((row) => ({
      stockSkuId: row.stock_sku_id,
      quantity: row.quantity,
      unitCost: row.unit_cost,
      totalCost: row.total_cost,
      movementDate: row.movement_date,
      referenceType: row.reference_type,
      referenceNo: row.reference_no,
    })), [
      { stockSkuId: firstSku.id, quantity: 2, unitCost: 120.5, totalCost: 241, movementDate: "2026-09-21", referenceType: "workflow_cancellation", referenceNo: "workflow_transaction:TXN-2026-09-0001" },
      { stockSkuId: secondSku.id, quantity: 3, unitCost: 130.25, totalCost: 390.75, movementDate: "2026-09-21", referenceType: "workflow_cancellation", referenceNo: "workflow_transaction:TXN-2026-09-0001" },
    ]);
    reversalDb.close();

    const originals = inventory.listStockMovementsByReference(rootDir, "substitute_receipt", "SR-2026-09-0001");
    assert.deepEqual(originals.map((item) => ({ id: item.id, movementType: item.movementType, quantity: item.quantity })), [
      { id: first.id, movementType: "purchase_in", quantity: 2 },
      { id: second.id, movementType: "purchase_in", quantity: 3 },
    ]);
    assert.deepEqual(inventory.listInventoryBalances(rootDir).map((item) => item.quantityOnHand), [0, 0]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("reversePurchaseInMovementsByReference retries without duplicates and completes only missing originals", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-reversal-retry-"));

  try {
    const product = createProduct(rootDir, { productCode: "REV-B", name: "สินค้า retry", category: "เสื้อ" });
    const sku = createStockSku(rootDir, { productId: product.id, sku: "REV-B-BLACK-M", defaultUnitCost: "100" });
    const first = createPurchaseInMovement(rootDir, {
      stockSkuId: sku.id,
      movementDate: "2026-09-20",
      quantity: 2,
      unitCost: "100",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0002",
    });
    const firstResult = reversePurchaseInMovementsByReference(rootDir, {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0002",
      expectedOriginalMovementIds: [first.id],
      reversalDate: "2026-09-21",
      cancellationReference: "workflow_transaction:TXN-2026-09-0002",
      now: () => "2026-09-21T02:00:00.000Z",
    });
    const retry = reversePurchaseInMovementsByReference(rootDir, {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0002",
      expectedOriginalMovementIds: [first.id],
      reversalDate: "2026-09-21",
      cancellationReference: "workflow_transaction:TXN-2026-09-0002",
      now: () => "2026-09-21T03:00:00.000Z",
    });

    assert.equal(retry.status, "already_reversed");
    assert.deepEqual(retry.reversals, firstResult.reversals);

    const second = createPurchaseInMovement(rootDir, {
      stockSkuId: sku.id,
      movementDate: "2026-09-20",
      quantity: 1,
      unitCost: "100",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0002",
    });
    const mixed = reversePurchaseInMovementsByReference(rootDir, {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0002",
      expectedOriginalMovementIds: [first.id, second.id],
      reversalDate: "2026-09-21",
      cancellationReference: "workflow_transaction:TXN-2026-09-0002",
      now: () => "2026-09-21T04:00:00.000Z",
    });

    assert.equal(mixed.status, "reversed");
    assert.deepEqual(mixed.reversals.map((item) => item.originalMovementId), [first.id, second.id]);
    const db = inventoryDb.openInventoryDatabase(rootDir);
    inventoryDb.ensureInventorySchema(db);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM stock_movement_reversals").get().count, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM stock_movements WHERE movement_type = 'adjustment_out'").get().count, 2);
    db.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("reversePurchaseInMovementsByReference preflights all SKUs and rolls back every reversal when one balance is insufficient", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-reversal-insufficient-"));

  try {
    const product = createProduct(rootDir, { productCode: "REV-C", name: "สินค้า insufficient", category: "เสื้อ" });
    const firstSku = createStockSku(rootDir, { productId: product.id, sku: "REV-C-BLACK-M", defaultUnitCost: "100" });
    const secondSku = createStockSku(rootDir, { productId: product.id, sku: "REV-C-WHITE-M", defaultUnitCost: "100" });
    const first = createPurchaseInMovement(rootDir, {
      stockSkuId: firstSku.id,
      movementDate: "2026-09-20",
      quantity: 2,
      unitCost: "100",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0003",
    });
    const second = createPurchaseInMovement(rootDir, {
      stockSkuId: secondSku.id,
      movementDate: "2026-09-20",
      quantity: 2,
      unitCost: "100",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0003",
    });
    const db = inventoryDb.openInventoryDatabase(rootDir);
    inventoryDb.ensureInventorySchema(db);
    db.prepare(`
      INSERT INTO stock_movements (
        movement_no, stock_sku_id, movement_type, movement_date, quantity,
        unit_cost, total_cost, reference_type, reference_no, note, created_at
      ) VALUES ('MOV-20260920-99999', ?, 'sale_out', '2026-09-20', 2, 100, 200, 'platform_order', 'SHOP-1', '', '2026-09-20T02:00:00.000Z')
    `).run(firstSku.id);
    db.close();

    assert.throws(() => reversePurchaseInMovementsByReference(rootDir, {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0003",
      expectedOriginalMovementIds: [first.id, second.id],
      reversalDate: "2026-09-21",
      cancellationReference: "workflow_transaction:TXN-2026-09-0003",
      now: () => "2026-09-21T02:00:00.000Z",
    }), (error) => {
      assert.equal(error.code, "INSUFFICIENT_STOCK_FOR_CANCELLATION");
      assert.deepEqual(error.details.items, [{ sku: "REV-C-BLACK-M", availableQuantity: 0, requiredQuantity: 2 }]);
      assert.equal(String(error.message).includes(rootDir), false);
      return true;
    });

    const after = inventoryDb.openInventoryDatabase(rootDir);
    inventoryDb.ensureInventorySchema(after);
    assert.equal(after.prepare("SELECT COUNT(*) AS count FROM stock_movement_reversals").get().count, 0);
    assert.equal(after.prepare("SELECT COUNT(*) AS count FROM stock_movements WHERE movement_type = 'adjustment_out'").get().count, 0);
    after.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("reversePurchaseInMovementsByReference fails closed for mismatched IDs and malformed prior reversal", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-reversal-invalid-"));

  try {
    const product = createProduct(rootDir, { productCode: "REV-D", name: "สินค้า invalid", category: "เสื้อ" });
    const sku = createStockSku(rootDir, { productId: product.id, sku: "REV-D-BLACK-M", defaultUnitCost: "100" });
    const original = createPurchaseInMovement(rootDir, {
      stockSkuId: sku.id,
      movementDate: "2026-09-20",
      quantity: 1,
      unitCost: "100",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0004",
    });
    assert.throws(() => reversePurchaseInMovementsByReference(rootDir, {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0004",
      expectedOriginalMovementIds: [original.id, original.id],
      reversalDate: "2026-09-21",
      cancellationReference: "workflow_transaction:TXN-2026-09-0004",
    }), (error) => error.code === "STOCK_REVERSAL_SOURCE_INVALID");
    assert.throws(() => reversePurchaseInMovementsByReference(rootDir, {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0004",
      expectedOriginalMovementIds: [original.id + 999],
      reversalDate: "2026-09-21",
      cancellationReference: "workflow_transaction:TXN-2026-09-0004",
    }), (error) => error.code === "STOCK_REVERSAL_SOURCE_INVALID");

    const result = reversePurchaseInMovementsByReference(rootDir, {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0004",
      expectedOriginalMovementIds: [original.id],
      reversalDate: "2026-09-21",
      cancellationReference: "workflow_transaction:TXN-2026-09-0004",
    });
    const db = inventoryDb.openInventoryDatabase(rootDir);
    inventoryDb.ensureInventorySchema(db);
    db.prepare("UPDATE stock_movements SET movement_type = 'purchase_in' WHERE id = ?").run(result.reversals[0].reversalMovementId);
    db.close();
    assert.throws(() => reversePurchaseInMovementsByReference(rootDir, {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0004",
      expectedOriginalMovementIds: [original.id],
      reversalDate: "2026-09-21",
      cancellationReference: "workflow_transaction:TXN-2026-09-0004",
    }), (error) => error.code === "STOCK_REVERSAL_SOURCE_INVALID");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("reversePurchaseInMovementsByReference permits multiple SRs under one parent cancellation reference", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-reversal-shared-parent-"));

  try {
    const product = createProduct(rootDir, { productCode: "REV-E", name: "สินค้า shared parent", category: "เสื้อ" });
    const firstSku = createStockSku(rootDir, { productId: product.id, sku: "REV-E-BLACK-M", defaultUnitCost: "100" });
    const secondSku = createStockSku(rootDir, { productId: product.id, sku: "REV-E-WHITE-M", defaultUnitCost: "200" });
    const first = createPurchaseInMovement(rootDir, {
      stockSkuId: firstSku.id,
      movementDate: "2026-09-20",
      quantity: 1,
      unitCost: "100",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0005",
    });
    const second = createPurchaseInMovement(rootDir, {
      stockSkuId: secondSku.id,
      movementDate: "2026-09-20",
      quantity: 1,
      unitCost: "200",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0006",
    });
    const cancellationReference = "workflow_transaction:TXN-2026-09-0005";

    const firstResult = reversePurchaseInMovementsByReference(rootDir, {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0005",
      expectedOriginalMovementIds: [first.id],
      reversalDate: "2026-09-21",
      cancellationReference,
      now: () => "2026-09-21T02:00:00.000Z",
    });
    const secondResult = reversePurchaseInMovementsByReference(rootDir, {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0006",
      expectedOriginalMovementIds: [second.id],
      reversalDate: "2026-09-21",
      cancellationReference,
      now: () => "2026-09-21T02:00:00.000Z",
    });

    assert.equal(firstResult.status, "reversed");
    assert.equal(secondResult.status, "reversed");
    assert.equal(inventory.listInventoryBalances(rootDir).every((item) => item.quantityOnHand === 0), true);
    const db = inventoryDb.openInventoryDatabase(rootDir);
    inventoryDb.ensureInventorySchema(db);
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS count
      FROM stock_movement_reversals
      WHERE cancellation_reference = ?
    `).get(cancellationReference).count, 2);
    db.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("reversePurchaseInMovementsByReference requires exact persisted movement IDs, canonical identifiers, and reversal date on retry", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-reversal-canonical-"));

  try {
    const product = createProduct(rootDir, { productCode: "REV-F", name: "สินค้า canonical", category: "เสื้อ" });
    const sku = createStockSku(rootDir, { productId: product.id, sku: "REV-F-BLACK-M", defaultUnitCost: "100" });
    const original = createPurchaseInMovement(rootDir, {
      stockSkuId: sku.id,
      movementDate: "2026-09-20",
      quantity: 1,
      unitCost: "100",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0007",
    });
    const baseRequest = {
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0007",
      expectedOriginalMovementIds: [original.id],
      reversalDate: "2026-09-21",
      cancellationReference: "workflow_transaction:TXN-2026-09-0007",
    };

    assert.throws(() => reversePurchaseInMovementsByReference(rootDir, {
      ...baseRequest,
      expectedOriginalMovementIds: undefined,
    }), (error) => error.code === "STOCK_REVERSAL_SOURCE_INVALID");
    assert.throws(() => reversePurchaseInMovementsByReference(rootDir, {
      ...baseRequest,
      referenceNo: " SR-2026-09-0007",
    }), (error) => error.code === "STOCK_REVERSAL_SOURCE_INVALID");
    assert.throws(() => reversePurchaseInMovementsByReference(rootDir, {
      ...baseRequest,
      cancellationReference: "workflow_transaction:TXN-2026-09-0007 ",
    }), (error) => error.code === "STOCK_REVERSAL_SOURCE_INVALID");
    assert.throws(() => reversePurchaseInMovementsByReference(rootDir, {
      ...baseRequest,
      reversalDate: "2026-09-21 ",
    }), (error) => error.code === "INVALID_STOCK_REVERSAL_REQUEST");

    const result = reversePurchaseInMovementsByReference(rootDir, baseRequest);
    assert.equal(result.status, "reversed");
    assert.throws(() => reversePurchaseInMovementsByReference(rootDir, {
      ...baseRequest,
      reversalDate: "2026-09-22",
    }), (error) => error.code === "STOCK_REVERSAL_SOURCE_INVALID");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("product category config seeds defaults and controls allowed product categories", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-"));

  try {
    assert.deepEqual(listProductCategories(rootDir).map((category) => category.name).slice(0, 6), [
      "เสื้อ",
      "กระโปรง",
      "กางเกง",
      "เดรส",
      "เซต",
      "เครื่องประดับ",
    ]);

    const category = createProductCategory(rootDir, { name: "เสื้อแฟชั่น", sortOrder: "15" }, {
      now: () => "2026-09-04T00:00:00.000Z",
    });
    assert.equal(category.name, "เสื้อแฟชั่น");
    assert.equal(category.sortOrder, 15);

    const updated = updateProductCategory(rootDir, category.id, {
      name: "เสื้อแฟชั่นเกาหลี",
      sortOrder: "16",
      status: "inactive",
    }, {
      now: () => "2026-09-05T00:00:00.000Z",
    });
    assert.equal(updated.name, "เสื้อแฟชั่นเกาหลี");
    assert.equal(updated.status, "inactive");
    assert.equal(updated.updatedAt, "2026-09-05T00:00:00.000Z");
    assert.equal(listProductCategories(rootDir).some((item) => item.name === "เสื้อแฟชั่นเกาหลี"), false);
    assert.equal(listProductCategories(rootDir, { includeInactive: true }).some((item) => item.name === "เสื้อแฟชั่นเกาหลี"), true);

    assert.throws(() => {
      createProduct(rootDir, { productCode: "UNKNOWN-CAT", name: "สินค้าหมวดไม่ตั้งค่า", category: "หมวดไม่มีใน config" });
    }, /เลือกหมวดจาก config/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("createProduct and createStockSku store clothing SKU attributes and default cost", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-"));

  try {
    const product = createProduct(rootDir, {
      productCode: "SHIRT-A",
      name: "เสื้อ A",
      category: "เสื้อ",
      description: "เสื้อรุ่น A",
    }, {
      now: () => "2026-09-04T00:00:00.000Z",
    });

    const sku = createStockSku(rootDir, {
      productId: product.id,
      sku: "SHIRT-A-BLACK-M",
      color: "ดำ",
      size: "M",
      barcode: "885000000001",
      defaultUnitCost: "120.50",
    }, {
      now: () => "2026-09-04T00:00:00.000Z",
    });

    assert.equal(product.productCode, "SHIRT-A");
    assert.equal(sku.sku, "SHIRT-A-BLACK-M");
    assert.equal(sku.color, "ดำ");
    assert.equal(sku.size, "M");
    assert.equal(sku.defaultUnitCost, "120.50");

    assert.deepEqual(listProducts(rootDir).map((item) => item.productCode), ["SHIRT-A"]);
    assert.deepEqual(listStockSkus(rootDir).map((item) => item.sku), ["SHIRT-A-BLACK-M"]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("createStockSku rejects duplicate SKU codes", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-"));

  try {
    const product = createProduct(rootDir, {
      productCode: "SKIRT-B",
      name: "กระโปรง B",
      category: "กระโปรง",
    });

    createStockSku(rootDir, {
      productId: product.id,
      sku: "SKIRT-B-BLACK-M",
      color: "ดำ",
      size: "M",
      defaultUnitCost: "150",
    });

    assert.throws(() => {
      createStockSku(rootDir, {
        productId: product.id,
        sku: "SKIRT-B-BLACK-M",
        color: "ดำ",
        size: "M",
        defaultUnitCost: "150",
      });
    }, /SKU นี้มีอยู่แล้ว/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("createSaleSku stores platform sale SKU mapping to stock SKU bundle components", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-sale-sku-"));

  try {
    const top = createProduct(rootDir, { productCode: "TOP-A", name: "เสื้อ A", category: "เสื้อ" });
    const skirt = createProduct(rootDir, { productCode: "SKIRT-B", name: "กระโปรง B", category: "กระโปรง" });
    const topSku = createStockSku(rootDir, { productId: top.id, sku: "TOP-A-WHITE-M", color: "ขาว", size: "M", defaultUnitCost: "120" });
    const skirtSku = createStockSku(rootDir, { productId: skirt.id, sku: "SKIRT-B-BLACK-M", color: "ดำ", size: "M", defaultUnitCost: "150" });

    const saleSku = createSaleSku(rootDir, {
      saleSku: "SET-A-SKIRT-B",
      displayName: "เสื้อ A + กระโปรง B",
      platform: "shopee",
      platformProductId: "SP-PRODUCT-1",
      platformVariationId: "SP-VARIATION-SET",
      components: [
        { stockSkuId: topSku.id, quantity: "1" },
        { stockSkuId: skirtSku.id, quantity: "1" },
      ],
    }, {
      now: () => "2026-09-05T08:00:00.000Z",
    });

    assert.equal(saleSku.saleSku, "SET-A-SKIRT-B");
    assert.equal(saleSku.platform, "shopee");
    assert.equal(saleSku.componentCount, 2);
    assert.deepEqual(saleSku.components.map((component) => ({
      sku: component.sku,
      quantity: component.quantity,
      productCode: component.productCode,
    })), [
      { sku: "TOP-A-WHITE-M", quantity: 1, productCode: "TOP-A" },
      { sku: "SKIRT-B-BLACK-M", quantity: 1, productCode: "SKIRT-B" },
    ]);

    const listed = listSaleSkus(rootDir, { search: "กระโปรง" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].saleSku, "SET-A-SKIRT-B");
    assert.deepEqual(listed[0].components.map((component) => component.stockSkuId), [topSku.id, skirtSku.id]);

    const loaded = getSaleSku(rootDir, saleSku.id);
    assert.equal(loaded.displayName, "เสื้อ A + กระโปรง B");
    assert.equal(loaded.components[1].productName, "กระโปรง B");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("updateSaleSku replaces bundle components without duplicating old stock SKU mappings", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-sale-sku-update-"));

  try {
    const product = createProduct(rootDir, { productCode: "TOP-C", name: "เสื้อ C", category: "เสื้อ" });
    const white = createStockSku(rootDir, { productId: product.id, sku: "TOP-C-WHITE-M", color: "ขาว", size: "M", defaultUnitCost: "100" });
    const black = createStockSku(rootDir, { productId: product.id, sku: "TOP-C-BLACK-M", color: "ดำ", size: "M", defaultUnitCost: "100" });
    const saleSku = createSaleSku(rootDir, {
      saleSku: "TOP-C-PICK",
      displayName: "เสื้อ C สีขาว",
      platform: "tiktok",
      components: [{ stockSkuId: white.id, quantity: "1" }],
    });

    const updated = updateSaleSku(rootDir, saleSku.id, {
      saleSku: "TOP-C-PICK",
      displayName: "เสื้อ C สีดำ แพ็กคู่",
      platform: "tiktok",
      platformProductId: "TT-PRODUCT-1",
      platformVariationId: "TT-BLACK-2",
      status: "active",
      components: [{ stockSkuId: black.id, quantity: "2" }],
    });

    assert.equal(updated.displayName, "เสื้อ C สีดำ แพ็กคู่");
    assert.deepEqual(updated.components.map((component) => ({
      stockSkuId: component.stockSkuId,
      quantity: component.quantity,
    })), [{ stockSkuId: black.id, quantity: 2 }]);
    assert.deepEqual(getSaleSku(rootDir, saleSku.id).components.map((component) => component.stockSkuId), [black.id]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("updateProduct and updateStockSku edit master data without changing movement history", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-"));

  try {
    const product = createProduct(rootDir, {
      productCode: "TOP-E",
      name: "เสื้อสายเดี่ยว E",
      category: "เสื้อ",
      description: "ชื่อเดิม",
    }, {
      now: () => "2026-09-04T00:00:00.000Z",
    });
    const sku = createStockSku(rootDir, {
      productId: product.id,
      sku: "TOP-E-PINK-F",
      color: "ชมพู",
      size: "F",
      barcode: "885000000002",
      defaultUnitCost: "95",
    }, {
      now: () => "2026-09-04T00:00:00.000Z",
    });

    createProductCategory(rootDir, { name: "เสื้อแฟชั่น" });
    const updatedProduct = updateProduct(rootDir, product.id, {
      productCode: "TOP-E",
      name: "เสื้อสายเดี่ยว E รุ่นปรับชื่อ",
      category: "เสื้อแฟชั่น",
      description: "ชื่อใหม่",
      status: "active",
    }, {
      now: () => "2026-09-05T00:00:00.000Z",
    });
    const updatedSku = updateStockSku(rootDir, sku.id, {
      productId: product.id,
      sku: "TOP-E-PINK-F",
      color: "ชมพูอ่อน",
      size: "Free Size",
      barcode: "885000000099",
      defaultUnitCost: "99.50",
      status: "active",
    }, {
      now: () => "2026-09-05T00:00:00.000Z",
    });

    assert.equal(updatedProduct.name, "เสื้อสายเดี่ยว E รุ่นปรับชื่อ");
    assert.equal(updatedProduct.category, "เสื้อแฟชั่น");
    assert.equal(updatedProduct.updatedAt, "2026-09-05T00:00:00.000Z");
    assert.equal(updatedSku.color, "ชมพูอ่อน");
    assert.equal(updatedSku.size, "Free Size");
    assert.equal(updatedSku.defaultUnitCost, "99.50");
    assert.equal(updatedSku.updatedAt, "2026-09-05T00:00:00.000Z");
    assert.deepEqual(listStockSkus(rootDir).map((item) => item.color), ["ชมพูอ่อน"]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

const {
  createPurchaseInMovement,
  getInventoryDashboardSummary,
  getStockCard,
  listInventoryBalances,
  listStockInReport,
  listStockMovementsByReference,
} = inventory;

test("createPurchaseInMovement stores unit cost, total cost, and increases balance", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-"));

  try {
    const product = createProduct(rootDir, { productCode: "DRESS-C", name: "เดรส C", category: "เดรส" });
    const sku = createStockSku(rootDir, {
      productId: product.id,
      sku: "DRESS-C-WHITE-S",
      color: "ขาว",
      size: "S",
      defaultUnitCost: "220",
    });

    const movement = createPurchaseInMovement(rootDir, {
      stockSkuId: sku.id,
      movementDate: "2026-09-04",
      quantity: "10",
      unitCost: "225.75",
      referenceType: "manual",
      referenceNo: "RCV-TEST-001",
      note: "รับเข้าทดสอบ",
    }, {
      now: () => "2026-09-04T01:00:00.000Z",
    });

    assert.match(movement.movementNo, /^MOV-20260904-/);
    assert.equal(movement.movementType, "purchase_in");
    assert.equal(movement.quantity, 10);
    assert.equal(movement.unitCost, "225.75");
    assert.equal(movement.totalCost, "2257.50");

    const balances = listInventoryBalances(rootDir);
    assert.equal(balances.length, 1);
    assert.equal(balances[0].quantityOnHand, 10);
    assert.equal(balances[0].averageUnitCost, "225.75");
    assert.equal(balances[0].inventoryValue, "2257.50");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("stock dates left empty use the Bangkok date", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-date-"));
  try {
    const product = createProduct(rootDir, { productCode: "DATE", name: "สินค้า", category: "เดรส" });
    const sku = createStockSku(rootDir, { productId: product.id, sku: "DATE-M", color: "ขาว", size: "M", defaultUnitCost: "100" });
    const now = () => "2026-12-31T18:00:00.000Z";
    const movement = createPurchaseInMovement(rootDir, { stockSkuId: sku.id, quantity: "1", unitCost: "100" }, { now });
    assert.equal(movement.movementDate, "2027-01-01");
    assert.equal(movement.movementNo, "MOV-20270101-00001");
    assert.equal(getInventoryDashboardSummary(rootDir, { now }).asOfDate, "2027-01-01");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("listStockMovementsByReference returns movements for idempotent document receiving", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-ref-"));
  try {
    const product = createProduct(rootDir, { productCode: "REF", name: "เสื้อ REF", category: "เสื้อ" });
    const sku = createStockSku(rootDir, { productId: product.id, sku: "REF-WHITE-M", color: "ขาว", size: "M", defaultUnitCost: "100" });
    createPurchaseInMovement(rootDir, {
      stockSkuId: sku.id,
      movementDate: "2026-09-04",
      quantity: "2",
      unitCost: "100",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0001",
    });

    const movements = listStockMovementsByReference(rootDir, "substitute_receipt", "SR-2026-09-0001");
    assert.equal(movements.length, 1);
    assert.equal(movements[0].referenceNo, "SR-2026-09-0001");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("stock card lists movements in chronological order with running balance", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-"));

  try {
    const product = createProduct(rootDir, { productCode: "PANTS-D", name: "กางเกง D", category: "กางเกง" });
    const sku = createStockSku(rootDir, {
      productId: product.id,
      sku: "PANTS-D-NAVY-L",
      color: "กรม",
      size: "L",
      defaultUnitCost: "180",
    });

    createPurchaseInMovement(rootDir, {
      stockSkuId: sku.id,
      movementDate: "2026-09-05",
      quantity: "3",
      unitCost: "180",
    }, { now: () => "2026-09-05T01:00:00.000Z" });

    createPurchaseInMovement(rootDir, {
      stockSkuId: sku.id,
      movementDate: "2026-09-04",
      quantity: "2",
      unitCost: "170",
    }, { now: () => "2026-09-04T01:00:00.000Z" });

    const card = getStockCard(rootDir, sku.id);

    assert.equal(card.sku.sku, "PANTS-D-NAVY-L");
    assert.deepEqual(card.movements.map((movement) => movement.movementDate), ["2026-09-04", "2026-09-05"]);
    assert.deepEqual(card.movements.map((movement) => movement.runningQuantity), [2, 5]);
    assert.equal(card.balance.quantityOnHand, 5);
    assert.equal(card.balance.averageUnitCost, "176.00");
    assert.equal(card.balance.inventoryValue, "880.00");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("inventory dashboard summary totals current stock value and zero quantity SKUs", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-dashboard-"));

  try {
    const product = createProduct(rootDir, { productCode: "DASH", name: "สินค้า Dashboard", category: "เสื้อ" });
    const stockedSku = createStockSku(rootDir, {
      productId: product.id,
      sku: "DASH-WHITE-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "100",
    });
    createStockSku(rootDir, {
      productId: product.id,
      sku: "DASH-BLACK-M",
      color: "ดำ",
      size: "M",
      defaultUnitCost: "110",
    });

    createPurchaseInMovement(rootDir, {
      stockSkuId: stockedSku.id,
      movementDate: "2026-09-04",
      quantity: "3",
      unitCost: "120",
    });

    const summary = getInventoryDashboardSummary(rootDir);

    assert.equal(summary.stockSkuCount, 2);
    assert.equal(summary.totalQuantityOnHand, 3);
    assert.equal(summary.zeroQuantitySkuCount, 1);
    assert.equal(summary.totalInventoryValue, "360.00");
    assert.equal(summary.asOfDate.length, 10);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("stock-in report lists latest purchase-in movements with product context", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-stock-in-"));

  try {
    const product = createProduct(rootDir, { productCode: "INREP", name: "สินค้าเข้า", category: "เสื้อ" });
    const sku = createStockSku(rootDir, {
      productId: product.id,
      sku: "INREP-BLUE-S",
      color: "น้ำเงิน",
      size: "S",
      defaultUnitCost: "80",
    });

    createPurchaseInMovement(rootDir, {
      stockSkuId: sku.id,
      movementDate: "2026-09-01",
      quantity: "2",
      unitCost: "80",
      referenceType: "manual",
      referenceNo: "OLD",
    }, { now: () => "2026-09-01T01:00:00.000Z" });
    createPurchaseInMovement(rootDir, {
      stockSkuId: sku.id,
      movementDate: "2026-09-05",
      quantity: "5",
      unitCost: "85",
      referenceType: "substitute_receipt",
      referenceNo: "SR-2026-09-0001",
    }, { now: () => "2026-09-05T01:00:00.000Z" });

    const report = listStockInReport(rootDir, { limit: 1 });

    assert.equal(report.length, 1);
    assert.equal(report[0].movementDate, "2026-09-05");
    assert.equal(report[0].sku, "INREP-BLUE-S");
    assert.equal(report[0].productCode, "INREP");
    assert.equal(report[0].quantity, 5);
    assert.equal(report[0].totalCost, "425.00");
    assert.equal(report[0].referenceNo, "SR-2026-09-0001");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("inventory stock list groups child SKUs under parent products with balances and filters", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-stock-list-"));

  try {
    const shirt = createProduct(rootDir, { productCode: "TOP-LUNA", name: "เสื้อ Luna", category: "เสื้อ" });
    const skirt = createProduct(rootDir, { productCode: "SKIRT-MIRA", name: "กระโปรง Mira", category: "กระโปรง" });
    const white = createStockSku(rootDir, {
      productId: shirt.id,
      sku: "TOP-LUNA-WHITE-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "120",
    });
    createStockSku(rootDir, {
      productId: shirt.id,
      sku: "TOP-LUNA-BLACK-M",
      color: "ดำ",
      size: "M",
      defaultUnitCost: "125",
    });
    createStockSku(rootDir, {
      productId: skirt.id,
      sku: "SKIRT-MIRA-BLACK-S",
      color: "ดำ",
      size: "S",
      defaultUnitCost: "160",
    });

    createPurchaseInMovement(rootDir, {
      stockSkuId: white.id,
      movementDate: "2026-09-05",
      quantity: "4",
      unitCost: "130",
    });

    const allGroups = listInventoryStockGroups(rootDir);
    assert.deepEqual(allGroups.map((group) => group.productCode), ["SKIRT-MIRA", "TOP-LUNA"]);
    assert.equal(allGroups[1].childCount, 2);
    assert.equal(allGroups[1].totalQuantityOnHand, 4);
    assert.equal(allGroups[1].totalInventoryValue, "520.00");
    assert.deepEqual(allGroups[1].children.map((child) => ({
      sku: child.sku,
      quantityOnHand: child.quantityOnHand,
      inventoryValue: child.inventoryValue,
    })), [
      { sku: "TOP-LUNA-BLACK-M", quantityOnHand: 0, inventoryValue: "0.00" },
      { sku: "TOP-LUNA-WHITE-M", quantityOnHand: 4, inventoryValue: "520.00" },
    ]);

    const searched = listInventoryStockGroups(rootDir, { search: "white" });
    assert.deepEqual(searched.map((group) => group.productCode), ["TOP-LUNA"]);
    assert.deepEqual(searched[0].children.map((child) => child.sku), ["TOP-LUNA-WHITE-M"]);

    const inStock = listInventoryStockGroups(rootDir, { stockStatus: "in_stock" });
    assert.deepEqual(inStock.map((group) => group.productCode), ["TOP-LUNA"]);
    assert.deepEqual(inStock[0].children.map((child) => child.sku), ["TOP-LUNA-WHITE-M"]);

    const category = listInventoryStockGroups(rootDir, { category: "กระโปรง" });
    assert.deepEqual(category.map((group) => group.productCode), ["SKIRT-MIRA"]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("inventory product detail loads parent data, child SKU balances, and movement history", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-product-detail-"));

  try {
    const product = createProduct(rootDir, {
      productCode: "DETAIL-TOP",
      name: "เสื้อ Detail",
      category: "เสื้อ",
      description: "สินค้าไว้ตรวจ detail",
    });
    const white = createStockSku(rootDir, {
      productId: product.id,
      sku: "DETAIL-TOP-WHITE-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "100",
    });
    const black = createStockSku(rootDir, {
      productId: product.id,
      sku: "DETAIL-TOP-BLACK-S",
      color: "ดำ",
      size: "S",
      defaultUnitCost: "90",
    });

    createPurchaseInMovement(rootDir, {
      stockSkuId: white.id,
      movementDate: "2026-09-01",
      quantity: "2",
      unitCost: "110",
      referenceType: "manual",
      referenceNo: "IN-OLD",
    }, { now: () => "2026-09-01T01:00:00.000Z" });
    createPurchaseInMovement(rootDir, {
      stockSkuId: black.id,
      movementDate: "2026-09-05",
      quantity: "3",
      unitCost: "95",
      referenceType: "substitute_receipt",
      referenceNo: "SR-DETAIL",
    }, { now: () => "2026-09-05T01:00:00.000Z" });

    const detail = getInventoryProductDetail(rootDir, product.id);

    assert.equal(detail.product.productCode, "DETAIL-TOP");
    assert.equal(detail.product.name, "เสื้อ Detail");
    assert.equal(detail.summary.childCount, 2);
    assert.equal(detail.summary.totalQuantityOnHand, 5);
    assert.equal(detail.summary.totalInventoryValue, "505.00");
    assert.deepEqual(detail.children.map((sku) => ({
      sku: sku.sku,
      quantityOnHand: sku.quantityOnHand,
      inventoryValue: sku.inventoryValue,
    })), [
      { sku: "DETAIL-TOP-BLACK-S", quantityOnHand: 3, inventoryValue: "285.00" },
      { sku: "DETAIL-TOP-WHITE-M", quantityOnHand: 2, inventoryValue: "220.00" },
    ]);
    assert.deepEqual(detail.movements.map((movement) => ({
      sku: movement.sku,
      movementDate: movement.movementDate,
      referenceNo: movement.referenceNo,
    })), [
      { sku: "DETAIL-TOP-BLACK-S", movementDate: "2026-09-05", referenceNo: "SR-DETAIL" },
      { sku: "DETAIL-TOP-WHITE-M", movementDate: "2026-09-01", referenceNo: "IN-OLD" },
    ]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("inventory product and stock SKU image uploads save files and expose image URLs", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-images-"));

  try {
    const product = createProduct(rootDir, { productCode: "IMG-TOP", name: "เสื้อมีรูป", category: "เสื้อ" });
    const sku = createStockSku(rootDir, {
      productId: product.id,
      sku: "IMG-TOP-WHITE-M",
      color: "ขาว",
      size: "M",
      defaultUnitCost: "100",
    });

    const productImage = await saveProductImage(rootDir, product.id, {
      originalName: "front.png",
      type: "image/png",
      buffer: Buffer.from("product-image"),
    });
    const skuImage = await saveStockSkuImage(rootDir, sku.id, {
      originalName: "variant.jpg",
      type: "image/jpeg",
      buffer: Buffer.from("sku-image"),
    });

    assert.equal(productImage.imagePath, `products/product-${product.id}.png`);
    assert.equal(productImage.imageUrl, `/api/inventory/images/products/product-${product.id}.png`);
    assert.equal((await readFile(join(rootDir, "data", "inventory-images", productImage.imagePath))).toString("utf8"), "product-image");

    assert.equal(skuImage.imagePath, `stock-skus/stock-sku-${sku.id}.jpg`);
    assert.equal(skuImage.imageUrl, `/api/inventory/images/stock-skus/stock-sku-${sku.id}.jpg`);
    assert.equal((await readFile(join(rootDir, "data", "inventory-images", skuImage.imagePath))).toString("utf8"), "sku-image");

    const detail = getInventoryProductDetail(rootDir, product.id);
    assert.equal(detail.product.imageUrl, productImage.imageUrl);
    assert.equal(detail.children[0].imageUrl, skuImage.imageUrl);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
