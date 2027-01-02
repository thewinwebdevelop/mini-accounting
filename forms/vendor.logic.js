const { mkdir, readFile, rename, rm, writeFile } = require("node:fs/promises");
const { createHash } = require("node:crypto");
const path = require("node:path");

const VENDOR_FIELDS = [
  "name",
  "taxId",
  "address",
  "contactName",
  "phone",
  "email",
  "bankName",
  "accountNo",
  "paymentChannel",
  "paymentReference",
  "defaultBusinessPurpose",
  "note",
];

const SNAPSHOT_FIELDS = VENDOR_FIELDS.filter((field) => field !== "note");
const DEFAULT_ROOT_DIR = process.env.SWEET_HOUSE_ROOT_DIR || process.cwd();
const vendorMutationQueues = new Map();

function cleanText(value) {
  return String(value ?? "").trim();
}

function normalizeStatus(value = "active") {
  const status = cleanText(value) || "active";
  if (status !== "active" && status !== "inactive") {
    const error = new Error("สถานะผู้ขายไม่ถูกต้อง");
    error.code = "INVALID_VENDOR_STATUS";
    error.statusCode = 400;
    throw error;
  }
  return status;
}

function validationError(message = "ระบุชื่อผู้ขาย") {
  const error = new Error(message);
  error.code = "INVALID_VENDOR";
  error.statusCode = 400;
  return error;
}

function normalizeVendorInput(input = {}) {
  const normalized = Object.fromEntries(VENDOR_FIELDS.map((field) => [field, cleanText(input?.[field])]));
  if (!normalized.name) throw validationError("ระบุชื่อผู้ขาย");
  return normalized;
}

function cloneVendor(record) {
  return record && typeof record === "object" ? { ...record } : record;
}

function vendorSnapshotFromRecord(record = {}) {
  return Object.fromEntries(SNAPSHOT_FIELDS.map((field) => [field, cleanText(record?.[field])]));
}

// Projects submitted document fields into the canonical vendor snapshot. The
// document owns this copy: a later edit must never write back to the vendor
// master. Existing snapshot values are retained for fields that a particular
// form does not expose, while submitted aliases override them when present.
function buildVendorSnapshot(payload = {}) {
  const aliases = {
    name: ["vendorName", "payeeName", "paymentTargetName"],
    taxId: ["vendorTaxId", "payeeTaxId", "paymentTargetTaxId"],
    address: ["vendorAddress", "payeeAddress", "paymentAddress"],
    contactName: ["vendorContactName", "payeeContactName", "paymentContactName"],
    phone: ["vendorPhone", "payeePhone", "paymentPhone"],
    email: ["vendorEmail", "payeeEmail", "paymentEmail"],
    bankName: ["vendorBankName", "bankName", "paymentBankName"],
    accountNo: ["vendorAccountNo", "accountNo", "paymentAccountNo"],
    paymentChannel: ["vendorPaymentChannel", "paymentChannel"],
    paymentReference: ["vendorPaymentReference", "paymentReference"],
    defaultBusinessPurpose: ["vendorDefaultBusinessPurpose", "defaultBusinessPurpose"],
  };
  const snapshot = vendorSnapshotFromRecord(payload.vendorSnapshot || {});
  for (const field of SNAPSHOT_FIELDS) {
    const source = aliases[field] || [];
    const key = source.find((candidate) => Object.prototype.hasOwnProperty.call(payload, candidate));
    if (key) snapshot[field] = cleanText(payload[key]);
  }
  return snapshot;
}

