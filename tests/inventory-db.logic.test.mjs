import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import inventoryDb from "../forms/inventory-db.logic.js";

const {
  getInventoryDbPath,
  openInventoryDatabase,
  ensureInventorySchema,
} = inventoryDb;

test("ensureInventorySchema creates inventory database tables", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-db-"));

  try {
    const dbPath = getInventoryDbPath(rootDir);
    const db = openInventoryDatabase(rootDir);
    ensureInventorySchema(db);

    const tableNames = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);

    assert.deepEqual(tableNames.filter((name) => !name.startsWith("sqlite_")), [
      "bundle_components",
      "inventory_schema_migrations",
      "inventory_shops",
      "platform_order_imports",
      "platform_order_lines",
      "platform_order_reservations",
      "platform_orders",
      "product_categories",
      "products",
      "sale_skus",
      "shipment_actions",
      "shipment_batch_orders",
      "shipment_batches",
      "shipping_document_jobs",
      "shopee_connections",
      "shopee_custom_label_jobs",
      "shopee_custom_label_mappings",
      "shopee_oauth_states",
      "shopee_sync_runs",
      "stock_movement_reversals",
      "stock_movements",
      "stock_skus",
    ]);

    const categories = db.prepare(`
      SELECT name
      FROM product_categories
      WHERE status = 'active'
      ORDER BY sort_order ASC, name ASC
    `).all().map((row) => row.name);
    assert.deepEqual(categories.slice(0, 6), ["เสื้อ", "กระโปรง", "กางเกง", "เดรส", "เซต", "เครื่องประดับ"]);

    assert.equal((await stat(dbPath)).isFile(), true);
    db.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("inventory schema creates platform order import tables", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-platform-schema-"));

  try {
    const db = openInventoryDatabase(rootDir);
    ensureInventorySchema(db);

    const tables = db.prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
      ORDER BY name
    `).all().map((row) => row.name);

    assert.equal(tables.includes("platform_order_imports"), true);
    assert.equal(tables.includes("platform_orders"), true);
    assert.equal(tables.includes("platform_order_lines"), true);
    assert.equal(tables.includes("platform_order_reservations"), true);

    const importColumns = db.prepare("PRAGMA table_info(platform_order_imports)").all().map((column) => column.name);
    assert.deepEqual(importColumns, [
      "id",
      "import_no",
      "platform",
      "file_name",
      "status",
      "row_count",
      "matched_line_count",
      "issue_count",
      "posted_at",
      "created_at",
      "updated_at",
    ]);

    const lineColumns = db.prepare("PRAGMA table_info(platform_order_lines)").all().map((column) => column.name);
    assert.equal(lineColumns.includes("match_status"), true);
    assert.equal(lineColumns.includes("posted_at"), true);
    assert.equal(lineColumns.includes("issue_message"), true);

    const reservationColumns = db.prepare("PRAGMA table_info(platform_order_reservations)").all().map((column) => column.name);
    assert.deepEqual(reservationColumns, [
      "id",
      "import_id",
      "order_line_id",
      "stock_sku_id",
      "quantity",
      "status",
      "reference_no",
      "created_at",
      "updated_at",
    ]);

    db.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("ensureInventorySchema backfills reservations for existing unposted matched order lines", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-platform-reservation-backfill-"));

  try {
    const db = openInventoryDatabase(rootDir);
    ensureInventorySchema(db);

    const product = db.prepare(`
      INSERT INTO products (product_code, name, category, description, status, created_at, updated_at)
      VALUES ('BACKFILL', 'เสื้อ Backfill', 'เสื้อ', '', 'active', '2026-09-05T00:00:00.000Z', '2026-09-05T00:00:00.000Z')
      RETURNING id
    `).get();
    const stockSku = db.prepare(`
      INSERT INTO stock_skus (product_id, sku, color, size, barcode, default_unit_cost, status, created_at, updated_at)
      VALUES (?, 'BACKFILL-WHITE-M', 'ขาว', 'M', '', 100, 'active', '2026-09-05T00:00:00.000Z', '2026-09-05T00:00:00.000Z')
      RETURNING id
    `).get(product.id);
    const saleSku = db.prepare(`
      INSERT INTO sale_skus (sale_sku, display_name, platform, platform_product_id, platform_variation_id, status, created_at, updated_at)
      VALUES ('BACKFILL-SALE', 'เสื้อ Backfill', 'shopee', '', '', 'active', '2026-09-05T00:00:00.000Z', '2026-09-05T00:00:00.000Z')
      RETURNING id
    `).get();
    db.prepare(`
      INSERT INTO bundle_components (sale_sku_id, stock_sku_id, quantity, created_at)
      VALUES (?, ?, 2, '2026-09-05T00:00:00.000Z')
    `).run(saleSku.id, stockSku.id);
    const importRow = db.prepare(`
      INSERT INTO platform_order_imports (import_no, platform, file_name, status, row_count, matched_line_count, issue_count, posted_at, created_at, updated_at)
      VALUES ('POI-BACKFILL', 'shopee', 'old.csv', 'ready', 1, 1, 0, '', '2026-09-05T00:00:00.000Z', '2026-09-05T00:00:00.000Z')
      RETURNING id
    `).get();
    const order = db.prepare(`
      INSERT INTO platform_orders (import_id, platform, order_no, order_date, order_status, buyer_name, created_at)
      VALUES (?, 'shopee', 'SP-BACKFILL-001', '2026-09-05', 'paid', '', '2026-09-05T00:00:00.000Z')
      RETURNING id
    `).get(importRow.id);
    db.prepare(`
      INSERT INTO platform_order_lines (import_id, order_id, line_no, sale_sku, display_name, quantity, sale_sku_id, match_status, issue_message, posted_at, created_at)
      VALUES (?, ?, '1', 'BACKFILL-SALE', 'เสื้อ Backfill', 3, ?, 'matched', '', '', '2026-09-05T00:00:00.000Z')
    `).run(importRow.id, order.id, saleSku.id);

    ensureInventorySchema(db);
    ensureInventorySchema(db);

    const reservations = db.prepare(`
      SELECT stock_sku_id, quantity, status, reference_no
      FROM platform_order_reservations
      ORDER BY id ASC
    `).all().map((row) => ({ ...row }));
    assert.deepEqual(reservations, [{
      stock_sku_id: stockSku.id,
      quantity: 6,
      status: "reserved",
      reference_no: "shopee:SP-BACKFILL-001:1:BACKFILL-SALE",
    }]);

    db.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("bundle schema enforces sale SKU to Stock SKU component uniqueness", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-db-"));

  try {
    const db = openInventoryDatabase(rootDir);
    ensureInventorySchema(db);

    const product = db.prepare(`
      INSERT INTO products (product_code, name, category, description, status, created_at, updated_at)
      VALUES ('SHIRT-A', 'เสื้อ A', 'เสื้อ', '', 'active', '2026-09-04T00:00:00.000Z', '2026-09-04T00:00:00.000Z')
      RETURNING id
    `).get();
    const stockSku = db.prepare(`
      INSERT INTO stock_skus (product_id, sku, color, size, barcode, default_unit_cost, status, created_at, updated_at)
      VALUES (?, 'SHIRT-A-BLACK-M', 'ดำ', 'M', '', 120, 'active', '2026-09-04T00:00:00.000Z', '2026-09-04T00:00:00.000Z')
      RETURNING id
    `).get(product.id);
    const saleSku = db.prepare(`
      INSERT INTO sale_skus (sale_sku, display_name, platform, platform_product_id, platform_variation_id, status, created_at, updated_at)
      VALUES ('SET-A-ONLY', 'เฉพาะเสื้อ A', 'manual', '', '', 'active', '2026-09-04T00:00:00.000Z', '2026-09-04T00:00:00.000Z')
      RETURNING id
    `).get();

    db.prepare(`
      INSERT INTO bundle_components (sale_sku_id, stock_sku_id, quantity, created_at)
      VALUES (?, ?, 1, '2026-09-04T00:00:00.000Z')
    `).run(saleSku.id, stockSku.id);

    assert.throws(() => {
      db.prepare(`
        INSERT INTO bundle_components (sale_sku_id, stock_sku_id, quantity, created_at)
        VALUES (?, ?, 1, '2026-09-04T00:00:00.000Z')
      `).run(saleSku.id, stockSku.id);
    }, /UNIQUE/);

    db.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("ensureInventorySchema imports existing product category text into config", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-db-"));

  try {
    const db = openInventoryDatabase(rootDir);
    db.exec(`
      CREATE TABLE products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (status IN ('active', 'inactive'))
      );
    `);
    db.prepare(`
      INSERT INTO products (product_code, name, category, description, status, created_at, updated_at)
      VALUES ('OLD-TOP', 'สินค้าเดิม', 'เสื้อแฟชั่นเดิม', '', 'active', '2026-09-04T00:00:00.000Z', '2026-09-04T00:00:00.000Z')
    `).run();

    ensureInventorySchema(db);

    const category = db.prepare("SELECT name, status FROM product_categories WHERE name = ?").get("เสื้อแฟชั่นเดิม");
    assert.equal(category.name, "เสื้อแฟชั่นเดิม");
    assert.equal(category.status, "active");
    db.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("ensureInventorySchema adds image paths to existing product and stock SKU tables", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-inventory-db-"));

  try {
    const db = openInventoryDatabase(rootDir);
    db.exec(`
      CREATE TABLE products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (status IN ('active', 'inactive'))
      );

      CREATE TABLE stock_skus (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL,
        sku TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '',
        size TEXT NOT NULL DEFAULT '',
        barcode TEXT NOT NULL DEFAULT '',
        default_unit_cost REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (product_id) REFERENCES products(id),
        CHECK (default_unit_cost >= 0),
        CHECK (status IN ('active', 'inactive'))
      );
    `);

    ensureInventorySchema(db);

    const productColumns = db.prepare("PRAGMA table_info(products)").all().map((column) => column.name);
    const skuColumns = db.prepare("PRAGMA table_info(stock_skus)").all().map((column) => column.name);
    assert.equal(productColumns.includes("image_path"), true);
    assert.equal(skuColumns.includes("image_path"), true);
    db.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
