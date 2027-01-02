import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const inventory = require("../forms/inventory.logic.js");
const shops = require("../forms/inventory-shops.logic.js");
const { openInventoryDatabase } = require("../forms/inventory-db.logic.js");
const { createInventoryCloudRepository } = require("../forms/inventory-cloud.repository.js");
const { planMigration } = await import("../scripts/migrate-local-to-supabase.mjs");

async function makeRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "sweet-house-shops-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function makeProduct(root, count = 2) {
  const product = inventory.createProduct(root, { productCode: "SH-9001", name: "เสื้อทดสอบ", category: "เสื้อ" });
  const skus = Array.from({ length: count }, (_, i) => inventory.createStockSku(root, { productId: product.id, sku: `SH-9001-${i}`, color: `สี${i}`, defaultUnitCost: "50" }));
  return { product, skus };
}

const shopsOf = (root, filters) => inventory.listInventoryStockGroups(root, filters).flatMap((group) => group.children.map((sku) => [sku.sku, sku.shopName]));

test("the three first shops exist, and a name that differs only in letter case or spaces is the same shop", async (t) => {
  const root = await makeRoot(t);
  assert.deepEqual(shops.listShops(root).map((shop) => [shop.id, shop.name]), [[1, "Khamika"], [2, "Momay"], [3, "Mint"]]);
  for (const name of ["MINT", " m i n t ", "Mint\u00a0"]) assert.throws(() => shops.saveShop(root, { name }), /ร้านนี้มีอยู่แล้ว/);
  assert.throws(() => shops.saveShop(root, { name: "  " }), /ระบุชื่อร้าน/);
  assert.throws(() => shops.saveShop(root, { name: "x", sortOrder: "-1" }), /ลำดับร้าน/);
  const added = shops.saveShop(root, { name: "  Sweet   House ", sortOrder: "5" });
  assert.equal(added.name, "Sweet House");
  assert.throws(() => shops.saveShop(root, { id: added.id, name: "momay" }), /ร้านนี้มีอยู่แล้ว/);
  assert.throws(() => shops.saveShop(root, { id: 999, name: "ไม่มี" }), /ไม่พบร้าน/);
  // A renamed first shop must not come back when the database is opened again.
  shops.saveShop(root, { id: 1, name: "Khamika Shop", sortOrder: 10 });
  assert.deepEqual(shops.listShops(root).map((shop) => shop.name), ["Sweet House", "Khamika Shop", "Momay", "Mint"]);
});

test("a SKU keeps its shop until the caller changes it, and a new one has none", async (t) => {
  const root = await makeRoot(t);
  const { product, skus: [first] } = makeProduct(root);
  assert.deepEqual([first.shopId, first.shopName], [null, ""]);
  const save = (data) => inventory.updateStockSku(root, first.id, { productId: product.id, sku: first.sku, color: first.color, defaultUnitCost: "50", ...data });
  assert.equal(save({ shopId: "3" }).shopName, "Mint");
  assert.equal(save({ color: "ใหม่" }).shopName, "Mint");
  assert.equal((await inventory.saveStockSkuImage(root, first.id, { originalName: "x.png", buffer: Buffer.from("x") })).stockSku.shopName, "Mint");
  assert.equal(inventory.getInventoryProductDetail(root, product.id).children[0].shopName, "Mint");
  assert.equal(inventory.listStockSkus(root)[0].shopName, "Mint");
  assert.throws(() => save({ shopId: "99" }), /ไม่พบร้าน/);
  assert.throws(() => save({ shopId: "1.5" }), /ไม่พบร้าน/);
  // A closed shop stays where it is and cannot be chosen again.
  shops.saveShop(root, { id: 3, name: "Mint", status: "inactive" });
  assert.equal(save({ shopId: "3" }).shopName, "Mint");
  assert.equal(save({ shopId: "" }).shopId, null);
  assert.throws(() => save({ shopId: "3" }), /ไม่พบร้าน/);
  assert.equal(inventory.createStockSku(root, { productId: product.id, sku: "SH-9001-X", defaultUnitCost: "1", shopId: 2 }).shopName, "Momay");
});

