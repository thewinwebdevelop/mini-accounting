const {
  driveFetchJson,
  ensureDrivePath,
  getGoogleDriveConfig,
  getValidAccessToken,
  expenseRoot,
} = require("./google-drive.logic.js");
const path = require("node:path");

const spreadsheetMimeType = "application/vnd.google-apps.spreadsheet";

const expenseHeaders = [
  "Source Key",
  "วันที่อนุมัติ",
  "เดือนบัญชี",
  "ประเภทเอกสาร",
  "เลขเอกสาร",
  "ผู้รับเงิน/ผู้ขอ",
  "รายการ",
  "หมวด",
  "ยอดก่อน VAT",
  "VAT",
  "ยอดรวม",
  "หัก ณ ที่จ่าย",
  "ยอดจ่ายสุทธิ",
  "ลิงก์เอกสาร",
];
// One bill per row, in its own tab of the month. From this accounting month on, every entry
// has bill rows and what the month cost is counted there only. Before it, the month is counted
// from the summary rows only, and a monthly set adds its bills as detail.
const BILL_ROWS_FROM = "2027-01";
const billHeaders = [
  "Source Key", "รหัสบิล", "เดือนบัญชี", "Ref ID", "Transaction ID", "เลขเอกสาร", "วันที่บิล", "หมวด", "รายการ", "จุดประสงค์", "ผู้ขาย/ผู้รับเงิน", "เลขบิล",
  "ยอดก่อน VAT", "VAT", "หัก ณ ที่จ่าย", "ยอดจ่าย", "เลขไฟล์แนบ", "หมายเหตุ",
];
const countsFromBills = (accountingMonth) => String(accountingMonth) >= BILL_ROWS_FROM;
const billSheetName = (accountingMonth) => `${accountingMonth} รายบิล`;
const toCents = (value) => Math.round(Number(value || 0) * 100);
function googleApiBaseUrl() { return String(process.env.GOOGLE_API_BASE_URL || "https://www.googleapis.com").replace(/\/$/, ""); }
function googleSheetsBaseUrl() { return String(process.env.GOOGLE_SHEETS_API_BASE_URL || "https://sheets.googleapis.com").replace(/\/$/, ""); }

function escapeSheetName(sheetName) {
  return `'${String(sheetName).replace(/'/g, "''")}'`;
}

function escapeDriveQueryValue(value = "") {
  return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function getAccountingYear(accountingMonth = "") {
  const year = String(accountingMonth).split("-")[0];
  if (!/^\d{4}$/.test(year)) throw new Error("Invalid accounting month");
  return year;
}

function buildSpreadsheetTitle(accountingMonth) {
  return `รายจ่าย-${getAccountingYear(accountingMonth)}`;
}

async function findExpenseSpreadsheet({ accessToken, fetchImpl, title, parentId }) {
  const query = [
    `'${escapeDriveQueryValue(parentId)}' in parents`,
    `name = '${escapeDriveQueryValue(title)}'`,
    `mimeType = '${spreadsheetMimeType}'`,
    "trashed = false",
  ].join(" and ");
  const url = new URL(`${googleApiBaseUrl()}/drive/v3/files`);
  url.searchParams.set("q", query);
  url.searchParams.set("fields", "files(id,name,webViewLink)");
  url.searchParams.set("pageSize", "1");
  const data = await driveFetchJson({ accessToken, fetchImpl, url: url.toString() });
  return data.files?.[0] || null;
}

async function findDriveFolderReadOnly({ accessToken, fetchImpl, name, parentId }) {
  const query = [
    `'${escapeDriveQueryValue(parentId)}' in parents`,
    `name = '${escapeDriveQueryValue(name)}'`,
    "mimeType = 'application/vnd.google-apps.folder'",
    "trashed = false",
  ].join(" and ");
  const url = new URL(`${googleApiBaseUrl()}/drive/v3/files`);
  url.searchParams.set("q", query);
  url.searchParams.set("fields", "files(id,name,webViewLink)");
  url.searchParams.set("pageSize", "1");
  const data = await driveFetchJson({ accessToken, fetchImpl, url: url.toString() });
  return data.files?.[0] || null;
}

async function findExpenseSpreadsheetReadOnly({ rootDir, accessToken, fetchImpl, accountingMonth }) {
  const config = await getGoogleDriveConfig(rootDir);
  const root = await expenseRoot({ config, year: getAccountingYear(accountingMonth), accessToken, fetchImpl });
  let parentId = root.startParentId;
  for (const name of root.pathParts) {
    const folder = await findDriveFolderReadOnly({ accessToken, fetchImpl, name, parentId });
    if (!folder) return null;
    parentId = folder.id;
  }
  return findExpenseSpreadsheet({
    accessToken,
    fetchImpl,
    title: buildSpreadsheetTitle(accountingMonth),
    parentId,
  });
}

async function createExpenseSpreadsheet({ accessToken, fetchImpl, title, parentId }) {
  return driveFetchJson({
    accessToken,
    fetchImpl,
    url: `${googleApiBaseUrl()}/drive/v3/files?fields=id,name,webViewLink`,
    options: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: title,
        mimeType: spreadsheetMimeType,
        parents: [parentId],
      }),
    },
  });
}

