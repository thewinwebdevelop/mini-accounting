"use strict";
// The shop that sells a child SKU. The shops of stock-shops.logic.js are something else: companies we buy from.
const { withInventoryDatabase } = require("./inventory-db.logic.js");

const fail = (message) => { throw new Error(message); };
const shopName = (value) => String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
// "MINT", "mint" and "M int" are one shop.
const shopKey = (value) => shopName(value).toLowerCase().replace(/\s/g, "");

function shopFields(data = {}) {
  const name = shopName(data.name);
  if (!name) fail("ระบุชื่อร้าน");
  if (name.length > 100) fail("ชื่อร้านยาวเกิน 100 ตัวอักษร");
  const sortText = String(data.sortOrder ?? "").trim();
  if (sortText && !/^\d{1,9}$/.test(sortText)) fail("ลำดับร้านต้องเป็นตัวเลขที่ไม่ติดลบ");
  const status = String(data.status || "active").trim();
  if (!["active", "inactive"].includes(status)) fail("สถานะไม่ถูกต้อง");
  return { name, sortOrder: Number(sortText || 0), status };
}

// undefined: the caller did not mention the shop. null: no shop chosen.
function parseShopId(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : fail("ไม่พบร้านที่ใช้งานอยู่");
}

function parseShopSelection(data = {}) {
  if (!Array.isArray(data.stockSkuIds) || !data.stockSkuIds.length) fail("เลือก Stock SKU อย่างน้อย 1 รายการ");
  if (data.stockSkuIds.length > 1000) fail("เลือกได้ครั้งละไม่เกิน 1,000 รายการ");
  const shopId = parseShopId(data.shopId);
  if (shopId === undefined) fail("เลือกร้าน");
  const stockSkuIds = [...new Set(data.stockSkuIds.map(Number))];
  if (stockSkuIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) fail("ไม่พบ SKU");
  return { stockSkuIds, shopId };
}

// The stock list filter: "" is every SKU, "none" is those still without a shop.
function matchesShop(sku, filter) {
  const wanted = String(filter ?? "").trim();
  return !wanted || (wanted === "none" ? !sku.shopId : String(sku.shopId ?? "") === wanted);
}

function mapShop(row) {
  return { id: row.id, name: row.name, sortOrder: row.sort_order, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at };
}

// A closed shop can stay on the SKU that already has it, but nothing new can choose it.
function resolveShop(db, value, currentId = null) {
  const id = parseShopId(value);
  if (id === undefined) return currentId;
  if (id === null || id === currentId) return id;
  if (!db.prepare("SELECT id FROM inventory_shops WHERE id = ? AND status = 'active'").get(id)) fail("ไม่พบร้านที่ใช้งานอยู่");
  return id;
}

function listShops(rootDir, { includeInactive = false } = {}) {
  return withInventoryDatabase(rootDir, (db) => db.prepare(`
    SELECT * FROM inventory_shops WHERE (? = 1 OR status = 'active') ORDER BY sort_order ASC, name ASC
  `).all(includeInactive ? 1 : 0).map(mapShop));
}

function saveShop(rootDir, data = {}) {
  return withInventoryDatabase(rootDir, (db) => {
    const { name, sortOrder, status } = shopFields(data);
    const now = new Date().toISOString();
    try {
      const row = data.id
        ? db.prepare("UPDATE inventory_shops SET name = ?, name_key = ?, sort_order = ?, status = ?, updated_at = ? WHERE id = ? RETURNING *")
          .get(name, shopKey(name), sortOrder, status, now, Number(data.id))
        : db.prepare("INSERT INTO inventory_shops (name, name_key, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING *")
          .get(name, shopKey(name), sortOrder, now, now);
      return row ? mapShop(row) : fail("ไม่พบร้าน");
    } catch (error) {
      if (String(error.message).includes("UNIQUE")) fail("ร้านนี้มีอยู่แล้ว");
      throw error;
    }
  });
}

// All of the chosen SKUs change or none does, and nothing but their shop.
function setStockSkuShop(rootDir, data = {}) {
  const { stockSkuIds, shopId } = parseShopSelection(data);
  return withInventoryDatabase(rootDir, (db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      resolveShop(db, shopId);
      const update = db.prepare("UPDATE stock_skus SET shop_id = ?, updated_at = ? WHERE id = ?");
      const now = new Date().toISOString();
      for (const id of stockSkuIds) if (!update.run(shopId, now, id).changes) fail("ไม่พบ SKU");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return { updated: stockSkuIds.length };
  });
}

module.exports = { listShops, matchesShop, parseShopId, parseShopSelection, resolveShop, saveShop, setStockSkuShop, shopFields, shopKey };
