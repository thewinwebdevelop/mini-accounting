import { z } from "zod";
import { key } from "./store.mjs";
const str = z.string().trim().max(250);
const variant = z.object({
  shop: str.min(1),
  parent: str,
  sku: str,
  option: str,
  productId: str.min(1),
  variationId: str,
  title: z.string().max(600),
});
export const id = (v) => JSON.stringify([v.shop, v.productId, v.variationId]);
const norm = (s) => s.normalize("NFC").toUpperCase().replace(/\s+/gu, "");
function model(r) {
  return r.components[0].sku.match(/^SH-\d+/i)?.[0].toUpperCase() || "";
}
function suggest(r, variants, previous) {
  const master = model(r),
    local = variants.filter((v) => v.shop === r.shop);
  const old = previous?.target;
  const idMatches = local.filter((v) =>
    r.productId
      ? v.productId === r.productId && v.variationId === r.variationId
      : old && id(v) === id(old),
  );
  const sku = local.filter((v) => r.saleSku && norm(v.sku) === norm(r.saleSku));
  const group = local.filter(
    (v) =>
      master &&
      (norm(v.parent) === master ||
        v.title.match(/#\s*(\d+)/)?.[1] === master.slice(3)),
  );
  const exact = group.filter(
    (v) => norm(v.option || "ไม่ระบุ") === norm(r.option),
  );
  const byOption = exact.length
    ? exact
    : local.filter((v) => v.option && norm(v.option) === norm(r.option));
  const top = idMatches.length
    ? idMatches
    : sku.length
      ? sku
      : byOption.length === 1
        ? byOption
        : exact;
  const candidates = [...new Set([...top, ...sku, ...exact, ...group])];
  const target = top.length === 1 ? top[0] : null;
  const reason = !target
    ? top.length > 1
      ? "ตรงหลายรายการ"
      : group.length
        ? "ตัวเลือกเปลี่ยน"
        : "ไม่พบรุ่น"
    : idMatches.length
      ? "Product ID + Variation ID"
      : sku.length
        ? "รหัสเดิมตรง"
        : "รุ่นและตัวเลือกตรง";
  const conflict =
    target &&
    (!exact.includes(target) ||
      [target.sku, target.parent].some((code) => {
        const digits = code.match(/^SH-(?:[a-z]+-)?(\d+)(?:-|$)/i)?.[1];
        return digits && master && "SH-" + digits !== master;
      }) ||
      (old && !idMatches.length) ||
      sku.some((v) => v !== target) ||
      (r.productId && !idMatches.length) ||
      (target.sku &&
        local.some((v) => v !== target && norm(v.sku) === norm(target.sku))));
  return {
    master,
    target,
    candidates: candidates.map(id),
    reason: conflict
      ? "เลขรุ่นหรือรหัสขัดกัน"
      : target && !target.sku
        ? "ไม่มี SKU ใช้ ID ตรวจคู่"
        : reason,
    status: !target || conflict || !target.sku ? "check" : "suggested",
  };
}
export function aliases(db, state) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS alias_imports(rev INTEGER PRIMARY KEY,stamp TEXT,source TEXT,variants TEXT); CREATE TABLE IF NOT EXISTS alias_log(seq INTEGER PRIMARY KEY,rev INTEGER,ref TEXT,stamp TEXT,entry TEXT)",
  );
  function snapshot() {
    const imp = db
      .prepare("SELECT * FROM alias_imports ORDER BY rev DESC LIMIT 1")
      .get();
    const history = {},
      entries = new Map();
    for (const { seq, ref, stamp, entry } of db
      .prepare("SELECT * FROM alias_log ORDER BY seq")
      .all()) {
      const e = { ...JSON.parse(entry), seq, stamp };
      (history[ref] ??= []).push(e);
      entries.set(ref, e);
    }
    const s = state(),
      all = new Map([...s.approved, ...s.drafts].map((r) => [key(r), r]));
    const rows = [...all].map(([ref, r]) => ({
      ref,
      shop: r.shop,
      parent: r.parent,
      option: r.option,
      saleSku: r.saleSku,
      components: r.components,
      master: model(r),
      status: "check",
      reason: "ยังไม่มีไฟล์",
      ...entries.get(ref),
      history: history[ref] || [],
    }));
    return {
      source: imp?.source,
      rev: imp?.rev || 0,
      variants: JSON.parse(imp?.variants || "[]"),
      rows,
    };
  }
  function append(rev, ref, e) {
    db.prepare(
      "INSERT INTO alias_log(rev,ref,stamp,entry) VALUES(?,?,?,?)",
    ).run(rev, ref, new Date().toISOString(), JSON.stringify(e));
  }
  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      fn(snapshot());
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function ingest({ source, variants }) {
    variants = z.array(variant).min(1).parse(variants);
    // The export stores Parent SKU on just one row of each product.
    const parents = new Map();
    for (const v of variants) {
      const k = JSON.stringify([v.shop, v.productId]);
      if (v.parent && parents.has(k) && parents.get(k) !== v.parent)
        throw Error("Parent SKU ขัดกันในสินค้าเดียวกัน");
      if (v.parent) parents.set(k, v.parent);
    }
    for (const v of variants)
      v.parent ||= parents.get(JSON.stringify([v.shop, v.productId])) || "";
    if (new Set(variants.map(id)).size !== variants.length)
      throw Error("รหัสสินค้าและตัวเลือกซ้ำในไฟล์");
    transaction((s) => {
      const rev = s.rev + 1;
      db.prepare("INSERT INTO alias_imports VALUES(?,?,?,?)").run(
        rev,
        new Date().toISOString(),
        str.min(1).parse(source),
        JSON.stringify(variants),
      );
      const { approved, drafts } = state(),
        mapped = new Map([...approved, ...drafts].map((r) => [key(r), r]));
      const proposals = s.rows
        .filter((r) => variants.some((v) => v.shop === r.shop))
        .map((r) => [
          r,
          suggest(
            mapped.get(r.ref),
            variants,
            r.status === "confirmed" ? r : null,
          ),
        ]);
      const seen = new Set(),
        duplicates = new Set();
      for (const [, p] of proposals)
        if (p.target) {
          const k = id(p.target);
          if (seen.has(k)) duplicates.add(k);
          seen.add(k);
        }
      for (const [r, p] of proposals) {
        if (p.target && duplicates.has(id(p.target))) {
          p.status = "check";
          p.reason = "หลายรายการเดิมชี้ตัวเลือกเดียวกัน";
        }
        append(rev, r.ref, { ...p, source });
      }
    });
  }
  function edit({ ref, seq, selected }) {
    transaction((s) => {
      const r = s.rows.find((x) => x.ref === ref);
      if (!r || r.seq !== seq) throw Error("กรุณาโหลดข้อมูลล่าสุด");
      const v = s.variants.find((v) => id(v) === selected && v.shop === r.shop);
      if (selected !== null && !v) throw Error("ไม่พบรายการของร้านนี้");
      if (
        v &&
        s.rows.some(
          (x) =>
            x.ref !== ref &&
            x.status === "confirmed" &&
            x.target &&
            (id(x.target) === selected ||
              (v.sku &&
                x.shop === r.shop &&
                norm(x.target.sku) === norm(v.sku))),
        )
      )
        throw Error("รหัสนี้ยืนยันกับรายการอื่นแล้ว");
      append(s.rev, ref, {
        source: s.source,
        candidates: r.candidates || [],
        target: v || null,
        status: v ? "confirmed" : "unlinked",
        reason: v ? "ผู้ใช้ยืนยัน" : "ยกเลิกการเชื่อม",
      });
    });
  }
  return { snapshot, ingest, edit };
}