async function ensureExpenseSpreadsheet({ rootDir, accessToken, fetchImpl, accountingMonth }) {
  const config = await getGoogleDriveConfig(rootDir);
  const root = await expenseRoot({ config, year: getAccountingYear(accountingMonth), accessToken, fetchImpl });
  const folder = await ensureDrivePath({
    accessToken, fetchImpl, pathParts: root.pathParts, startParentId: root.startParentId,
  });
  const title = buildSpreadsheetTitle(accountingMonth);
  const spreadsheet = await findExpenseSpreadsheet({
    accessToken,
    fetchImpl,
    title,
    parentId: folder.id,
  }) || await createExpenseSpreadsheet({
    accessToken,
    fetchImpl,
    title,
    parentId: folder.id,
  });

  return {
    spreadsheetId: spreadsheet.id,
    spreadsheetUrl: spreadsheet.webViewLink || `https://docs.google.com/spreadsheets/d/${spreadsheet.id}`,
  };
}

async function sheetsFetchJson({ accessToken, fetchImpl, url, options = {} }) {
  const headers = {
    authorization: `Bearer ${accessToken}`,
    ...(options.headers || {}),
  };
  const response = await fetchImpl(url, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error?.message || data.error || `Google Sheets API request failed: ${response.status}`);
  }
  return data;
}