function vendorCandidateFingerprint(input = {}) {
  const normalized = normalizeVendorInput(input);
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function normalizedMatchValue(value) {
  return cleanText(value).normalize("NFKC").replace(/\s+/g, " ").toLocaleLowerCase("th-TH");
}

function normalizedTaxId(value) {
  return normalizedMatchValue(value).replace(/[^\p{L}\p{N}]/gu, "");
}

function findVendorMatches(candidate = {}, vendors = []) {
  const normalized = normalizeVendorInput(candidate);
  const name = normalizedMatchValue(normalized.name);
  const taxId = normalizedTaxId(normalized.taxId);
  return vendors.filter(Boolean).flatMap((vendor) => {
    const matchedFields = [];
    if (name && normalizedMatchValue(vendor.name) === name) matchedFields.push("name");
    if (taxId && normalizedTaxId(vendor.taxId) && normalizedTaxId(vendor.taxId) === taxId) matchedFields.push("taxId");
    if (!matchedFields.length) return [];

    // Keep the record shape convenient for callers that only need an ID while
    // also exposing the source record explicitly for API adapters. `vendor` is
    // non-enumerable so this remains a record plus matchedFields projection.
    const match = { ...cloneVendor(vendor), matchedFields };
    Object.defineProperty(match, "vendor", { value: cloneVendor(vendor), enumerable: false });
    return [match];
  });
}

function assertVendorSelection(vendor, options = {}) {
  if (!vendor || typeof vendor !== "object" || !cleanText(vendor.id)) {
    const error = new Error("ไม่พบผู้ขาย");
    error.code = "VENDOR_NOT_FOUND";
    error.statusCode = 404;
    throw error;
  }
  if (!cleanText(vendor.name)) throw validationError("ผู้ขายไม่มีชื่อ");
  if (normalizeStatus(vendor.status) === "inactive" && !options.allowInactive) {
    const error = new Error("ผู้ขายถูกปิดใช้งาน");
    error.code = "VENDOR_INACTIVE";
    error.statusCode = 409;
    throw error;
  }
  return vendor;
}

function resolveRootAndOptions(first, second, third) {
  if (typeof first === "string") {
    return { rootDir: first, input: second, options: third || {} };
  }
  if (first && typeof first === "object" && first.rootDir) {
    const { rootDir, input, ...options } = first;
    return { rootDir, input, options: { ...options, ...(second || {}) } };
  }
  return { rootDir: DEFAULT_ROOT_DIR, input: first, options: second || {} };
}

function resolveRootAndId(first, second, third) {
  if (typeof first === "string" && second !== undefined) return { rootDir: first, id: second, patch: third };
  if (first && typeof first === "object" && first.rootDir) {
    const { rootDir, id, ...options } = first;
    return { rootDir, id, patch: options };
  }
  return { rootDir: DEFAULT_ROOT_DIR, id: first, patch: second };
}

function vendorsPath(rootDir) {
  return path.join(rootDir, "config", "vendors.json");
}

function legacyVendorsPath(rootDir) {
  return path.join(rootDir, "config", "substitute-receipt-vendors.json");
}

async function readJsonVendors(filePath) {
  try {
    const stored = JSON.parse(await readFile(filePath, "utf8"));
    return Array.isArray(stored) ? stored : (Array.isArray(stored.vendors) ? stored.vendors : []);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function normalizeStoredRecord(record) {
  const fields = normalizeVendorInput(record);
  return {
    id: cleanText(record.id),
    ...(record.shopId && {shopId:record.shopId,shopName:record.shopName,accounts:record.accounts||[]}),
    ...fields,
    status: normalizeStatus(record.status),
    createdAt: cleanText(record.createdAt),
    updatedAt: cleanText(record.updatedAt),
  };
}

async function readAllVendors(rootDir) {
  const shared = (await readJsonVendors(vendorsPath(rootDir))).filter((record) => record && record.id);
  const legacy = (await readJsonVendors(legacyVendorsPath(rootDir))).filter((record) => record && record.id);
  const byId = new Map();
  for (const record of legacy) byId.set(record.id, normalizeStoredRecord(record));
  for (const record of shared) byId.set(record.id, normalizeStoredRecord(record));
  return [...byId.values()];
}

async function writeAllVendors(rootDir, vendors) {
  const filePath = vendorsPath(rootDir);
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    await writeFile(tempPath, `${JSON.stringify({ vendors }, null, 2)}\n`, "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function withVendorMutation(rootDir, work) {
  const key = path.resolve(rootDir);
  const previous = vendorMutationQueues.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  vendorMutationQueues.set(key, next);
  return next.finally(() => {
    if (vendorMutationQueues.get(key) === next) vendorMutationQueues.delete(key);
  });
}

function sortVendors(vendors) {
  return [...vendors].sort((a, b) => {
    if (a.status !== b.status) return a.status === "active" ? -1 : 1;
    return a.name.localeCompare(b.name, "th");
  });
}

function parseListArgs(first, second) {
  if (typeof first === "string") return { rootDir: first, options: second || {} };
  if (first && typeof first === "object" && first.rootDir) {
    const { rootDir, ...options } = first;
    return { rootDir, options };
  }
  return { rootDir: DEFAULT_ROOT_DIR, options: first || {} };
}

async function listVendors(first, second) {
  const { rootDir, options } = parseListArgs(first, second);
  const includeInactive = Boolean(options.includeInactive);
  const vendors = sortVendors(await readAllVendors(rootDir));
  return vendors.filter((vendor) => includeInactive || vendor.status === "active").map(cloneVendor);
}

async function getVendorById(first, second) {
  const rootDir = first && typeof first === "object" && first.rootDir
    ? first.rootDir
    : (typeof first === "string" && second !== undefined ? first : DEFAULT_ROOT_DIR);
  const id = first && typeof first === "object" && first.rootDir
    ? first.id
    : (typeof first === "string" && second !== undefined ? second : first);
  const vendors = await readAllVendors(rootDir);
  const found = vendors.find((vendor) => vendor.id === cleanText(id));
  return found ? cloneVendor(found) : null;
}

function createVendorId(options = {}) {
  const suffix = options.idSuffix || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `VENDOR-${suffix}`;
}

function duplicateError(matches, candidateFingerprint, stale = false) {
  const error = new Error(stale ? "ข้อมูลยืนยันผู้ขายซ้ำไม่ตรงกับข้อมูลล่าสุด" : "พบผู้ขายที่อาจซ้ำ กรุณายืนยันก่อนบันทึก");
  error.code = "VENDOR_DUPLICATE_CONFIRMATION_REQUIRED";
  error.statusCode = 409;
  error.candidateFingerprint = candidateFingerprint;
  error.matches = matches.map((match) => ({
    id: match.id,
    name: match.name,
    taxId: match.taxId,
    matchedFields: [...match.matchedFields],
  }));
  return error;
}

function buildVendorRecord(input, vendors = [], options = {}) {
  const normalized = normalizeVendorInput(input || {});
  const candidateFingerprint = vendorCandidateFingerprint(normalized);
  const matches = findVendorMatches(normalized, vendors);
  const expectedIds = Array.isArray(options.expectedMatchIds) ? [...new Set(options.expectedMatchIds.map(cleanText))].sort() : [];
  const actualIds = matches.map((match) => match.id).sort();
  const expectedFingerprint = cleanText(options.expectedCandidateFingerprint || options.candidateFingerprint || options.duplicateFingerprint);
  const confirmationMatches = expectedIds.length !== actualIds.length || expectedIds.some((id, index) => id !== actualIds[index]);
  const confirmationCandidate = expectedFingerprint !== candidateFingerprint;
  if ((matches.length || expectedIds.length) && (!options.confirmDuplicate || confirmationMatches || confirmationCandidate)) {
    throw duplicateError(matches, candidateFingerprint, Boolean(options.confirmDuplicate || expectedIds.length));
  }

  const timestamp = options.now ? options.now() : new Date().toISOString();
  return {
    id: createVendorId(options),
    ...normalized,
    status: normalizeStatus(options.status),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function buildUpdatedVendorRecord(current, patch = {}, vendors = [], options = {}) {
  const nextInput = normalizeVendorInput({ ...current, ...(patch || {}) });
  const nextFingerprint = vendorCandidateFingerprint(nextInput);
  const matches = findVendorMatches(nextInput, vendors.filter((vendor) => vendor.id !== current.id));
  const expectedIds = Array.isArray(options.expectedMatchIds) ? [...new Set(options.expectedMatchIds.map(cleanText))].sort() : [];
  const actualIds = matches.map((match) => match.id).sort();
  const expectedFingerprint = cleanText(options.expectedCandidateFingerprint || options.candidateFingerprint || options.duplicateFingerprint);
  const confirmationMatches = expectedIds.length !== actualIds.length || expectedIds.some((matchId, matchIndex) => matchId !== actualIds[matchIndex]);
  const confirmationCandidate = expectedFingerprint !== nextFingerprint;
  if ((matches.length || expectedIds.length) && (!options.confirmDuplicate || confirmationMatches || confirmationCandidate)) {
    throw duplicateError(matches, nextFingerprint, Boolean(options.confirmDuplicate || expectedIds.length));
  }
  const timestamp = options.now ? options.now() : new Date().toISOString();
  return {
    ...current,
    ...nextInput,
    status: normalizeStatus(patch?.status || current.status),
    updatedAt: timestamp,
  };
}

async function createVendor(first, second, third) {
  const { rootDir, input, options } = resolveRootAndOptions(first, second, third);
  return withVendorMutation(rootDir, async () => {
    const vendors = await readAllVendors(rootDir);
    const vendor = buildVendorRecord(input, vendors, options);
    await writeAllVendors(rootDir, [...vendors, vendor]);
    return cloneVendor(vendor);
  });
}

async function updateVendor(first, second, third) {
  const { rootDir, id, patch } = resolveRootAndId(first, second, third);
  return withVendorMutation(rootDir, async () => {
    const vendors = await readAllVendors(rootDir);
    const index = vendors.findIndex((vendor) => vendor.id === cleanText(id));
    if (index < 0) {
      const error = new Error("ไม่พบผู้ขาย");
      error.code = "VENDOR_NOT_FOUND";
      error.statusCode = 404;
      throw error;
    }
    const current = vendors[index];
    const options = patch?.options || {};
    const updated = buildUpdatedVendorRecord(current, patch, vendors, options);
    await writeAllVendors(rootDir, vendors.map((vendor, itemIndex) => itemIndex === index ? updated : vendor));
    return cloneVendor(updated);
  });
}

function registerStockVendor(root,plan,actor){
  return withVendorMutation(root,async()=>{
    const all=await readAllVendors(root);
    const {vendorPlan,digest}=require("./stock-register.logic.js");
    if(digest(vendorPlan(plan,all))!==digest(plan)) throw validationError("ตารางเปลี่ยน");
    const vendor=all.find(v=>v.id===plan.vendorId)||buildVendorRecord(plan,all);
    if(!plan.vendorId) all.push(vendor);
    vendor.shopId=plan.shopId||vendor.id;
    vendor.shopName=plan.shopName;
    vendor.accounts=[...(vendor.accounts||[]),...plan.accounts.map(a=>({...a,confirmedBy:actor}))];
    await writeAllVendors(root,all);
    return {vendorId:vendor.id,shopId:vendor.shopId};
  });
}

module.exports = {
  registerStockVendor,
  VENDOR_FIELDS,
  SNAPSHOT_FIELDS,
  vendorCandidateFingerprint,
  normalizeVendorInput,
  createVendorId,
  buildVendorRecord,
  buildUpdatedVendorRecord,
  vendorSnapshotFromRecord,
  buildVendorSnapshot,
  findVendorMatches,
  assertVendorSelection,
  listVendors,
  getVendorById,
  createVendor,
  updateVendor,
};
