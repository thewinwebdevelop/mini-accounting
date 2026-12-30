import { aliases } from "./aliases.mjs";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const text = z.string().trim().max(180);
const required = text.min(1);
const component = z
  .object({
    sku: required,
    quantity: z.number().int().min(1).max(999),
    owner: z
      .enum(["unknown", "consignment", "company", "mixed"])
      .default("unknown"),
    cost: z.number().min(0).max(9999999).nullable().default(null),
  })
  .strict();
export const row = z
  .object({
    shop: required,
    parent: required,
    option: required,
    productId: text.default(""),
    variationId: text.default(""),
    saleSku: text.default(""),
    note: text.default(""),
    components: z.array(component).min(1).max(100),
  })
  .strict();
export const batch = z
  .object({
    revision: z.number().int().nonnegative(),
    items: z.array(row).min(1).max(200),
  })
  .strict();
const normalize = (v) => v.normalize("NFC").toUpperCase().replace(/\s+/g, " ");
export const key = (r) =>
  JSON.stringify([r.shop, r.parent, r.option].map(normalize));
function check(condition, message) {
  if (!condition) throw Error(message);
}

export function openStore(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "mapping.sqlite"));
  db.exec(
    "PRAGMA busy_timeout=4000; CREATE TABLE IF NOT EXISTS versions(id INTEGER PRIMARY KEY, stamp TEXT, actor TEXT, data TEXT)",
  );
  function state() {
    const last = db
      .prepare("SELECT * FROM versions ORDER BY id DESC LIMIT 1")
      .get();
    return last
      ? { revision: last.id, ...JSON.parse(last.data) }
      : { revision: 0, approved: [], drafts: [] };
  }
  function catalog() {
    try {
      return JSON.parse(readFileSync(join(dir, "catalog.json"), "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return { items: [] };
      throw e;
    }
  }
  function save(input, action, actor) {
    check(
      ["draft", "review", "discard"].includes(action) &&
        (actor === "web" || action === "draft"),
      "ไม่มีสิทธิ์ดำเนินการ",
    );
    const parsed = batch.safeParse(input);
    check(parsed.success, "ตรวจชื่อร้าน รุ่น ตัวเลือก SKU และจำนวนเต็มบวก");
    const { revision, items } = parsed.data;
    db.exec("BEGIN IMMEDIATE");
    try {
      const s = state();
      check(s.revision === revision, "ข้อมูลเปลี่ยนแล้ว กรุณาโหลดใหม่ก่อนแก้ไข");
      const keys = new Set(items.map(key));
      check(keys.size === items.length, "ตัวเลือกซ้ำในชุดที่ส่ง");
      const stamp = new Date().toISOString();
      for (const r of items) {
        check(
          !!r.productId === !!r.variationId,
          "กรอก Product ID และ Variation ID คู่กัน",
        );
        check(
          new Set(r.components.map((c) => normalize(c.sku))).size ===
            r.components.length,
          "SKU ชิ้นส่วนซ้ำ ให้เพิ่มจำนวนแทน",
        );
        if (action === "discard")
          check(
            s.drafts.some((d) => key(d) === key(r)),
            "ไม่พบร่าง",
          );
      }
      s.drafts = s.drafts.filter((d) => !keys.has(key(d)));
      if (action === "review")
        s.approved = s.approved.filter((d) => !keys.has(key(d)));
      if (action !== "discard")
        s[action === "review" ? "approved" : "drafts"].push(
          ...items.map((r) => ({ ...r, stamp, actor })),
        );
      const ids = new Map();
      for (const r of [...s.approved, ...s.drafts]) {
        if (!r.productId) continue;
        const id = JSON.stringify([
          normalize(r.shop),
          r.productId,
          r.variationId,
        ]);
        check(
          !ids.has(id) || ids.get(id) === key(r),
          "รหัสตัวเลือก Shopee ใช้กับรายการอื่นแล้ว",
        );
        ids.set(id, key(r));
      }
      db.prepare("INSERT INTO versions(stamp,actor,data) VALUES(?,?,?)").run(
        stamp,
        actor,
        JSON.stringify({ approved: s.approved, drafts: s.drafts }),
      );
      db.exec("COMMIT");
      return state();
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  return {
    alias: aliases(db, state),
    state,
    save,
    catalog,
    close: () => db.close(),
  };
}