async function ensureMonthlySheet({ accessToken, fetchImpl, spreadsheetId, sheetName }) {
  const metadata = await sheetsFetchJson({
    accessToken,
    fetchImpl,
    url: `${googleSheetsBaseUrl()}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties`,
  });
  const exists = (metadata.sheets || []).some((sheet) => sheet.properties?.title === sheetName);
  if (!exists) {
    await sheetsFetchJson({
      accessToken,
      fetchImpl,
      url: `${googleSheetsBaseUrl()}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      options: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requests: [{ addSheet: { properties: { title: sheetName } } }] }),
      },
    });
  }
  await updateValues({
    accessToken,
    fetchImpl,
    spreadsheetId,
    range: `${escapeSheetName(sheetName)}!A1:N1`,
    values: [expenseHeaders],
  });
}

async function getValues({ accessToken, fetchImpl, spreadsheetId, range, valueRenderOption }) {
  const url = new URL(`${googleSheetsBaseUrl()}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`);
  if (valueRenderOption) url.searchParams.set("valueRenderOption", valueRenderOption);
  const data = await sheetsFetchJson({ accessToken, fetchImpl, url: url.toString() });
  return data.values || [];
}

async function listSheets({ accessToken, fetchImpl, spreadsheetId }) {
  const data = await sheetsFetchJson({
    accessToken, fetchImpl,
    url: `${googleSheetsBaseUrl()}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties`,
  });
  return (data.sheets || []).map(sheet => sheet.properties).filter(Boolean);
}

function normalizeSourceKeys(sourceKeys) {
  const keys = [...new Set((sourceKeys || []).map((key) => String(key || "").trim()).filter(Boolean))];
  if (!keys.length) throw new Error("Missing monthly expense source keys");
  return keys;
}

function normalizeKnownLocations(knownLocations = []) {
  const locations = [];
  const seen = new Set();
  for (const reference of knownLocations) {
    const spreadsheetId = String(reference?.spreadsheetId || "").trim();
    const sheetName = String(reference?.sheetName || "").trim();
    if (!spreadsheetId && !sheetName) continue;
    if (!spreadsheetId || !sheetName) throw new Error("Invalid known monthly expense location");
    const key = `${spreadsheetId}\u0000${sheetName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push({ spreadsheetId, sheetName });
  }
  return locations;
}

async function findMonthlyExpenseSourceKeyConflicts({
  rootDir,
  accountingMonth,
  sourceKeys,
  knownLocations = [],
  fetchImpl = fetch,
}) {
  const keys = normalizeSourceKeys(sourceKeys);
  const keySet = new Set(keys);
  const accessToken = await getValidAccessToken({ rootDir, fetchImpl });
  const locations = normalizeKnownLocations(knownLocations);
  const checkedLocations = [];
  const conflicts = [];
  const inspected = new Set();

  async function inspectLocation(location) {
    const locationKey = `${location.spreadsheetId}\u0000${location.sheetName}`;
    if (inspected.has(locationKey)) return;
    const values = await getValues({
      accessToken,
      fetchImpl,
      spreadsheetId: location.spreadsheetId,
      range: `${escapeSheetName(location.sheetName)}!A:A`,
    });
    inspected.add(locationKey);
    checkedLocations.push(location);
    values.forEach((row, index) => {
      const sourceKey = String(row?.[0] || "");
      if (keySet.has(sourceKey)) {
        conflicts.push({ ...location, sourceKey, rowNumber: index + 1 });
      }
    });
  }

  for (const location of locations) await inspectLocation(location);

  const destination = await findExpenseSpreadsheetReadOnly({
    rootDir,
    accessToken,
    fetchImpl,
    accountingMonth,
  });
  if (destination) {
    const sheetName = String(accountingMonth);
    const metadata = await sheetsFetchJson({
      accessToken,
      fetchImpl,
      url: `${googleSheetsBaseUrl()}/v4/spreadsheets/${encodeURIComponent(destination.id)}?fields=sheets.properties`,
    });
    if ((metadata.sheets || []).some((sheet) => sheet.properties?.title === sheetName)) {
      await inspectLocation({ spreadsheetId: destination.id, sheetName });
    }
  }

  return { conflicts, checkedLocations };
}

async function updateValues({ accessToken, fetchImpl, spreadsheetId, range, values, valueInputOption = "USER_ENTERED" }) {
  const url = new URL(`${googleSheetsBaseUrl()}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`);
  url.searchParams.set("valueInputOption", valueInputOption);
  return sheetsFetchJson({
    accessToken,
    fetchImpl,
    url: url.toString(),
    options: {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values }),
    },
  });
}

async function appendValues({ accessToken, fetchImpl, spreadsheetId, range, values, valueInputOption = "USER_ENTERED" }) {
  const url = new URL(`${googleSheetsBaseUrl()}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append`);
  url.searchParams.set("valueInputOption", valueInputOption);
  url.searchParams.set("insertDataOption", "INSERT_ROWS");
  return sheetsFetchJson({
    accessToken,
    fetchImpl,
    url: url.toString(),
    options: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values }),
    },
  });
}

function buildExpenseRow(entry = {}) {
  return [
    entry.sourceKey || "",
    entry.approvedAt || "",
    entry.accountingMonth || "",
    entry.documentType || "",
    entry.documentNo || "",
    entry.payeeName || "",
    entry.title || "",
    entry.category || "",
    entry.amountBeforeVat || "0.00",
    entry.vatAmount || "0.00",
    entry.grossAmount || "0.00",
    entry.withholdingTax || "0.00",
    entry.netPayment || "0.00",
    entry.documentUrl || "",
  ];
}

function billRowsError(message) {
  return Object.assign(new Error(message), { code: "BILL_ROWS_MISMATCH" });
}

// The rows of one document: its bills, or one row for a document without them.
function buildBillRows(entry) {
  const bills = entry.bills?.length ? entry.bills : [{
    billKey: "1", date: entry.documentDate, category: entry.category, title: entry.title, payeeName: entry.payeeName,
    amountBeforeVat: entry.amountBeforeVat, vatAmount: entry.vatAmount, withholdingTax: entry.withholdingTax, netPayment: entry.netPayment,
  }];
  const total = bills.reduce((sum, bill) => sum + toCents(bill.netPayment), 0);
  if (total !== toCents(entry.netPayment)) {
    throw billRowsError(`ยอดรวมรายบิล ${(total / 100).toFixed(2)} บาท ไม่ตรงกับเอกสาร ${(toCents(entry.netPayment) / 100).toFixed(2)} บาท จึงยังไม่ลง Google Sheet`);
  }
  if (new Set(bills.map((bill) => bill.billKey)).size !== bills.length) throw billRowsError("รหัสบิลซ้ำกันในเอกสาร จึงยังไม่ลง Google Sheet");
  const amount = (value) => toCents(value) / 100;
  return bills.map((bill) => [
    entry.sourceKey, String(bill.billKey), entry.accountingMonth, entry.refId || "", entry.transactionNo || "", entry.sourceDocumentNo || entry.documentNo || "",
    bill.date || "", bill.category || "", bill.title || "", bill.purpose || "", bill.payeeName || "", bill.billNo || "",
    amount(bill.amountBeforeVat), amount(bill.vatAmount), amount(bill.withholdingTax), amount(bill.netPayment), bill.attachmentNos || "", bill.note || "",
  ]);
}