test("many SKUs get one shop together or not at all, and the stock list filters by shop", async (t) => {
  const root = await makeRoot(t);
  const { skus } = makeProduct(root, 3);
  assert.deepEqual(shops.setStockSkuShop(root, { stockSkuIds: [skus[0].id, skus[1].id, skus[1].id], shopId: "1" }), { updated: 2 });
  assert.deepEqual(shopsOf(root), [["SH-9001-0", "Khamika"], ["SH-9001-1", "Khamika"], ["SH-9001-2", ""]]);
  for (const data of [{ stockSkuIds: [skus[0].id, 999], shopId: 2 }, { stockSkuIds: [skus[0].id], shopId: 99 }, { stockSkuIds: [], shopId: 2 }, { stockSkuIds: [skus[0].id] }]) {
    assert.throws(() => shops.setStockSkuShop(root, data));
  }
  shops.setStockSkuShop(root, { stockSkuIds: [skus[1].id], shopId: 2 });
  // Two colours of one product belong to different shops.
  assert.deepEqual(shopsOf(root, { shop: "1" }), [["SH-9001-0", "Khamika"]]);
  assert.deepEqual(shopsOf(root, { shop: "2" }), [["SH-9001-1", "Momay"]]);
  assert.deepEqual(shopsOf(root, { shop: "none" }), [["SH-9001-2", ""]]);
  assert.deepEqual(inventory.listInventoryStockGroups(root, { shop: "3" }), []);
  const after = inventory.listStockSkus(root)[0];
  assert.deepEqual([after.sku, after.color, after.defaultUnitCost, after.status], [skus[0].sku, skus[0].color, skus[0].defaultUnitCost, skus[0].status]);
});

test("a database made before shops opens with its SKUs unchanged and without a shop", async (t) => {
  const root = await makeRoot(t);
  const { skus } = makeProduct(root, 1);
  const db = openInventoryDatabase(root);
  db.exec("PRAGMA foreign_keys = OFF; ALTER TABLE stock_skus DROP COLUMN shop_id; DROP TABLE inventory_shops; DELETE FROM inventory_schema_migrations WHERE version = 10");
  db.close();
  const [sku] = inventory.listStockSkus(root);
  assert.deepEqual([sku.sku, sku.shopId, shops.listShops(root).length], [skus[0].sku, null, 3]);
});

test("copying to Supabase sends only the shops that are used", async (t) => {
  const root = await makeRoot(t);
  const { skus } = makeProduct(root);
  const before = await planMigration({ rootDir: root });
  assert.ok(!before.records.some((record) => record.table === "inventory_shops" || "shop_source_id" in record.row));
  assert.ok(!("shops" in before.counts));
  shops.setStockSkuShop(root, { stockSkuIds: [skus[0].id], shopId: 3 });
  const { records, counts } = await planMigration({ rootDir: root });
  assert.equal(counts.shops, 1);
  assert.equal(records.find((record) => record.table === "inventory_shops").row.name, "Mint");
  assert.ok(records.findIndex((record) => record.table === "inventory_shops") < records.findIndex((record) => record.table === "inventory_stock_skus"));
  assert.deepEqual(records.filter((record) => record.table === "inventory_stock_skus").map((record) => record.row.shop_source_id), [3, undefined]);
});

