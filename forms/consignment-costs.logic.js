const { createHash } = require("node:crypto");
const { getValidAccessToken } = require("./google-drive.logic.js");
const { getValues, updateValues, listSheets } = require("./google-sheets.logic.js");

const reportTab = "'สรุปตาม SKU'";
const reportHeaders = ["ชื่อสินค้า", "Parent SKU", "ตัวเลือก SKU", "ชื่อตัวเลือก", "จำนวนที่นับ (ชิ้น)"];
const costHeader = "ต้นทุนต่อหน่วย (บาท)";
const maxRows = 3000;
const googleTimeout = 30_000;
const reportLeaseDuration = 120_000;

function problem(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function cleanText(value) {
  return String(value ?? "").normalize("NFC").trim().replace(/\s+/gu, " ");
}

function optionalText(value) {
  const text = cleanText(value);
  return text === "ไม่ระบุ" ? "" : text;
}

function variant(input) {
  const productName = cleanText(input?.productName);
  const parentSku = optionalText(input?.parentSku).toUpperCase();
  const sku = optionalText(input?.sku).toUpperCase();
  const optionName = optionalText(input?.optionName);
  if (!productName || [productName, sku, parentSku, optionName].some(text => text.length > 400)) {
    throw problem("กรุณาระบุชื่อสินค้า และใช้ข้อความไม่เกิน 400 ตัวอักษรต่อช่อง");
  }
  const key = JSON.stringify(sku ? [sku] : [productName, parentSku, optionName]);
  return { key, productName, parentSku, sku, optionName };
}

function satang(value) {
  const text = cleanText(value);
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text)) {
    throw problem("กรุณากรอกต้นทุนตั้งแต่ 0 บาท และใช้ทศนิยมไม่เกิน 2 ตำแหน่ง");
  }
  const [baht, fraction = ""] = text.replaceAll(",", "").split(".");
  const amount = Number(baht) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(amount) || amount > 999999999) throw problem("กรุณากรอกต้นทุนไม่เกิน 9,999,999.99 บาท");
  return amount;
}

function costRecord(input) {
  const item = variant(input);
  return {
    variant_key: item.key, product_name: item.productName, parent_sku: item.parentSku, sku: item.sku,
    option_name: item.optionName, unit_cost_satang: satang(input.unitCost), updated_at: new Date().toISOString(),
  };
}

function costView(row) {
  return {
    key: row.variant_key, productName: row.product_name, parentSku: row.parent_sku,
    sku: row.sku, optionName: row.option_name, unitCost: row.unit_cost_satang / 100, updatedAt: row.updated_at,
  };
}

function spreadsheetId(value) {
  const id = cleanText(value);
  if (!/^[\w-]{8,150}$/.test(id)) throw problem("รหัส Google Sheet ไม่ถูกต้อง");
  return id;
}

function importId(value) {
  let url;
  try { url = new URL(cleanText(value)); } catch { throw problem("กรุณาระบุลิงก์ Google Sheet"); }
  const path = url.pathname.match(/^\/spreadsheets\/d\/([\w-]+)(?:\/|$)/);
  if (url.protocol !== "https:" || url.hostname !== "docs.google.com" || !path) throw problem("กรุณาระบุลิงก์ Google Sheet");
  return spreadsheetId(path[1]);
}

function uniqueCosts(inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > maxRows) throw problem("รายการต้นทุนต้องมี 1 ถึง 3,000 รายการ");
  const records = inputs.map(costRecord);
  if (new Set(records.map(row => row.variant_key)).size !== records.length) throw problem("พบ SKU หรือตัวเลือกซ้ำในไฟล์ กรุณาตรวจข้อมูลก่อนบันทึก");
  return records;
}

const acceptedHeaders = [
  ["ชื่อสินค้า", "product name"],
  ["sku", "ตัวเลือก sku", "รหัสตัวเลือก sku", "variation sku"],
  ["ชื่อตัวเลือก", "ชื่อ ตัวเลือก", "option name", "variation"],
  ["ต้นทุนสินค้า", "ต้นทุนต่อหน่วย", costHeader.toLowerCase(), "unit cost"],
];

function importRows(values) {
  for (const [index, row] of values.slice(0, 30).entries()) {
    const columns = row.map(cell => cleanText(cell).toLowerCase());
    const [name, sku, option, cost] = acceptedHeaders.map(aliases => columns.findIndex(cell => aliases.includes(cell)));
    if ([name, sku, option, cost].includes(-1)) continue;
    const parent = columns.indexOf("parent sku");
    const candidates = [];
    for (let i = index + 1; i < values.length; i += 1) {
      const data = values[i];
      if ([name, sku, option, cost, parent].every(col => !cleanText(data[col]))) continue;
      const input = { productName: data[name], sku: data[sku], optionName: data[option], parentSku: data[parent], unitCost: data[cost] };
      try { candidates.push(costView(costRecord(input))); }
      catch (error) { throw problem(`แถว ${i + 1} — ${error.message}`); }
    }
    return uniqueCosts(candidates).map(costView);
  }
  throw problem("ต้องมีหัวคอลัมน์ ชื่อสินค้า, SKU, ชื่อตัวเลือก และต้นทุนสินค้า");
}