// Writes the rows of one document, found again by source key and bill key, so a retry after
// any failure corrects what is there instead of adding to it. Then reads them back: the
// document counts as recorded only when its rows add up to its total.
async function recordBillRows({ accessToken, fetchImpl, spreadsheetId, entry, rows }) {
  const sheetName = billSheetName(entry.accountingMonth);
  const tab = escapeSheetName(sheetName);
  const call = { accessToken, fetchImpl, spreadsheetId };
  const batchUpdate = (requests) => sheetsFetchJson({
    accessToken, fetchImpl,
    url: `${googleSheetsBaseUrl()}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
    options: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requests }) },
  });
  const findSheet = async () => (await listSheets(call)).find((sheet) => sheet.title === sheetName);
  let sheet = await findSheet();
  if (!sheet) {
    // Two sets may reach a new month together; the tab of the other one will do.
    await batchUpdate([{ addSheet: { properties: { title: sheetName } } }]).catch(async (error) => {
      if (!await findSheet()) throw error;
    });
    sheet = await findSheet();
  }
  // Text stays exactly as written: no formulas, no bill number losing its zeros.
  await updateValues({ ...call, range: `${tab}!A1:R1`, values: [billHeaders], valueInputOption: "RAW" });
  await updateValues({ ...call, range: `${tab}!T1:U1`, values: [countsFromBills(entry.accountingMonth)
    ? ["ยอดค่าใช้จ่ายของเดือน (นับจากแท็บนี้เท่านั้น)", "=SUM(P2:P)"]
    : [`ยอดค่าใช้จ่ายของเดือน (นับจากแท็บ ${entry.accountingMonth} เท่านั้น)`, `=SUM(${escapeSheetName(entry.accountingMonth)}!M2:M)`]] });

  const read = () => getValues({ ...call, range: `${tab}!A:P`, valueRenderOption: "UNFORMATTED_VALUE" });
  const wanted = new Map(rows.map((row) => [row[1], row]));
  const surplus = [];
  for (const [index, row] of (await read()).entries()) {
    if (index === 0 || row[0] !== entry.sourceKey) continue;
    const next = wanted.get(String(row[1]));
    if (!next) surplus.push(index);
    else {
      await updateValues({ ...call, range: `${tab}!A${index + 1}:R${index + 1}`, values: [next], valueInputOption: "RAW" });
      wanted.delete(String(row[1]));
    }
  }
  if (surplus.length) {
    await batchUpdate(surplus.reverse().map((index) => ({
      deleteDimension: { range: { sheetId: sheet.sheetId, dimension: "ROWS", startIndex: index, endIndex: index + 1 } },
    })));
  }
  if (wanted.size) await appendValues({ ...call, range: `${tab}!A:R`, values: [...wanted.values()], valueInputOption: "RAW" });

  const stored = (await read()).slice(1).filter((row) => row[0] === entry.sourceKey);
  const total = stored.reduce((sum, row) => sum + toCents(row[15]), 0);
  if (stored.length !== rows.length || total !== toCents(entry.netPayment)) {
    throw billRowsError(`แท็บรายบิลมี ${stored.length} แถว รวม ${(total / 100).toFixed(2)} บาท ไม่ตรงกับเอกสาร ${rows.length} แถว รวม ${(toCents(entry.netPayment) / 100).toFixed(2)} บาท`);
  }
  return { billSheetName: sheetName, billRowCount: rows.length };
}

function getRowNumberFromUpdatedRange(updatedRange = "") {
  const match = String(updatedRange).match(/![A-Z]+(\d+):/);
  return match ? Number(match[1]) : 0;
}

// Rows are found by their position, so recording and deleting never run side by side.
async function recordMonthlyExpense(options) {
  const queueKey = path.resolve(String(options?.rootDir || "."));
  const previous = monthlyExpenseDeletionQueues.get(queueKey) || Promise.resolve();
  const operation = previous.catch(() => {}).then(() => writeMonthlyExpense(options));
  monthlyExpenseDeletionQueues.set(queueKey, operation);
  try {
    return await operation;
  } finally {
    if (monthlyExpenseDeletionQueues.get(queueKey) === operation) monthlyExpenseDeletionQueues.delete(queueKey);
  }
}

async function writeMonthlyExpense({
  rootDir,
  entry,
  fetchImpl = fetch,
  now = () => new Date().toISOString(),
}) {
  if (!entry?.sourceKey) throw new Error("Missing monthly expense source key");
  if (!entry?.accountingMonth) throw new Error("Missing accounting month");
  // Bills that do not add up stop here, before anything is written.
  // Only a monthly set has a Ref ID.
  const billRows = countsFromBills(entry.accountingMonth) || entry.refId ? buildBillRows(entry) : null;

  const accessToken = await getValidAccessToken({ rootDir, fetchImpl });
  const { spreadsheetId, spreadsheetUrl } = await ensureExpenseSpreadsheet({
    rootDir,
    accessToken,
    fetchImpl,
    accountingMonth: entry.accountingMonth,
  });
  const sheetName = entry.accountingMonth;
  await ensureMonthlySheet({ accessToken, fetchImpl, spreadsheetId, sheetName });

  const rows = await getValues({
    accessToken,
    fetchImpl,
    spreadsheetId,
    range: `${escapeSheetName(sheetName)}!A:N`,
  });
  const row = buildExpenseRow(entry);
  const existingIndex = rows.findIndex((existingRow, index) => index > 0 && existingRow[0] === entry.sourceKey);
  let rowNumber = existingIndex >= 0 ? existingIndex + 1 : rows.length + 1;

  if (existingIndex >= 0) {
    await updateValues({
      accessToken,
      fetchImpl,
      spreadsheetId,
      range: `${escapeSheetName(sheetName)}!A${rowNumber}:N${rowNumber}`,
      values: [row],
    });
  } else {
    const appendResult = await appendValues({
      accessToken,
      fetchImpl,
      spreadsheetId,
      range: `${escapeSheetName(sheetName)}!A:N`,
      values: [row],
    });
    rowNumber = getRowNumberFromUpdatedRange(appendResult.updates?.updatedRange) || rowNumber;
  }

  const billResult = billRows ? await recordBillRows({ accessToken, fetchImpl, spreadsheetId, entry, rows: billRows }) : {};

  const syncedAt = now();
  return {
    syncStatus: "synced",
    spreadsheetId,
    spreadsheetUrl,
    sheetName,
    rowNumber,
    ...billResult,
    syncedAt,
    updatedAt: syncedAt,
  };
}

const monthlyExpenseDeletionQueues = new Map();
const monthlyExpenseSourceKeyPattern = /^(expense_request:REQ|substitute_receipt:SR|workflow_transaction:TXN)-(\d{4}-\d{2})-(\d{4,})$/;

function isCanonicalMonthlyExpenseSequence(sequence) {
  if (!/^\d{4,}$/.test(sequence)) return false;
  try {
    const numericSequence = BigInt(sequence);
    return numericSequence > 0n && numericSequence.toString().padStart(4, "0") === sequence;
  } catch {
    return false;
  }
}

function monthlyExpenseDeletionError(code, message, partialResult) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  error.stack = `${error.name}: ${error.message}`;
  if (partialResult) error.partialResult = partialResult;
  return error;
}

function normalizeDeletionInput({ rootDir, accountingMonth, sourceKey, knownLocations = [] }) {
  if (typeof rootDir !== "string" || !rootDir.trim()) {
    throw monthlyExpenseDeletionError("INVALID_MONTHLY_EXPENSE_DELETE_INPUT", "Invalid root directory");
  }
  if (typeof accountingMonth !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(accountingMonth)) {
    throw monthlyExpenseDeletionError("INVALID_MONTHLY_EXPENSE_MONTH", "Invalid accounting month");
  }
  if (typeof sourceKey !== "string" || sourceKey.trim() !== sourceKey || sourceKey.includes(",") || !sourceKey) {
    throw monthlyExpenseDeletionError("INVALID_MONTHLY_EXPENSE_SOURCE_KEY", "Invalid source key");
  }
  const sourceKeyMatch = sourceKey.match(monthlyExpenseSourceKeyPattern);
  if (!sourceKeyMatch || sourceKeyMatch[2] !== accountingMonth || !isCanonicalMonthlyExpenseSequence(sourceKeyMatch[3])) {
    throw monthlyExpenseDeletionError("INVALID_MONTHLY_EXPENSE_SOURCE_KEY", "Invalid source key or month mismatch");
  }
  if (!Array.isArray(knownLocations)) {
    throw monthlyExpenseDeletionError("INVALID_MONTHLY_EXPENSE_LOCATION", "Invalid known monthly expense locations");
  }

  const locations = [];
  const seen = new Set();
  for (const reference of knownLocations) {
    if (reference == null || typeof reference !== "object") {
      if (reference == null) continue;
      throw monthlyExpenseDeletionError("INVALID_MONTHLY_EXPENSE_LOCATION", "Invalid known monthly expense location");
    }
    const rawSpreadsheetId = reference.spreadsheetId;
    const rawSheetName = reference.sheetName;
    if ((rawSpreadsheetId == null || rawSpreadsheetId === "") && (rawSheetName == null || rawSheetName === "")) continue;
    if (typeof rawSpreadsheetId !== "string" || typeof rawSheetName !== "string") {
      throw monthlyExpenseDeletionError("INVALID_MONTHLY_EXPENSE_LOCATION", "Invalid known monthly expense location");
    }
    const spreadsheetId = rawSpreadsheetId.trim();
    const sheetName = rawSheetName.trim();
    if (!spreadsheetId || !sheetName) {
      throw monthlyExpenseDeletionError("INVALID_MONTHLY_EXPENSE_LOCATION", "Invalid known monthly expense location");
    }
    const locationKey = `${spreadsheetId}\u0000${sheetName}`;
    if (seen.has(locationKey)) continue;
    seen.add(locationKey);
    locations.push({ spreadsheetId, sheetName, kind: "known" });
  }

  return { rootDir, accountingMonth, sourceKey, locations };
}

async function readMonthlyExpenseSheetMetadata({ accessToken, fetchImpl, spreadsheetId }) {
  return sheetsFetchJson({
    accessToken,
    fetchImpl,
      url: `${googleSheetsBaseUrl()}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties`,
  });
}

function resolveMonthlyExpenseSheetId(metadata, sheetName) {
  const sheet = (metadata?.sheets || []).find((candidate) => candidate?.properties?.title === sheetName);
  const sheetId = sheet?.properties?.sheetId;
  if (!sheet || !Number.isSafeInteger(sheetId)) {
    throw monthlyExpenseDeletionError("MONTHLY_EXPENSE_SHEET_METADATA_INVALID", "Monthly expense sheet could not be resolved");
  }
  return sheetId;
}

async function discoverMonthlyExpenseDeletionLocations({ rootDir, accountingMonth, accessToken, fetchImpl, locations }) {
  const discovered = [...locations];
  const seen = new Set(locations.map((location) => `${location.spreadsheetId}\u0000${location.sheetName}`));
  // The bills of a document go together with its summary row.
  const addBillSheet = (spreadsheetId, metadata) => {
    const sheetName = billSheetName(accountingMonth);
    const locationKey = `${spreadsheetId}\u0000${sheetName}`;
    if (seen.has(locationKey) || !(metadata.sheets || []).some((sheet) => sheet?.properties?.title === sheetName)) return;
    seen.add(locationKey);
    discovered.push({ spreadsheetId, sheetName, kind: "bills" });
  };
  for (const spreadsheetId of new Set(locations.map((location) => location.spreadsheetId))) {
    try {
      addBillSheet(spreadsheetId, await readMonthlyExpenseSheetMetadata({ accessToken, fetchImpl, spreadsheetId }));
    } catch {
      throw monthlyExpenseDeletionError("MONTHLY_EXPENSE_KNOWN_LOCATION_UNREADABLE", "Monthly expense sheet metadata could not be read");
    }
  }
  let destination;
  try {
    destination = await findExpenseSpreadsheetReadOnly({
      rootDir,
      accessToken,
      fetchImpl,
      accountingMonth,
    });
  } catch {
    throw monthlyExpenseDeletionError("MONTHLY_EXPENSE_DESTINATION_DISCOVERY_FAILED", "Expense destination discovery failed");
  }

  if (!destination) return discovered;
  if (typeof destination.id !== "string" || !destination.id) {
    throw monthlyExpenseDeletionError("MONTHLY_EXPENSE_DESTINATION_DISCOVERY_FAILED", "Expense destination discovery failed");
  }

  let metadata;
  try {
    metadata = await readMonthlyExpenseSheetMetadata({ accessToken, fetchImpl, spreadsheetId: destination.id });
    addBillSheet(destination.id, metadata);
    resolveMonthlyExpenseSheetId(metadata, accountingMonth);
  } catch (error) {
    if (error?.code === "MONTHLY_EXPENSE_SHEET_METADATA_INVALID") return discovered;
    throw monthlyExpenseDeletionError("MONTHLY_EXPENSE_DESTINATION_DISCOVERY_FAILED", "Expense destination discovery failed");
  }

  const locationKey = `${destination.id}\u0000${accountingMonth}`;
  if (!seen.has(locationKey)) {
    discovered.push({ spreadsheetId: destination.id, sheetName: accountingMonth, kind: "destination" });
  }
  return discovered;
}

function buildMonthlyExpenseDeletionResult({ sourceKey, deletedRows, checkedLocations }) {
  return {
    sourceKey,
    status: deletedRows.length > 0 ? "deleted" : "not_found",
    deletedCount: deletedRows.length,
    deletedRows: deletedRows.map((row) => ({ ...row })),
    checkedLocations: checkedLocations.map(({ spreadsheetId, sheetName }) => ({ spreadsheetId, sheetName })),
  };
}

async function deleteMonthlyExpenseRowsBySourceKey({
  rootDir,
  accountingMonth,
  sourceKey,
  knownLocations = [],
  fetchImpl = fetch,
}) {
  const normalized = normalizeDeletionInput({ rootDir, accountingMonth, sourceKey, knownLocations });
  const queueKey = path.resolve(normalized.rootDir);
  const previous = monthlyExpenseDeletionQueues.get(queueKey) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    let accessToken;
    try {
      accessToken = await getValidAccessToken({ rootDir: normalized.rootDir, fetchImpl });
    } catch {
      throw monthlyExpenseDeletionError("MONTHLY_EXPENSE_AUTH_FAILED", "Google Sheets authentication failed");
    }

    const locations = await discoverMonthlyExpenseDeletionLocations({
      rootDir: normalized.rootDir,
      accountingMonth: normalized.accountingMonth,
      accessToken,
      fetchImpl,
      locations: normalized.locations,
    });

    // All locations are fully read and schema-checked before the first mutation.
    for (const location of locations) {
      let metadata;
      try {
        metadata = await readMonthlyExpenseSheetMetadata({ accessToken, fetchImpl, spreadsheetId: location.spreadsheetId });
        resolveMonthlyExpenseSheetId(metadata, location.sheetName);
      } catch (error) {
        if (location.kind === "known" || error?.code === "MONTHLY_EXPENSE_SHEET_METADATA_INVALID") {
          throw monthlyExpenseDeletionError(
            location.kind === "known" ? "MONTHLY_EXPENSE_KNOWN_LOCATION_UNREADABLE" : "MONTHLY_EXPENSE_SHEET_METADATA_INVALID",
            "Monthly expense sheet metadata could not be read",
          );
        }
        throw monthlyExpenseDeletionError("MONTHLY_EXPENSE_SHEET_METADATA_INVALID", "Monthly expense sheet metadata could not be read");
      }
      let values;
      try {
        values = await getValues({
          accessToken,
          fetchImpl,
          spreadsheetId: location.spreadsheetId,
          range: `${escapeSheetName(location.sheetName)}!A:A`,
        });
      } catch {
        throw monthlyExpenseDeletionError(
          location.kind === "known" ? "MONTHLY_EXPENSE_KNOWN_LOCATION_UNREADABLE" : "MONTHLY_EXPENSE_VALUES_READ_FAILED",
          "Monthly expense values could not be read",
        );
      }
      if (values.length > 0 && values[0]?.[0] !== "Source Key") {
        throw monthlyExpenseDeletionError("MONTHLY_EXPENSE_SCHEMA_INVALID", "Monthly expense sheet header is invalid");
      }
    }

    const deletedRows = [];
    const checkedLocations = [];
    for (const location of locations) {
      let metadata;
      let sheetId;
      try {
        metadata = await readMonthlyExpenseSheetMetadata({ accessToken, fetchImpl, spreadsheetId: location.spreadsheetId });
        sheetId = resolveMonthlyExpenseSheetId(metadata, location.sheetName);
      } catch {
        throw monthlyExpenseDeletionError(
          "MONTHLY_EXPENSE_FINAL_METADATA_READ_FAILED",
          "Monthly expense sheet metadata could not be re-read",
          buildMonthlyExpenseDeletionResult({ sourceKey: normalized.sourceKey, deletedRows, checkedLocations }),
        );
      }

      let values;
      try {
        values = await getValues({
          accessToken,
          fetchImpl,
          spreadsheetId: location.spreadsheetId,
          range: `${escapeSheetName(location.sheetName)}!A:A`,
        });
      } catch {
        throw monthlyExpenseDeletionError(
          "MONTHLY_EXPENSE_FINAL_VALUES_READ_FAILED",
          "Monthly expense values could not be re-read",
          buildMonthlyExpenseDeletionResult({ sourceKey: normalized.sourceKey, deletedRows, checkedLocations }),
        );
      }
      if (values.length > 0 && values[0]?.[0] !== "Source Key") {
        throw monthlyExpenseDeletionError(
          "MONTHLY_EXPENSE_SCHEMA_INVALID",
          "Monthly expense sheet header is invalid",
          buildMonthlyExpenseDeletionResult({ sourceKey: normalized.sourceKey, deletedRows, checkedLocations }),
        );
      }

      const matchingRowNumbers = [];
      values.forEach((row, index) => {
        if (index > 0 && row?.[0] === normalized.sourceKey) matchingRowNumbers.push(index + 1);
      });
      if (matchingRowNumbers.length === 0) {
        checkedLocations.push(location);
        continue;
      }

      const requests = matchingRowNumbers.sort((a, b) => b - a).map((rowNumber) => ({
        deleteDimension: {
          range: {
            sheetId,
            dimension: "ROWS",
            startIndex: rowNumber - 1,
            endIndex: rowNumber,
          },
        },
      }));
      try {
        await sheetsFetchJson({
          accessToken,
          fetchImpl,
          url: `${googleSheetsBaseUrl()}/v4/spreadsheets/${encodeURIComponent(location.spreadsheetId)}:batchUpdate`,
          options: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ requests }),
          },
        });
      } catch {
        throw monthlyExpenseDeletionError(
          "MONTHLY_EXPENSE_BATCH_DELETE_FAILED",
          "Monthly expense row deletion failed",
          buildMonthlyExpenseDeletionResult({ sourceKey: normalized.sourceKey, deletedRows, checkedLocations }),
        );
      }

      let afterValues;
      try {
        afterValues = await getValues({
          accessToken,
          fetchImpl,
          spreadsheetId: location.spreadsheetId,
          range: `${escapeSheetName(location.sheetName)}!A:A`,
        });
      } catch {
        throw monthlyExpenseDeletionError(
          "MONTHLY_EXPENSE_FINAL_VALUES_READ_FAILED",
          "Monthly expense values could not be verified",
          buildMonthlyExpenseDeletionResult({ sourceKey: normalized.sourceKey, deletedRows, checkedLocations }),
        );
      }
      if (afterValues.some((row) => row?.[0] === normalized.sourceKey)) {
        throw monthlyExpenseDeletionError(
          "MONTHLY_EXPENSE_POST_DELETE_VERIFICATION_FAILED",
          "Monthly expense row deletion could not be verified",
          buildMonthlyExpenseDeletionResult({ sourceKey: normalized.sourceKey, deletedRows, checkedLocations }),
        );
      }
      for (const rowNumber of matchingRowNumbers) {
        deletedRows.push({ spreadsheetId: location.spreadsheetId, sheetName: location.sheetName, rowNumber });
      }
      checkedLocations.push(location);
    }

    return buildMonthlyExpenseDeletionResult({ sourceKey: normalized.sourceKey, deletedRows, checkedLocations: locations });
  });
  monthlyExpenseDeletionQueues.set(queueKey, operation);
  try {
    return await operation;
  } finally {
    if (monthlyExpenseDeletionQueues.get(queueKey) === operation) monthlyExpenseDeletionQueues.delete(queueKey);
  }
}

module.exports = {
  getValues,
  listSheets,
  updateValues,
  buildExpenseRow,
  expenseHeaders,
  billHeaders,
  billSheetName,
  buildBillRows,
  findMonthlyExpenseSourceKeyConflicts,
  recordMonthlyExpense,
  deleteMonthlyExpenseRowsBySourceKey,
};
