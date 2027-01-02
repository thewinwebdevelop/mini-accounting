const { mkdir, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { withInventoryDatabase } = require("./inventory-db.logic.js");
const { bangkokDate } = require("./bangkok-date.logic.js");
const { matchesShop, resolveShop } = require("./inventory-shops.logic.js");

// Every query that feeds mapStockSku selects this, so a SKU never shows without its shop.
const SHOP_NAME = "(SELECT name FROM inventory_shops WHERE id = stock_skus.shop_id) AS shop_name";

const IN_TYPES = new Set(["purchase_in", "return_in", "adjustment_in"]);
const OUT_TYPES = new Set(["sale_out", "adjustment_out"]);
// The documents that can add purchased stock, and so can have it reversed.
const REVERSIBLE_REFERENCE_PATTERNS = {
  substitute_receipt: /^SR-\d{4}-(0[1-9]|1[0-2])-\d{4}$/,
  goods_receipt: /^GR-\d{4}-(0[1-9]|1[0-2])-\d{4}$/,
};

function nowIso(options = {}) {
  return options.now ? options.now() : new Date().toISOString();
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function reversalError(code, details = {}) {
  const error = new Error(code);
  error.code = code;
  error.details = details;
  error.safeReversalError = true;
  return error;
}

function isCanonicalIsoDate(value) {
  const text = value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const [year, month, day] = text.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function canonicalReversalTimestamp(value) {
  if (typeof value === "function") return String(value());
  if (typeof value === "string" && value.trim()) return value;
  return new Date().toISOString();
}

function assertCanonicalReversalRequest(data = {}) {
  if (typeof data.referenceNo !== "string"
    || !Object.hasOwn(REVERSIBLE_REFERENCE_PATTERNS, String(data.referenceType))
    || !REVERSIBLE_REFERENCE_PATTERNS[data.referenceType].test(data.referenceNo)) {
    throw reversalError("STOCK_REVERSAL_SOURCE_INVALID");
  }
  if (typeof data.cancellationReference !== "string"
    || !/^workflow_transaction:TXN-\d{4}-(0[1-9]|1[0-2])-\d{4}$/.test(data.cancellationReference)) {
    throw reversalError("STOCK_REVERSAL_SOURCE_INVALID");
  }
  if (typeof data.reversalDate !== "string" || !isCanonicalIsoDate(data.reversalDate)) {
    throw reversalError("INVALID_STOCK_REVERSAL_REQUEST");
  }
}

function normalizeExpectedMovementIds(data = {}) {
  const supplied = data.expectedOriginalMovementIds ?? data.expectedMovementIds;
  if (supplied === undefined) throw reversalError("STOCK_REVERSAL_SOURCE_INVALID");
  if (!Array.isArray(supplied)) throw reversalError("STOCK_REVERSAL_SOURCE_INVALID");
  const ids = supplied.map((value) => value);
  if (ids.some((value) => !Number.isInteger(value) || value <= 0)) {
    throw reversalError("STOCK_REVERSAL_SOURCE_INVALID");
  }
  if (new Set(ids).size !== ids.length) throw reversalError("STOCK_REVERSAL_SOURCE_INVALID");
  return ids;
}

function assertMovementSetMatches(actualRows, expectedIds) {
  const actualIds = actualRows.map((row) => row.id);
  if (actualIds.length !== expectedIds.length
    || actualIds.some((id) => !expectedIds.includes(id))) {
    throw reversalError("STOCK_REVERSAL_SOURCE_INVALID");
  }
}

function mapReversalResult(originalRows, reversalRows, status, referenceType, referenceNo) {
  return {
    status,
    referenceType,
    referenceNo,
    reversals: originalRows.map((original) => {
      const reversal = reversalRows.get(original.id);
      return {
        originalMovementId: original.id,
        reversalMovementId: reversal.id,
        movementNo: reversal.movement_no,
        movementDate: reversal.movement_date,
        stockSkuId: original.stock_sku_id,
        quantity: original.quantity,
      };
    }),
  };
}

function parseQuantity(value) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error("จำนวนต้องมากกว่า 0");
  }
  return parsed;
}

function parseMoney(value, fieldName = "ต้นทุน") {
  const parsed = Number(String(value ?? "0").replace(/,/g, "").trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${fieldName}ต้องไม่ติดลบ`);
  }
  return Math.round(parsed * 100) / 100;
}

function money(value) {
  return Number(value || 0).toFixed(2);
}

function imageUrl(imagePath) {
  const cleanPath = cleanText(imagePath).replace(/\\/g, "/");
  return cleanPath ? `/api/inventory/images/${cleanPath}` : "";
}

function mapProduct(row) {
  return {
    id: row.id,
    productCode: row.product_code,
    name: row.name,
    category: row.category,
    description: row.description,
    imagePath: row.image_path || "",
    imageUrl: imageUrl(row.image_path),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapProductCategory(row) {
  return {
    id: row.id,
    name: row.name,
    sortOrder: row.sort_order,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapStockSku(row) {
  return {
    id: row.id,
    productId: row.product_id,
    productCode: row.product_code || "",
    productName: row.product_name || "",
    sku: row.sku,
    color: row.color,
    size: row.size,
    barcode: row.barcode,
    shopId: row.shop_id ?? null,
    shopName: row.shop_name || "",
    defaultUnitCost: money(row.default_unit_cost),
    imagePath: row.image_path || "",
    imageUrl: imageUrl(row.image_path),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizePlatform(value) {
  const platform = cleanText(value).toLowerCase() || "manual";
  if (!["manual", "shopee", "tiktok"].includes(platform)) throw new Error("Platform ไม่ถูกต้อง");
  return platform;
}

function normalizeStatus(value) {
  const status = cleanText(value) || "active";
  if (!["active", "inactive"].includes(status)) throw new Error("สถานะไม่ถูกต้อง");
  return status;
}

function parseSortOrder(value) {
  const text = cleanText(value);
  if (!text) return 0;
  const parsed = Number.parseInt(text, 10);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error("ลำดับหมวดต้องไม่ติดลบ");
  return parsed;
}

function assertActiveProductCategory(db, value) {
  const category = cleanText(value);
  if (!category) throw new Error("เลือกหมวดสินค้า");
  const found = db.prepare("SELECT id FROM product_categories WHERE name = ? AND status = 'active'").get(category);
  if (!found) throw new Error("เลือกหมวดจาก config");
  return category;
}

function listProductCategories(rootDir, filters = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const includeInactive = Boolean(filters.includeInactive);
    const rows = db.prepare(`
      SELECT *
      FROM product_categories
      WHERE (? = 1 OR status = 'active')
      ORDER BY sort_order ASC, name ASC
    `).all(includeInactive ? 1 : 0);
    return rows.map(mapProductCategory);
  });
}

function createProductCategory(rootDir, data = {}, options = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const name = cleanText(data.name);
    if (!name) throw new Error("ระบุชื่อหมวด");
    const timestamp = nowIso(options);

    try {
      const row = db.prepare(`
        INSERT INTO product_categories (name, sort_order, status, created_at, updated_at)
        VALUES (?, ?, 'active', ?, ?)
        RETURNING *
      `).get(name, parseSortOrder(data.sortOrder), timestamp, timestamp);
      return mapProductCategory(row);
    } catch (error) {
      if (String(error.message).includes("UNIQUE")) throw new Error("หมวดนี้มีอยู่แล้ว");
      throw error;
    }
  });
}

function updateProductCategory(rootDir, categoryId, data = {}, options = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const id = Number(categoryId);
    const name = cleanText(data.name);
    if (!Number.isInteger(id) || id <= 0) throw new Error("ไม่พบหมวดสินค้า");
    if (!name) throw new Error("ระบุชื่อหมวด");

    try {
      const row = db.prepare(`
        UPDATE product_categories
        SET name = ?,
            sort_order = ?,
            status = ?,
            updated_at = ?
        WHERE id = ?
        RETURNING *
      `).get(name, parseSortOrder(data.sortOrder), normalizeStatus(data.status), nowIso(options), id);
      if (!row) throw new Error("ไม่พบหมวดสินค้า");
      return mapProductCategory(row);
    } catch (error) {
      if (String(error.message).includes("UNIQUE")) throw new Error("หมวดนี้มีอยู่แล้ว");
      throw error;
    }
  });
}

function createProduct(rootDir, data = {}, options = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const timestamp = nowIso(options);
    const productCode = cleanText(data.productCode).toUpperCase();
    const name = cleanText(data.name);
    if (!productCode) throw new Error("ระบุรหัสสินค้าแม่");
    if (!name) throw new Error("ระบุชื่อสินค้า");
    const category = assertActiveProductCategory(db, data.category);

    try {
      const row = db.prepare(`
        INSERT INTO products (product_code, name, category, description, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?)
        RETURNING *
      `).get(productCode, name, category, cleanText(data.description), timestamp, timestamp);
      return mapProduct(row);
    } catch (error) {
      if (String(error.message).includes("UNIQUE")) throw new Error("รหัสสินค้าแม่นี้มีอยู่แล้ว");
      throw error;
    }
  });
}

function listProducts(rootDir, filters = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const search = `%${cleanText(filters.search)}%`;
    const rows = db.prepare(`
      SELECT *
      FROM products
      WHERE (? = '%%' OR product_code LIKE ? OR name LIKE ? OR category LIKE ?)
      ORDER BY product_code ASC
    `).all(search, search, search, search);
    return rows.map(mapProduct);
  });
}

function updateProduct(rootDir, productId, data = {}, options = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const id = Number(productId);
    const productCode = cleanText(data.productCode).toUpperCase();
    const name = cleanText(data.name);
    if (!Number.isInteger(id) || id <= 0) throw new Error("ไม่พบสินค้าแม่");
    if (!productCode) throw new Error("ระบุรหัสสินค้าแม่");
    if (!name) throw new Error("ระบุชื่อสินค้า");
    const category = assertActiveProductCategory(db, data.category);

    try {
      const row = db.prepare(`
        UPDATE products
        SET product_code = ?,
            name = ?,
            category = ?,
            description = ?,
            status = ?,
            updated_at = ?
        WHERE id = ?
        RETURNING *
      `).get(
        productCode,
        name,
        category,
        cleanText(data.description),
        normalizeStatus(data.status),
        nowIso(options),
        id,
      );
      if (!row) throw new Error("ไม่พบสินค้าแม่");
      return mapProduct(row);
    } catch (error) {
      if (String(error.message).includes("UNIQUE")) throw new Error("รหัสสินค้าแม่นี้มีอยู่แล้ว");
      throw error;
    }
  });
}

function createStockSku(rootDir, data = {}, options = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const timestamp = nowIso(options);
    const productId = Number(data.productId);
    const sku = cleanText(data.sku).toUpperCase();
    if (!Number.isInteger(productId) || productId <= 0) throw new Error("เลือกสินค้าแม่");
    if (!sku) throw new Error("ระบุ SKU");

    const product = db.prepare("SELECT id FROM products WHERE id = ? AND status = 'active'").get(productId);
    if (!product) throw new Error("ไม่พบสินค้าแม่ที่ใช้งานอยู่");

    try {
      const row = db.prepare(`
        INSERT INTO stock_skus (product_id, sku, color, size, barcode, default_unit_cost, shop_id, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        RETURNING *, ${SHOP_NAME}
      `).get(
        productId,
        sku,
        cleanText(data.color),
        cleanText(data.size),
        cleanText(data.barcode),
        parseMoney(data.defaultUnitCost, "ต้นทุนตั้งต้น"),
        resolveShop(db, data.shopId),
        timestamp,
        timestamp,
      );
      return mapStockSku(row);
    } catch (error) {
      if (String(error.message).includes("UNIQUE")) throw new Error("SKU นี้มีอยู่แล้ว");
      throw error;
    }
  });
}

function listStockSkus(rootDir, filters = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const search = `%${cleanText(filters.search)}%`;
    const rows = db.prepare(`
      SELECT
        stock_skus.*,
        ${SHOP_NAME},
        products.product_code,
        products.name AS product_name
      FROM stock_skus
      JOIN products ON products.id = stock_skus.product_id
      WHERE (? = '%%'
        OR stock_skus.sku LIKE ?
        OR stock_skus.color LIKE ?
        OR stock_skus.size LIKE ?
        OR products.product_code LIKE ?
        OR products.name LIKE ?)
      ORDER BY stock_skus.sku ASC
    `).all(search, search, search, search, search, search);
    return rows.map(mapStockSku);
  });
}

function mapSaleSku(row, components = []) {
  return {
    id: row.id,
    saleSku: row.sale_sku,
    displayName: row.display_name,
    platform: row.platform,
    platformProductId: row.platform_product_id,
    platformVariationId: row.platform_variation_id,
    status: row.status,
    componentCount: components.length,
    components,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapBundleComponent(row) {
  return {
    id: row.id,
    saleSkuId: row.sale_sku_id,
    stockSkuId: row.stock_sku_id,
    quantity: row.quantity,
    sku: row.sku,
    color: row.color,
    size: row.size,
    productId: row.product_id,
    productCode: row.product_code,
    productName: row.product_name,
    defaultUnitCost: money(row.default_unit_cost),
    createdAt: row.created_at,
  };
}

function listSaleSkuComponents(db, saleSkuId) {
  return db.prepare(`
    SELECT
      bundle_components.*,
      stock_skus.product_id,
      stock_skus.sku,
      stock_skus.color,
      stock_skus.size,
      stock_skus.default_unit_cost,
      products.product_code,
      products.name AS product_name
    FROM bundle_components
    JOIN stock_skus ON stock_skus.id = bundle_components.stock_sku_id
    JOIN products ON products.id = stock_skus.product_id
    WHERE bundle_components.sale_sku_id = ?
    ORDER BY bundle_components.id ASC
  `).all(Number(saleSkuId)).map(mapBundleComponent);
}

function getSaleSkuById(db, saleSkuId) {
  const row = db.prepare("SELECT * FROM sale_skus WHERE id = ?").get(Number(saleSkuId));
  if (!row) throw new Error("ไม่พบ Sale SKU");
  return mapSaleSku(row, listSaleSkuComponents(db, row.id));
}

function normalizeSaleSkuData(db, data = {}) {
  const saleSku = cleanText(data.saleSku).toUpperCase();
  const displayName = cleanText(data.displayName);
  if (!saleSku) throw new Error("ระบุ Sale SKU");
  if (!displayName) throw new Error("ระบุชื่อที่ขาย");

  const components = Array.isArray(data.components) ? data.components : [];
  if (!components.length) throw new Error("เพิ่ม Stock SKU component อย่างน้อย 1 รายการ");
  const normalizedComponents = components.map((component) => {
    const stockSkuId = Number(component.stockSkuId);
    if (!Number.isInteger(stockSkuId) || stockSkuId <= 0) throw new Error("เลือก Stock SKU ให้ครบ");
    const stockSku = db.prepare("SELECT id FROM stock_skus WHERE id = ? AND status = 'active'").get(stockSkuId);
    if (!stockSku) throw new Error("ไม่พบ Stock SKU ที่ใช้งานอยู่");
    return {
      stockSkuId,
      quantity: parseQuantity(component.quantity),
    };
  });
  const duplicate = normalizedComponents.find((component, index) => (
    normalizedComponents.findIndex((item) => item.stockSkuId === component.stockSkuId) !== index
  ));
  if (duplicate) throw new Error("Stock SKU component ซ้ำ");

  return {
    saleSku,
    displayName,
    platform: normalizePlatform(data.platform),
    platformProductId: cleanText(data.platformProductId),
    platformVariationId: cleanText(data.platformVariationId),
    status: normalizeStatus(data.status || "active"),
    components: normalizedComponents,
  };
}

function writeSaleSkuComponents(db, saleSkuId, components, timestamp) {
  const insert = db.prepare(`
    INSERT INTO bundle_components (sale_sku_id, stock_sku_id, quantity, created_at)
    VALUES (?, ?, ?, ?)
  `);
  for (const component of components) {
    insert.run(saleSkuId, component.stockSkuId, component.quantity, timestamp);
  }
}

function createSaleSku(rootDir, data = {}, options = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const timestamp = nowIso(options);
    const normalized = normalizeSaleSkuData(db, data);

    try {
      db.exec("BEGIN");
      const row = db.prepare(`
        INSERT INTO sale_skus (
          sale_sku, display_name, platform, platform_product_id,
          platform_variation_id, status, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *
      `).get(
        normalized.saleSku,
        normalized.displayName,
        normalized.platform,
        normalized.platformProductId,
        normalized.platformVariationId,
        normalized.status,
        timestamp,
        timestamp,
      );
      writeSaleSkuComponents(db, row.id, normalized.components, timestamp);
      const result = getSaleSkuById(db, row.id);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      if (String(error.message).includes("UNIQUE")) throw new Error("Sale SKU นี้มีอยู่แล้ว");
      throw error;
    }
  });
}

function updateSaleSku(rootDir, saleSkuId, data = {}, options = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const id = Number(saleSkuId);
    if (!Number.isInteger(id) || id <= 0) throw new Error("ไม่พบ Sale SKU");
    const timestamp = nowIso(options);
    const normalized = normalizeSaleSkuData(db, data);

    try {
      db.exec("BEGIN");
      const row = db.prepare(`
        UPDATE sale_skus
        SET sale_sku = ?,
            display_name = ?,
            platform = ?,
            platform_product_id = ?,
            platform_variation_id = ?,
            status = ?,
            updated_at = ?
        WHERE id = ?
        RETURNING *
      `).get(
        normalized.saleSku,
        normalized.displayName,
        normalized.platform,
        normalized.platformProductId,
        normalized.platformVariationId,
        normalized.status,
        timestamp,
        id,
      );
      if (!row) throw new Error("ไม่พบ Sale SKU");
      db.prepare("DELETE FROM bundle_components WHERE sale_sku_id = ?").run(id);
      writeSaleSkuComponents(db, id, normalized.components, timestamp);
      const result = getSaleSkuById(db, id);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      if (String(error.message).includes("UNIQUE")) throw new Error("Sale SKU นี้มีอยู่แล้ว");
      throw error;
    }
  });
}

function getSaleSku(rootDir, saleSkuId) {
  return withInventoryDatabase(rootDir, (db) => getSaleSkuById(db, saleSkuId));
}

function listSaleSkus(rootDir, filters = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const search = `%${cleanText(filters.search)}%`;
    const rows = db.prepare(`
      SELECT DISTINCT sale_skus.*
      FROM sale_skus
      LEFT JOIN bundle_components ON bundle_components.sale_sku_id = sale_skus.id
      LEFT JOIN stock_skus ON stock_skus.id = bundle_components.stock_sku_id
      LEFT JOIN products ON products.id = stock_skus.product_id
      WHERE (? = '%%'
        OR sale_skus.sale_sku LIKE ?
        OR sale_skus.display_name LIKE ?
        OR sale_skus.platform LIKE ?
        OR sale_skus.platform_product_id LIKE ?
        OR sale_skus.platform_variation_id LIKE ?
        OR stock_skus.sku LIKE ?
        OR products.product_code LIKE ?
        OR products.name LIKE ?)
      ORDER BY sale_skus.sale_sku ASC
    `).all(search, search, search, search, search, search, search, search, search);
    return rows.map((row) => mapSaleSku(row, listSaleSkuComponents(db, row.id)));
  });
}

function updateStockSku(rootDir, stockSkuId, data = {}, options = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const id = Number(stockSkuId);
    const productId = Number(data.productId);
    const sku = cleanText(data.sku).toUpperCase();
    if (!Number.isInteger(id) || id <= 0) throw new Error("ไม่พบ SKU");
    if (!Number.isInteger(productId) || productId <= 0) throw new Error("เลือกสินค้าแม่");
    if (!sku) throw new Error("ระบุ SKU");

    const product = db.prepare("SELECT id FROM products WHERE id = ? AND status = 'active'").get(productId);
    if (!product) throw new Error("ไม่พบสินค้าแม่ที่ใช้งานอยู่");

    const current = db.prepare("SELECT shop_id FROM stock_skus WHERE id = ?").get(id);
    if (!current) throw new Error("ไม่พบ SKU");

    try {
      const row = db.prepare(`
        UPDATE stock_skus
        SET product_id = ?,
            sku = ?,
            color = ?,
            size = ?,
            barcode = ?,
            default_unit_cost = ?,
            shop_id = ?,
            status = ?,
            updated_at = ?
        WHERE id = ?
        RETURNING *, ${SHOP_NAME}
      `).get(
        productId,
        sku,
        cleanText(data.color),
        cleanText(data.size),
        cleanText(data.barcode),
        parseMoney(data.defaultUnitCost, "ต้นทุนตั้งต้น"),
        resolveShop(db, data.shopId, current.shop_id),
        normalizeStatus(data.status),
        nowIso(options),
        id,
      );
      if (!row) throw new Error("ไม่พบ SKU");
      return mapStockSku(row);
    } catch (error) {
      if (String(error.message).includes("UNIQUE")) throw new Error("SKU นี้มีอยู่แล้ว");
      throw error;
    }
  });
}

function movementDirection(type) {
  if (IN_TYPES.has(type)) return 1;
  if (OUT_TYPES.has(type)) return -1;
  throw new Error("ประเภท movement ไม่ถูกต้อง");
}

function createMovementNo(dateText, db) {
  const compactDate = cleanText(dateText).replace(/-/g, "") || bangkokDate().replace(/-/g, "");
  const prefix = `MOV-${compactDate}-`;
  const latest = db.prepare(`
    SELECT movement_no
    FROM stock_movements
    WHERE movement_no LIKE ?
    ORDER BY movement_no DESC
    LIMIT 1
  `).get(`${prefix}%`);
  const nextSequence = latest ? Number(latest.movement_no.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(nextSequence).padStart(5, "0")}`;
}

function mapMovement(row, runningQuantity = null) {
  return {
    id: row.id,
    movementNo: row.movement_no,
    stockSkuId: row.stock_sku_id,
    movementType: row.movement_type,
    movementDate: row.movement_date,
    quantity: row.quantity,
    unitCost: money(row.unit_cost),
    totalCost: money(row.total_cost),
    referenceType: row.reference_type,
    referenceNo: row.reference_no,
    note: row.note,
    createdAt: row.created_at,
    runningQuantity,
  };
}

function imageExtension(file = {}) {
  const originalExtension = path.extname(cleanText(file.originalName)).toLowerCase();
  const typeExtension = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "image/avif": ".avif",
  }[cleanText(file.type).toLowerCase()];
  const extension = originalExtension || typeExtension;
  if (![".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".heif", ".avif"].includes(extension)) {
    throw new Error("รองรับเฉพาะรูปภาพ png, jpg, webp, gif, heic, heif หรือ avif");
  }
  return extension === ".jpeg" ? ".jpg" : extension;
}

function assertImageFile(file = {}) {
  if (!file.buffer?.length) throw new Error("เลือกรูปภาพก่อนอัปโหลด");
  const contentType = cleanText(file.type).toLowerCase();
  if (contentType && !["image/png", "image/jpeg", "image/webp", "image/gif", "image/heic", "image/heif", "image/avif"].includes(contentType)) {
    throw new Error("รองรับเฉพาะรูปภาพ png, jpg, webp, gif, heic, heif หรือ avif");
  }
}

async function saveProductImage(rootDir, productId, file = {}, options = {}) {
  const id = Number(productId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("ไม่พบสินค้าแม่");
  assertImageFile(file);

  withInventoryDatabase(rootDir, (db) => {
    const found = db.prepare("SELECT id FROM products WHERE id = ?").get(id);
    if (!found) throw new Error("ไม่พบสินค้าแม่");
  });

  const imagePath = `products/product-${id}${imageExtension(file)}`;
  const absolutePath = path.join(rootDir, "data", "inventory-images", imagePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, file.buffer);

  const product = withInventoryDatabase(rootDir, (db) => {
    db.prepare("UPDATE products SET image_path = ?, updated_at = ? WHERE id = ?").run(imagePath, nowIso(options), id);
    return mapProduct(db.prepare("SELECT * FROM products WHERE id = ?").get(id));
  });

  return {
    product,
    imagePath,
    imageUrl: imageUrl(imagePath),
  };
}

async function saveStockSkuImage(rootDir, stockSkuId, file = {}, options = {}) {
  const id = Number(stockSkuId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("ไม่พบ SKU");
  assertImageFile(file);

  withInventoryDatabase(rootDir, (db) => {
    const found = db.prepare("SELECT id FROM stock_skus WHERE id = ?").get(id);
    if (!found) throw new Error("ไม่พบ SKU");
  });

  const imagePath = `stock-skus/stock-sku-${id}${imageExtension(file)}`;
  const absolutePath = path.join(rootDir, "data", "inventory-images", imagePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, file.buffer);

  const stockSku = withInventoryDatabase(rootDir, (db) => {
    db.prepare("UPDATE stock_skus SET image_path = ?, updated_at = ? WHERE id = ?").run(imagePath, nowIso(options), id);
    const updated = db.prepare(`
      SELECT stock_skus.*, ${SHOP_NAME}, products.product_code, products.name AS product_name
      FROM stock_skus
      JOIN products ON products.id = stock_skus.product_id
      WHERE stock_skus.id = ?
    `).get(id);
    return mapStockSku(updated);
  });

  return {
    stockSku,
    imagePath,
    imageUrl: imageUrl(imagePath),
  };
}

function insertPurchaseInMovement(db, data, options) {
  const stockSkuId = Number(data.stockSkuId);
  if (!Number.isInteger(stockSkuId) || stockSkuId <= 0) throw new Error("เลือก SKU");

  const sku = db.prepare("SELECT id FROM stock_skus WHERE id = ? AND status = 'active'").get(stockSkuId);
  if (!sku) throw new Error("ไม่พบ SKU ที่ใช้งานอยู่");

  const quantity = parseQuantity(data.quantity);
  const unitCost = parseMoney(data.unitCost, "ต้นทุนต่อหน่วย");
  if (unitCost <= 0) throw new Error("purchase-in ต้องมีต้นทุนต่อหน่วย");

  const totalCost = Math.round(quantity * unitCost * 100) / 100;
  const movementDate = cleanText(data.movementDate) || bangkokDate(nowIso(options));
  const timestamp = nowIso(options);
  const movementNo = createMovementNo(movementDate, db);

  const row = db.prepare(`
    INSERT INTO stock_movements (
      movement_no, stock_sku_id, movement_type, movement_date, quantity,
      unit_cost, total_cost, reference_type, reference_no, note, created_at
    )
    VALUES (?, ?, 'purchase_in', ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING *
  `).get(
    movementNo,
    stockSkuId,
    movementDate,
    quantity,
    unitCost,
    totalCost,
    cleanText(data.referenceType) || "manual",
    cleanText(data.referenceNo),
    cleanText(data.note),
    timestamp,
  );

  return mapMovement(row);
}

function createPurchaseInMovement(rootDir, data = {}, options = {}) {
  return withInventoryDatabase(rootDir, (db) => insertPurchaseInMovement(db, data, options));
}

// Adds every line of one document, or none of them. A reference that already
// has movements is returned as it is, so a retry never adds the goods twice.
function createPurchaseInMovementsForReference(rootDir, { referenceType, referenceNo, lines = [] } = {}, options = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db.prepare("SELECT * FROM stock_movements WHERE reference_type = ? AND reference_no = ? ORDER BY id ASC")
        .all(referenceType, referenceNo).map(mapMovement);
      const movements = existing.length ? existing
        : lines.map((line) => insertPurchaseInMovement(db, { ...line, referenceType, referenceNo }, options));
      db.exec("COMMIT");
      return movements;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

function reversePurchaseInMovementsByReference(rootDirOrRequest, data = {}) {
  const rootDir = arguments.length === 1 && rootDirOrRequest && typeof rootDirOrRequest === "object"
    ? rootDirOrRequest.rootDir
    : rootDirOrRequest;
  const request = arguments.length === 1 && rootDirOrRequest && typeof rootDirOrRequest === "object"
    ? rootDirOrRequest
    : data;
  assertCanonicalReversalRequest(request);
  const expectedMovementIds = normalizeExpectedMovementIds(request);
  const referenceType = request.referenceType;
  const referenceNo = request.referenceNo;
  const cancellationReference = request.cancellationReference;
  const reversalDate = request.reversalDate;
  const timestamp = canonicalReversalTimestamp(request.now);

  return withInventoryDatabase(rootDir, (db) => {
    let transactionOpen = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;

      const referenceRows = db.prepare(`
        SELECT *
        FROM stock_movements
        WHERE reference_type = ?
          AND reference_no = ?
        ORDER BY id ASC
      `).all(referenceType, referenceNo);
      if (referenceRows.some((row) => row.movement_type !== "purchase_in")) {
        throw reversalError("STOCK_REVERSAL_SOURCE_INVALID");
      }
      const originalRows = referenceRows;
      const resolvedExpectedIds = expectedMovementIds || originalRows.map((row) => row.id);
      assertMovementSetMatches(originalRows, resolvedExpectedIds);

      if (!originalRows.length) {
        db.exec("COMMIT");
        transactionOpen = false;
        return {
          status: "not_required",
          referenceType,
          referenceNo,
          reversals: [],
        };
      }

      const relationByOriginal = new Map();
      const reversalByOriginal = new Map();
      for (const original of originalRows) {
        const relation = db.prepare(`
          SELECT *
          FROM stock_movement_reversals
          WHERE original_movement_id = ?
        `).get(original.id);
        if (!relation) continue;

        const reversal = db.prepare("SELECT * FROM stock_movements WHERE id = ?").get(relation.reversal_movement_id);
        if (!reversal
          || relation.cancellation_reference !== cancellationReference
          || reversal.movement_type !== "adjustment_out"
          || reversal.stock_sku_id !== original.stock_sku_id
          || reversal.quantity !== original.quantity
          || Number(reversal.unit_cost) !== Number(original.unit_cost)
          || Number(reversal.total_cost) !== Number(original.total_cost)
          || reversal.movement_date !== reversalDate
          || reversal.reference_type !== "workflow_cancellation"
          || reversal.reference_no !== cancellationReference) {
          throw reversalError("STOCK_REVERSAL_SOURCE_INVALID");
        }
        relationByOriginal.set(original.id, relation);
        reversalByOriginal.set(original.id, reversal);
      }

      const groupedCancellationRows = db.prepare(`
        SELECT
          stock_movements.*,
          stock_movement_reversals.original_movement_id,
          stock_movement_reversals.cancellation_reference
        FROM stock_movements
        LEFT JOIN stock_movement_reversals
          ON stock_movement_reversals.reversal_movement_id = stock_movements.id
        WHERE stock_movements.reference_type = 'workflow_cancellation'
          AND stock_movements.reference_no = ?
      `).all(cancellationReference);
      for (const groupedReversal of groupedCancellationRows) {
        const groupedOriginal = groupedReversal.original_movement_id
          ? db.prepare("SELECT * FROM stock_movements WHERE id = ?").get(groupedReversal.original_movement_id)
          : null;
        if (!groupedOriginal
          || groupedOriginal.movement_type !== "purchase_in"
          || groupedReversal.cancellation_reference !== cancellationReference
          || groupedReversal.movement_type !== "adjustment_out"
          || groupedReversal.stock_sku_id !== groupedOriginal.stock_sku_id
          || groupedReversal.quantity !== groupedOriginal.quantity
          || Number(groupedReversal.unit_cost) !== Number(groupedOriginal.unit_cost)
          || Number(groupedReversal.total_cost) !== Number(groupedOriginal.total_cost)
          || groupedReversal.movement_date !== reversalDate) {
          throw reversalError("STOCK_REVERSAL_SOURCE_INVALID");
        }
      }

      const unreversedRows = originalRows.filter((row) => !relationByOriginal.has(row.id));
      const requiredBySku = new Map();
      for (const original of unreversedRows) {
        requiredBySku.set(original.stock_sku_id, (requiredBySku.get(original.stock_sku_id) || 0) + original.quantity);
      }

      const insufficient = [];
      for (const [stockSkuId, requiredQuantity] of requiredBySku.entries()) {
        const movementRows = db.prepare(`
          SELECT movement_type, quantity
          FROM stock_movements
          WHERE stock_sku_id = ?
          ORDER BY movement_date ASC, id ASC
        `).all(stockSkuId);
        const availableQuantity = calculateBalanceFromRows(movementRows).quantityOnHand;
        if (availableQuantity < requiredQuantity) {
          const sku = db.prepare("SELECT sku FROM stock_skus WHERE id = ?").get(stockSkuId);
          insufficient.push({
            sku: sku?.sku || `SKU-${stockSkuId}`,
            availableQuantity,
            requiredQuantity,
          });
        }
      }
      if (insufficient.length) {
        throw reversalError("INSUFFICIENT_STOCK_FOR_CANCELLATION", { items: insufficient });
      }

      const insertMovement = db.prepare(`
        INSERT INTO stock_movements (
          movement_no, stock_sku_id, movement_type, movement_date, quantity,
          unit_cost, total_cost, reference_type, reference_no, note, created_at
        )
        VALUES (?, ?, 'adjustment_out', ?, ?, ?, ?, 'workflow_cancellation', ?, ?, ?)
        RETURNING *
      `);
      const insertRelation = db.prepare(`
        INSERT INTO stock_movement_reversals (
          original_movement_id, reversal_movement_id, cancellation_reference, created_at
        )
        VALUES (?, ?, ?, ?)
      `);
      for (const original of unreversedRows) {
        const movementNo = createMovementNo(reversalDate, db);
        const reversal = insertMovement.get(
          movementNo,
          original.stock_sku_id,
          reversalDate,
          original.quantity,
          original.unit_cost,
          original.total_cost,
          cancellationReference,
          "Workflow cancellation stock reversal",
          timestamp,
        );
        insertRelation.run(original.id, reversal.id, cancellationReference, timestamp);
        reversalByOriginal.set(original.id, reversal);
      }

      const result = mapReversalResult(
        originalRows,
        reversalByOriginal,
        unreversedRows.length ? "reversed" : "already_reversed",
        referenceType,
        referenceNo,
      );
      db.exec("COMMIT");
      transactionOpen = false;
      return result;
    } catch (error) {
      if (transactionOpen) db.exec("ROLLBACK");
      if (error?.safeReversalError) throw error;
      throw reversalError("STOCK_REVERSAL_FAILED");
    }
  });
}

function calculateBalanceFromRows(rows = []) {
  let quantityOnHand = 0;
  let purchaseQuantity = 0;
  let purchaseTotalCost = 0;

  for (const row of rows) {
    const direction = movementDirection(row.movement_type);
    quantityOnHand += direction * row.quantity;
    if (row.movement_type === "purchase_in") {
      purchaseQuantity += row.quantity;
      purchaseTotalCost += Number(row.total_cost || 0);
    }
  }

  const averageUnitCost = purchaseQuantity ? purchaseTotalCost / purchaseQuantity : 0;
  return {
    quantityOnHand,
    averageUnitCost: money(averageUnitCost),
    inventoryValue: money(quantityOnHand * averageUnitCost),
  };
}

function getReservedQuantity(db, stockSkuId) {
  const row = db.prepare(`
    SELECT COALESCE(SUM(quantity), 0) AS reserved_quantity
    FROM platform_order_reservations
    WHERE stock_sku_id = ?
      AND status = 'reserved'
  `).get(stockSkuId);
  return Number(row.reserved_quantity || 0);
}

function addAvailability(balance, reservedQuantity) {
  const reserved = Number(reservedQuantity || 0);
  return {
    ...balance,
    reservedQuantity: reserved,
    availableQuantity: Number(balance.quantityOnHand || 0) - reserved,
  };
}

function listInventoryBalances(rootDir) {
  return withInventoryDatabase(rootDir, (db) => {
    const skus = listStockSkus(rootDir);
    return skus.map((sku) => {
      const movements = db.prepare(`
        SELECT *
        FROM stock_movements
        WHERE stock_sku_id = ?
        ORDER BY movement_date ASC, id ASC
      `).all(sku.id);
      return {
        ...sku,
        ...addAvailability(calculateBalanceFromRows(movements), getReservedQuantity(db, sku.id)),
      };
    });
  });
}

function matchesStockListSearch(product, children, searchText) {
  if (!searchText) return true;
  const haystack = [
    product.productCode,
    product.name,
    product.category,
    product.description,
    ...children.flatMap((sku) => [sku.sku, sku.color, sku.size, sku.barcode]),
  ].join(" ").toLowerCase();
  return haystack.includes(searchText.toLowerCase());
}

function filterStockListChildren(product, children, filters = {}) {
  const searchText = cleanText(filters.search);
  const stockStatus = cleanText(filters.stockStatus || filters.stock || "all");
  const productMatches = matchesStockListSearch(product, [], searchText);

  return children.filter((sku) => {
    const childMatches = !searchText || productMatches || matchesStockListSearch(product, [sku], searchText);
    const quantity = Number(sku.quantityOnHand || 0);
    const stockMatches = stockStatus === "in_stock"
      ? quantity > 0
      : stockStatus === "zero"
        ? quantity === 0
        : true;
    return childMatches && stockMatches && matchesShop(sku, filters.shop);
  });
}

function listInventoryStockGroups(rootDir, filters = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const category = cleanText(filters.category);
    const rows = db.prepare(`
      SELECT
        products.id AS product_id,
        products.product_code,
        products.name AS product_name,
        products.category,
        products.description,
        products.image_path AS product_image_path,
        products.status AS product_status,
        products.created_at AS product_created_at,
        products.updated_at AS product_updated_at,
        stock_skus.id AS stock_sku_id,
        stock_skus.sku,
        stock_skus.color,
        stock_skus.size,
        stock_skus.barcode,
        stock_skus.shop_id,
        ${SHOP_NAME},
        stock_skus.default_unit_cost,
        stock_skus.image_path AS stock_sku_image_path,
        stock_skus.status AS stock_sku_status,
        stock_skus.created_at AS stock_sku_created_at,
        stock_skus.updated_at AS stock_sku_updated_at,
        COALESCE(SUM(
          CASE
            WHEN stock_movements.movement_type IN ('purchase_in', 'return_in', 'adjustment_in') THEN stock_movements.quantity
            WHEN stock_movements.movement_type IN ('sale_out', 'adjustment_out') THEN -stock_movements.quantity
            ELSE 0
          END
        ), 0) AS quantity_on_hand,
        COALESCE(SUM(CASE WHEN stock_movements.movement_type = 'purchase_in' THEN stock_movements.quantity ELSE 0 END), 0) AS purchase_quantity,
        COALESCE(SUM(CASE WHEN stock_movements.movement_type = 'purchase_in' THEN stock_movements.total_cost ELSE 0 END), 0) AS purchase_total_cost
      FROM products
      LEFT JOIN stock_skus ON stock_skus.product_id = products.id
      LEFT JOIN stock_movements ON stock_movements.stock_sku_id = stock_skus.id
      WHERE (? = '' OR products.category = ?)
      GROUP BY products.id, stock_skus.id
      ORDER BY products.product_code ASC, stock_skus.sku ASC
    `).all(category, category);

    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.product_id)) {
        groups.set(row.product_id, {
          id: row.product_id,
          productCode: row.product_code,
          name: row.product_name,
          category: row.category,
          description: row.description,
          imagePath: row.product_image_path || "",
          imageUrl: imageUrl(row.product_image_path),
          status: row.product_status,
          createdAt: row.product_created_at,
          updatedAt: row.product_updated_at,
          childCount: 0,
          totalQuantityOnHand: 0,
          totalInventoryValue: "0.00",
          children: [],
        });
      }

      if (!row.stock_sku_id) continue;
      const averageUnitCost = row.purchase_quantity ? Number(row.purchase_total_cost || 0) / row.purchase_quantity : 0;
      const quantityOnHand = Number(row.quantity_on_hand || 0);
      const reservedQuantity = getReservedQuantity(db, row.stock_sku_id);
      const inventoryValue = quantityOnHand * averageUnitCost;
      groups.get(row.product_id).children.push({
        id: row.stock_sku_id,
        productId: row.product_id,
        productCode: row.product_code,
        productName: row.product_name,
        sku: row.sku,
        color: row.color,
        size: row.size,
        barcode: row.barcode,
        shopId: row.shop_id ?? null,
        shopName: row.shop_name || "",
        defaultUnitCost: money(row.default_unit_cost),
        imagePath: row.stock_sku_image_path || "",
        imageUrl: imageUrl(row.stock_sku_image_path),
        status: row.stock_sku_status,
        createdAt: row.stock_sku_created_at,
        updatedAt: row.stock_sku_updated_at,
        quantityOnHand,
        reservedQuantity,
        availableQuantity: quantityOnHand - reservedQuantity,
        averageUnitCost: money(averageUnitCost),
        inventoryValue: money(inventoryValue),
      });
    }

    return [...groups.values()]
      .map((group) => {
        const filteredChildren = filterStockListChildren(group, group.children, filters);
        const totalInventoryValue = filteredChildren.reduce((sum, sku) => sum + Number(sku.inventoryValue || 0), 0);
        return {
          ...group,
          childCount: filteredChildren.length,
          totalQuantityOnHand: filteredChildren.reduce((sum, sku) => sum + Number(sku.quantityOnHand || 0), 0),
          totalReservedQuantity: filteredChildren.reduce((sum, sku) => sum + Number(sku.reservedQuantity || 0), 0),
          totalAvailableQuantity: filteredChildren.reduce((sum, sku) => sum + Number(sku.availableQuantity || 0), 0),
          totalInventoryValue: money(totalInventoryValue),
          children: filteredChildren,
        };
      })
      .filter((group) => group.children.length > 0 || (!cleanText(filters.shop) && matchesStockListSearch(group, [], cleanText(filters.search)) && cleanText(filters.stockStatus || filters.stock || "all") === "all"));
  });
}

function getInventoryProductDetail(rootDir, productId) {
  return withInventoryDatabase(rootDir, (db) => {
    const id = Number(productId);
    if (!Number.isInteger(id) || id <= 0) throw new Error("ไม่พบสินค้าแม่");

    const productRow = db.prepare("SELECT * FROM products WHERE id = ?").get(id);
    if (!productRow) throw new Error("ไม่พบสินค้าแม่");
    const product = mapProduct(productRow);

    const childRows = db.prepare(`
      SELECT
        stock_skus.*,
        ${SHOP_NAME},
        products.product_code,
        products.name AS product_name,
        COALESCE(SUM(
          CASE
            WHEN stock_movements.movement_type IN ('purchase_in', 'return_in', 'adjustment_in') THEN stock_movements.quantity
            WHEN stock_movements.movement_type IN ('sale_out', 'adjustment_out') THEN -stock_movements.quantity
            ELSE 0
          END
        ), 0) AS quantity_on_hand,
        COALESCE(SUM(CASE WHEN stock_movements.movement_type = 'purchase_in' THEN stock_movements.quantity ELSE 0 END), 0) AS purchase_quantity,
        COALESCE(SUM(CASE WHEN stock_movements.movement_type = 'purchase_in' THEN stock_movements.total_cost ELSE 0 END), 0) AS purchase_total_cost
      FROM stock_skus
      JOIN products ON products.id = stock_skus.product_id
      LEFT JOIN stock_movements ON stock_movements.stock_sku_id = stock_skus.id
      WHERE stock_skus.product_id = ?
      GROUP BY stock_skus.id
      ORDER BY stock_skus.sku ASC
    `).all(id);

    const children = childRows.map((row) => {
      const averageUnitCost = row.purchase_quantity ? Number(row.purchase_total_cost || 0) / row.purchase_quantity : 0;
      const quantityOnHand = Number(row.quantity_on_hand || 0);
      const reservedQuantity = getReservedQuantity(db, row.id);
      const inventoryValue = quantityOnHand * averageUnitCost;
      return {
        ...mapStockSku(row),
        quantityOnHand,
        reservedQuantity,
        availableQuantity: quantityOnHand - reservedQuantity,
        averageUnitCost: money(averageUnitCost),
        inventoryValue: money(inventoryValue),
      };
    });

    const movementRows = db.prepare(`
      SELECT
        stock_movements.*,
        stock_skus.sku,
        stock_skus.color,
        stock_skus.size,
        stock_skus.barcode,
        products.product_code,
        products.name AS product_name
      FROM stock_movements
      JOIN stock_skus ON stock_skus.id = stock_movements.stock_sku_id
      JOIN products ON products.id = stock_skus.product_id
      WHERE stock_skus.product_id = ?
      ORDER BY stock_movements.movement_date DESC, stock_movements.id DESC
    `).all(id);

    return {
      product,
      summary: {
        childCount: children.length,
        totalQuantityOnHand: children.reduce((sum, sku) => sum + Number(sku.quantityOnHand || 0), 0),
        totalReservedQuantity: children.reduce((sum, sku) => sum + Number(sku.reservedQuantity || 0), 0),
        totalAvailableQuantity: children.reduce((sum, sku) => sum + Number(sku.availableQuantity || 0), 0),
        totalInventoryValue: money(children.reduce((sum, sku) => sum + Number(sku.inventoryValue || 0), 0)),
      },
      children,
      movements: movementRows.map((row) => ({
        ...mapMovement(row),
        sku: row.sku,
        color: row.color,
        size: row.size,
        barcode: row.barcode,
        productCode: row.product_code,
        productName: row.product_name,
      })),
    };
  });
}

function getInventoryDashboardSummary(rootDir, options = {}) {
  const balances = listInventoryBalances(rootDir);
  const totalInventoryValue = balances.reduce((sum, sku) => sum + Number(sku.inventoryValue || 0), 0);
  const totalQuantityOnHand = balances.reduce((sum, sku) => sum + Number(sku.quantityOnHand || 0), 0);
  const totalReservedQuantity = balances.reduce((sum, sku) => sum + Number(sku.reservedQuantity || 0), 0);

  return {
    asOfDate: cleanText(options.asOfDate) || bangkokDate(nowIso(options)),
    stockSkuCount: balances.length,
    totalQuantityOnHand,
    totalReservedQuantity,
    totalAvailableQuantity: totalQuantityOnHand - totalReservedQuantity,
    zeroQuantitySkuCount: balances.filter((sku) => Number(sku.quantityOnHand || 0) === 0).length,
    totalInventoryValue: money(totalInventoryValue),
  };
}

function getStockCard(rootDir, stockSkuId) {
  return withInventoryDatabase(rootDir, (db) => {
    const sku = db.prepare(`
      SELECT stock_skus.*, products.product_code, products.name AS product_name
      FROM stock_skus
      JOIN products ON products.id = stock_skus.product_id
      WHERE stock_skus.id = ?
    `).get(Number(stockSkuId));
    if (!sku) throw new Error("ไม่พบ SKU");

    const rows = db.prepare(`
      SELECT *
      FROM stock_movements
      WHERE stock_sku_id = ?
      ORDER BY movement_date ASC, id ASC
    `).all(Number(stockSkuId));

    let runningQuantity = 0;
    const movements = rows.map((row) => {
      runningQuantity += movementDirection(row.movement_type) * row.quantity;
      return mapMovement(row, runningQuantity);
    });

    const balance = calculateBalanceFromRows(rows);
    return {
      sku: mapStockSku(sku),
      movements,
      balance: addAvailability(balance, getReservedQuantity(db, Number(stockSkuId))),
    };
  });
}

function listStockInReport(rootDir, filters = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const limit = Math.max(1, Math.min(Number.parseInt(String(filters.limit || "10"), 10) || 10, 500));
    const rows = db.prepare(`
      SELECT
        stock_movements.*,
        stock_skus.sku,
        stock_skus.color,
        stock_skus.size,
        stock_skus.default_unit_cost,
        products.id AS product_id,
        products.product_code,
        products.name AS product_name,
        products.category
      FROM stock_movements
      JOIN stock_skus ON stock_skus.id = stock_movements.stock_sku_id
      JOIN products ON products.id = stock_skus.product_id
      WHERE stock_movements.movement_type = 'purchase_in'
      ORDER BY stock_movements.movement_date DESC, stock_movements.id DESC
      LIMIT ?
    `).all(limit);

    return rows.map((row) => ({
      ...mapMovement(row),
      sku: row.sku,
      color: row.color,
      size: row.size,
      productId: row.product_id,
      productCode: row.product_code,
      productName: row.product_name,
      category: row.category,
    }));
  });
}

function listStockMovementsByReference(rootDir, referenceType, referenceNo) {
  return withInventoryDatabase(rootDir, (db) => {
    const rows = db.prepare(`
      SELECT *
      FROM stock_movements
      WHERE reference_type = ?
        AND reference_no = ?
      ORDER BY movement_date ASC, id ASC
    `).all(cleanText(referenceType), cleanText(referenceNo));
    return rows.map((row) => mapMovement(row));
  });
}

module.exports = {
  createProductCategory,
  createProduct,
  createPurchaseInMovement,
  createPurchaseInMovementsForReference,
  reversePurchaseInMovementsByReference,
  createSaleSku,
  createStockSku,
  getInventoryProductDetail,
  getInventoryDashboardSummary,
  getSaleSku,
  getStockCard,
  listInventoryBalances,
  listInventoryStockGroups,
  listProductCategories,
  listProducts,
  listSaleSkus,
  listStockInReport,
  listStockMovementsByReference,
  listStockSkus,
  saveProductImage,
  saveStockSkuImage,
  updateProductCategory,
  updateProduct,
  updateSaleSku,
  updateStockSku,
};