function reportRows(values) {
  const header = values[0] || [];
  if (!reportHeaders.every((label, i) => cleanText(header[i]) === label)
    || (header[5] && cleanText(header[5]) !== costHeader)) {
    throw problem("รูปแบบแท็บสรุปตาม SKU ไม่ตรงกับรายงาน Shopee ของ Sweet House");
  }
  const positions = [];
  for (const [index, row] of values.slice(1).entries()) {
    if (!row.some(cell => cleanText(cell))) continue;
    if (!cleanText(row[4]) || !Number.isInteger(Number(cleanText(row[4]).replaceAll(",", "")))) {
      throw problem(`ตรวจจำนวนสินค้าที่แถว ${index + 8} ในแท็บสรุปตาม SKU`);
    }
    positions.push({
      index,
      item: variant({ productName: row[0], parentSku: row[1], sku: row[2], optionName: row[3] }),
      existingCost: row[5],
    });
  }
  if (!positions.length || positions.length > maxRows || values.length > maxRows + 1) {
    throw problem("รายงานต้องมี 1 ถึง 3,000 รายการ");
  }
  const items = positions.map(row => row.item);
  if (new Set(items.map(item => item.key)).size !== items.length) throw problem("พบ SKU หรือตัวเลือกซ้ำในรายงาน");
  const signature = createHash("sha256").update(JSON.stringify(items.map(item => item.key).sort())).digest("hex");
  return { positions, items, signature, rowCount: values.length - 1 };
}

function buildCostLookup(rows) {
  const exact = new Map();
  const byNameAndOption = new Map();
  for (const row of rows) {
    exact.set(row.variant_key, row.unit_cost_satang);
    const key = JSON.stringify([row.product_name, row.option_name]);
    const list = byNameAndOption.get(key) || [];
    list.push(row);
    byNameAndOption.set(key, list);
  }
  return item => {
    const direct = exact.get(item.key);
    if (direct !== undefined || item.sku) return direct;
    const candidates = byNameAndOption.get(JSON.stringify([item.productName, item.optionName])) || [];
    const sameParent = item.parentSku ? candidates.filter(row => row.parent_sku === item.parentSku) : candidates;
    if (sameParent.length === 1) return sameParent[0].unit_cost_satang;
    if (!sameParent.length && candidates.length === 1 && !candidates[0].parent_sku) return candidates[0].unit_cost_satang;
    return undefined;
  };
}

function missingItems(report) {
  return report.items.filter(item => report.costs[item.key] === undefined);
}

function reportView(id, report) {
  return {
    spreadsheetId: id, url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
    registered: Boolean(report), closed: Boolean(report?.closed), synced: Boolean(report?.synced),
    syncing: Number(report?.activeUntil) > Date.now(),
    missing: report ? missingItems(report) : [],
  };
}