// Just enough of PostgREST: read a table, upsert by source_key, and the two functions.
function fakeCloud() {
  const tables = {
    inventory_shops: ["Khamika", "Momay", "Mint"].map((name, i) => ({ source_key: `inventory_shop:${i + 1}`, source_id: i + 1, name, sort_order: i * 10, status: "active" })),
    inventory_products: [{ source_key: "product:1", source_id: 1, product_code: "SH-9001", name: "เสื้อ", status: "active" }],
    inventory_stock_skus: [1, 2].map((id) => ({ source_key: `stock_sku:${id}`, source_id: id, product_source_id: 1, sku: `SH-9001-${id}`, status: "active", shop_source_id: null })),
  };
  const bodies = [];
  const reply = (status, data) => new Response(JSON.stringify(data), { status });
  let nextId = 100;
  const fetchImpl = async (input, { method = "GET", body } = {}) => {
    const url = new URL(input);
    const table = url.pathname.split("/").at(-1);
    const data = body ? JSON.parse(body) : null;
    if (table === "allocate_inventory_source_id") return reply(200, nextId++);
    if (table === "set_inventory_stock_sku_shop") {
      bodies.push(data);
      if (data.p_stock_sku_ids.includes(404)) return reply(400, { code: "P0001", message: "STOCK_SKU_NOT_FOUND" });
      for (const row of tables.inventory_stock_skus) if (data.p_stock_sku_ids.includes(row.source_id)) row.shop_source_id = data.p_shop_id;
      return reply(200, data.p_stock_sku_ids.length);
    }
    if (method === "GET") {
      const filters = [...url.searchParams].filter(([, value]) => value.startsWith("eq."));
      return reply(200, tables[table].filter((row) => filters.every(([key, value]) => String(row[key]) === value.slice(3))));
    }
    bodies.push(data);
    if (table === "inventory_shops" && data.name === "Race") return reply(409, { code: "23505" });
    const row = tables[table].find((item) => item.source_key === data.source_key);
    if (row) Object.assign(row, data); else tables[table].push(data);
    return reply(201, [row || data]);
  };
  const client = { url: "https://cloud.test", serviceRoleKey: "test", fetchImpl };
  return { tables, bodies, cloud: createInventoryCloudRepository({ client }) };
}

test("Supabase: shops are added once, and a SKU save without a shop never clears it", async () => {
  const { cloud, tables, bodies } = fakeCloud();
  await assert.rejects(cloud.saveShop({ name: " MI NT" }), /ร้านนี้มีอยู่แล้ว/);
  await assert.rejects(cloud.saveShop({ name: "Race" }), /ร้านนี้มีอยู่แล้ว/);
  await assert.rejects(cloud.saveShop({ id: 55, name: "ไม่มี" }), /ไม่พบร้าน/);
  const added = await cloud.saveShop({ name: "New  Shop" });
  assert.equal(added.name, "New Shop");
  assert.deepEqual(await cloud.setStockSkuShop({ stockSkuIds: [1, 2], shopId: String(added.id) }), { updated: 2 });
  await assert.rejects(cloud.setStockSkuShop({ stockSkuIds: [1, 404], shopId: 1 }), /ไม่พบ/);

  const sku = { id: 1, productId: 1, sku: "SH-9001-1", color: "แดง", defaultUnitCost: "10", status: "active" };
  assert.equal((await cloud.saveStockSku(sku)).shopName, "New Shop");
  assert.ok(!("shop_source_id" in bodies.at(-1)));
  assert.equal(tables.inventory_stock_skus[0].shop_source_id, added.id);
  assert.equal((await cloud.saveStockSku({ ...sku, shopId: "2" })).shopName, "Momay");
  await assert.rejects(cloud.saveStockSku({ ...sku, shopId: "77" }), /ไม่พบร้าน/);

  await cloud.saveShop({ id: 2, name: "Momay", status: "inactive" });
  assert.equal((await cloud.saveStockSku({ ...sku, shopId: "2" })).shopName, "Momay");
  await assert.rejects(cloud.saveStockSku({ ...sku, id: 2, sku: "SH-9001-2", shopId: "2" }), /ไม่พบร้าน/);
  assert.equal((await cloud.saveStockSku({ ...sku, shopId: "" })).shopId, null);
  assert.deepEqual((await cloud.listShops()).map((shop) => shop.name), ["Khamika", "Mint", "New Shop"]);
});
