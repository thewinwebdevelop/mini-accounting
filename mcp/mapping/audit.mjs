import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const normalize = (s) => s.normalize("NFC").replace(/\s/g, "");
function group(rows, key) {
  const map = new Map();
  for (const row of rows) {
    const k = key(row);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(row);
  }
  return map;
}
export function compare(lnw, { variants, rows, source }, date) {
  const byId = group(variants, (v) => v.productId);
  const option = (x) => (x.name.startsWith("\ue930") ? x.name.slice(1) : "");
  const key = (x) => JSON.stringify([x.id, normalize(option(x))]);
  const groups = group(lnw, key);
  const used = new Set();
  const history = group(
    rows.filter((r) => r.target),
    (r) => r.target.productId + "/" + r.target.variationId,
  );
  function line(x, v, result) {
    const past = v ? history.get(v.productId + "/" + v.variationId) : null;
    return {
      result,
      id: x?.id ?? v.productId,
      variation: v?.variationId,
      option: option(x ?? { name: "" }) || v?.option || v?.title || x?.name,
      lnw: x?.sku,
      shopee: v?.sku,
      parent: x?.parent,
      shopParent: v?.parent,
      status: x?.status,
      date: x?.date,
      err: x?.err,
      history: past
        ?.map((r) => [r.master, r.status, r.saleSku].join(" "))
        .join(" / "),
    };
  }
  const report = lnw.map((x) => {
    const list = byId.get(x.id) ?? [];
    const matches = list.filter(
      (v) => normalize(v.option) === normalize(option(x)),
    );
    if (matches.length !== 1 || groups.get(key(x)).length !== 1)
      return line(
        x,
        null,
        !list.length ? "ไม่พบ ID ในไฟล์ Shopee" : "ตรวจชื่อตัวเลือก",
      );
    const v = matches[0];
    used.add(v);
    return line(
      x,
      v,
      !x.sku || !v.sku
        ? "รหัสว่าง"
        : x.sku !== v.sku
          ? "รหัสต่าง"
          : x.parent && x.parent !== v.parent
            ? "รหัสหลักต่างหรือว่าง"
            : "รหัสตรง",
    );
  });
  for (const v of variants)
    if (!used.has(v)) report.push(line(null, v, "Shopee ยังไม่จับคู่"));
  return { source, date, report };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [a, b, date, out] = process.argv.slice(2);
  const read = (p) => JSON.parse(readFileSync(p, "utf8"));
  writeFileSync(out, JSON.stringify(compare(read(a), read(b), date)), {
    mode: 0o600,
  });
}