function createConsignmentCostsService({ rootDir, repository, fetchImpl = fetch }) {
  const timedFetch = (url, options) => fetchImpl(url, { ...options, signal: AbortSignal.timeout(googleTimeout) });

  async function google(id) {
    try {
      const accessToken = await getValidAccessToken({ rootDir, fetchImpl: timedFetch });
      return { spreadsheetId: id, fetchImpl: timedFetch, accessToken };
    } catch {
      throw problem("กรุณาเชื่อมต่อ Google Drive ของ Sweet House ก่อนใช้งาน", 503);
    }
  }

  async function sync(reportId) {
    const id = spreadsheetId(reportId);
    const initial = await repository.getReport(id);
    if (initial?.payload.closed) return reportView(id, initial.payload);
    const target = await google(id);
    const values = await getValues({ ...target, range: `${reportTab}!A7:F`, valueRenderOption: "UNFORMATTED_VALUE" })
      .catch(() => { throw problem("อ่านแท็บสรุปตาม SKU ไม่ได้ กรุณาตรวจลิงก์และสิทธิ์ของบัญชี Google ที่เชื่อมต่อ", 502); });
    const table = reportRows(values);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const state = await repository.getReport(id);
      const current = state?.payload;
      if (current?.closed) return reportView(id, current);
      if (Number(current?.activeUntil) > Date.now()) throw problem("รายงานกำลังซิงก์ กรุณาลองอีกครั้ง", 409);
      if (current && current.signature !== table.signature) throw problem("รายการ SKU ในรายงานเปลี่ยนหลังเริ่มเติมต้นทุน กรุณาใช้รายงานฉบับใหม่", 409);
      if (!current && table.positions.some(row => cleanText(row.existingCost))) {
        throw problem("คอลัมน์ต้นทุนมีข้อมูลอยู่แล้ว กรุณาตรวจว่าเป็นรายงานฉบับใหม่ก่อนเชื่อมต่อ", 409);
      }
      const costs = {};
      const lookup = buildCostLookup(await repository.listCosts());
      let changed = false;
      for (const item of table.items) {
        const amount = lookup(item);
        if (amount !== undefined) costs[item.key] = amount;
        if (amount !== current?.costs[item.key]) changed = true;
      }
      if (current?.synced && !changed) return reportView(id, current);
      // Claim the report before writing to Sheets. The lease outlasts the Google request timeout.
      const next = { signature: table.signature, items: table.items, costs, synced: false, closed: false, activeUntil: Date.now() + reportLeaseDuration };
      if (!await repository.compareAndSetReport(id, state?.revision ?? null, next)) continue;
      const revision = (state?.revision ?? -1) + 1;
      const costRows = Array.from({ length: table.rowCount }, () => [null]);
      for (const { index, item } of table.positions) {
        costRows[index] = [costs[item.key] === undefined ? "" : costs[item.key] / 100];
      }
      let written = false;
      try {
        await updateValues({ ...target, range: `${reportTab}!F7:F${table.rowCount + 7}`, values: [[costHeader], ...costRows], valueInputOption: "RAW" });
        written = true;
      } catch {
        // Keep the catalog and snapshot so a retry never requires entering costs again.
      }
      const synced = { ...next, synced: written, activeUntil: null };
      if (await repository.compareAndSetReport(id, revision, synced)) return { ...reportView(id, synced), syncFailed: !written };
    }
    throw problem("รายงานกำลังถูกอัปเดต กรุณาลองอีกครั้ง", 409);
  }

  return {
    async list() { return (await repository.listCosts()).map(costView); },
    async save(inputs) {
      const records = uniqueCosts(inputs);
      await repository.saveCosts(records, true);
      return records.map(costView);
    },
    async preview({ url, tab } = {}) {
      const target = await google(importId(url));
      let selectedTab = cleanText(tab);
      try {
        if (!selectedTab) selectedTab = (await listSheets(target)).find(sheet => !sheet.hidden && sheet.sheetType === "GRID")?.title;
        if (!selectedTab) throw Error("Missing tab");
        const values = await getValues({
          ...target, range: `'${selectedTab.replaceAll("'", "''")}'!A:Z`, valueRenderOption: "UNFORMATTED_VALUE",
        });
        return { tab: selectedTab, items: importRows(values) };
      } catch (error) {
        if (error.statusCode) throw error;
        throw problem("อ่าน Google Sheet ไม่ได้ กรุณาตรวจชื่อแท็บและสิทธิ์ของบัญชี Google ที่เชื่อมต่อ", 502);
      }
    },
    async report(id) {
      id = spreadsheetId(id);
      return reportView(id, (await repository.getReport(id))?.payload);
    },
    sync,
    async fill(id, submitted) {
      id = spreadsheetId(id);
      const current = (await repository.getReport(id))?.payload;
      if (!current || current.closed) throw problem("รายงานนี้ไม่เปิดรับต้นทุน", 409);
      const missing = new Map(missingItems(current).map(item => [item.key, item]));
      if (!Array.isArray(submitted) || !submitted.length || submitted.length > maxRows) throw problem("กรุณากรอกต้นทุนอย่างน้อยหนึ่งรายการ");
      const records = uniqueCosts(submitted.map(input => {
        const item = missing.get(input?.key);
        if (!item) throw problem("รายการต้นทุนเปลี่ยนแล้ว กรุณาโหลดหน้าใหม่", 409);
        return { ...item, unitCost: input.unitCost };
      }));
      await repository.saveCosts(records, false);
      try { return await sync(id); }
      catch {
        const latest = (await repository.getReport(id)).payload;
        return { ...reportView(id, latest), syncFailed: true };
      }
    },
    async close(id) {
      id = spreadsheetId(id);
      const state = await repository.getReport(id);
      if (state?.payload.closed) return reportView(id, state.payload);
      if (!state?.payload.synced || missingItems(state.payload).length) throw problem("กรุณาเติมต้นทุนและซิงก์ Google Sheet ให้ครบก่อนปิดรายงาน", 409);
      const closed = { ...state.payload, closed: true };
      if (!await repository.compareAndSetReport(id, state.revision, closed)) throw problem("รายงานเพิ่งถูกอัปเดต กรุณาลองอีกครั้ง", 409);
      return reportView(id, closed);
    },
  };
}

module.exports = { createConsignmentCostsService };
