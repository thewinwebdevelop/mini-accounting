const crypto = require("node:crypto");
const { openAsBlob } = require("node:fs");
const { mkdir, readdir, readFile, rename, rm, stat, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { supabaseRequest } = require("./supabase.logic.js");
const { PAGE_COPIES, PHOTO, SMALLEST, STORAGE_MAX, fileDigest, originalBytes, pageCopyOf, standIn, storedAt } = require("./stored-files.logic.js");
const { downloadStorageObject, storageObjectPath, uploadStorageObject } = require("./supabase-storage.logic.js");

const STORAGE_MIGRATION_NAME = "local-file-storage-20260925";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".json": "application/json",
  ".md": "text/markdown",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".txt": "text/plain",
  ".webp": "image/webp",
};

function fileError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function contentTypeFor(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

function documentPayloadFileName(documentKind) {
  if (documentKind === "expense_request") return "submission.json";
  if (documentKind === "substitute_receipt") return "substitute-receipt.json";
  if (documentKind === "workflow_transaction") return "workflow-transaction.json";
  return "workflow-document.json";
}

// The kind of a lightweight document is inside its file.
const PAYLOAD_FILES = new Map([
  ...["expense_request", "substitute_receipt", "workflow_transaction"].map((kind) => [documentPayloadFileName(kind), kind]),
  [documentPayloadFileName(), ""],
]);

function assertDocumentFolder(rootDir, folderPath) {
  const root = path.resolve(rootDir);
  const folder = path.resolve(root, folderPath);
  if (!folderPath.startsWith("documents/") || !folder.startsWith(`${root}${path.sep}`)) {
    throw fileError("DOCUMENT_STORAGE_PATH_INVALID", "Document folder is outside the approved storage root");
  }
  return { root, folder };
}

const isStored = (filePath) => !/^(\.DS_Store|\..+\.tmp)$/.test(path.basename(filePath)) && path.extname(filePath).toLowerCase() !== ".html";
const isPageCopy = (folder, file) => path.relative(folder, file).startsWith(`${PAGE_COPIES}${path.sep}`);
const BLOB_FROM = 8 * 1024 * 1024; // read from the disk while it is sent

// The files of a monthly set that need not stay on the server: photos, its PDFs and earlier
// versions. Everything else is opened by code that expects the file itself.
function mayLeave(document, relativeToFolder, size) {
  if (size < SMALLEST) return false;
  if (/^versions\/.*\.pdf$/i.test(relativeToFolder)) return true;
  if (relativeToFolder.startsWith("pdf/")) return Boolean(document.expenseSet || document.setRef || document.documentKind === "workflow_transaction");
  return relativeToFolder.startsWith("raw/") && PHOTO.test(relativeToFolder) && Boolean(document.expenseSet || document.setRef);
}

async function collectFiles(rootDir, folderPath) {
  const { folder } = assertDocumentFolder(rootDir, folderPath);
  const files = [];
  async function walk(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory() && !isPageCopy(folder, path.join(absolutePath, "x"))) await walk(absolutePath);
      else if (entry.isFile() && isStored(entry.name)) files.push(absolutePath);
    }
  }
  await mkdir(folder, { recursive: true });
  await walk(folder);
  return files.sort();
}

// A set can hold close to 200 files. One at a time takes minutes; a few together stay
// within memory and connection limits. The first failure stops the rest.
const TRANSFERS = 4;
async function mapFiles(items, work) {
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(TRANSFERS, items.length) }, async () => {
    while (!failed && next < items.length) {
      const at = next++;
      try {
        results[at] = await work(items[at]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }));
  return results;
}

async function hasSameBytes(filePath, sha256) {
  if (!sha256) return false;
  try {
    return (await fileDigest(filePath)).sha256 === sha256;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function createDocumentFileSynchronizer({
  rootDir,
  client,
  storageClient,
  bucket = storageClient?.bucket || "sweet-house-files",
  request = supabaseRequest,
  uploadObject = uploadStorageObject,
  downloadObject = downloadStorageObject,
  now = () => new Date().toISOString(),
  standIns = false,
} = {}) {
  if (!rootDir || !client || !storageClient) throw fileError("DOCUMENT_STORAGE_CONFIG_MISSING", "Document Storage configuration is missing");

  // Puts one file in Storage. A file that is there already is only recorded again.
  async function store(root, absolutePath) {
    const relativePath = path.relative(root, absolutePath).split(path.sep).join("/");
    const known = await storedAt(absolutePath);
    const { sha256, size } = known || await fileDigest(absolutePath);
    const objectPath = storageObjectPath(`${relativePath}.${sha256}`);
    const record = {
      migration_name: STORAGE_MIGRATION_NAME,
      source_key: `file:${relativePath}:${sha256}`,
      bucket_name: bucket,
      object_path: objectPath,
      source_sha256: sha256,
      byte_size: size,
      content_type: contentTypeFor(absolutePath),
      migrated_at: now(),
    };
    if (known?.objectPath !== objectPath) {
      const body = known ? await originalBytes(absolutePath) : size < BLOB_FROM ? await readFile(absolutePath) : await openAsBlob(absolutePath);
      await uploadObject(storageClient, { objectPath, body, contentType: record.content_type });
    }
    await request(client, "/rest/v1/storage_migration_records?on_conflict=migration_name,source_key", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: record,
    });
    return { relativePath, record, sha256, size, objectPath };
  }

  // Uploads a document's files without making them part of it. A commit does that.
  async function upload({ documentKind, documentNo, folderPath, sourceHash }) {
    if (!sourceHash) throw fileError("DOCUMENT_SOURCE_HASH_REQUIRED", "Document source hash is required to publish its files");
    const absoluteRoot = path.resolve(rootDir);
    const files = await collectFiles(absoluteRoot, folderPath);
    for (const file of files) {
      const { size } = await stat(file);
      if (size > STORAGE_MAX) throw Object.assign(fileError("DOCUMENT_FILE_TOO_LARGE", `ไฟล์ ${path.basename(file)} ใหญ่ ${Math.ceil(size / 1024 / 1024)} MB เกิน ${STORAGE_MAX / 1024 / 1024} MB ที่ที่เก็บไฟล์รับได้ ให้ลดหลักฐานในเอกสารนี้ หรือแบ่งเป็นสองชุด`), { statusCode: 413 });
    }
    const documentSourceKey = `document:${documentKind}:${documentNo}`;
    return mapFiles(files, async (absolutePath) => {
        const { relativePath, record, sha256: sourceSha256, size, objectPath } = await store(absoluteRoot, absolutePath);
        return { uploaded: { ...record, objectPath }, manifest: {
          source_key: `document_file:${relativePath}`,
          document_source_key: documentSourceKey,
          document_source_hash: sourceHash,
          bucket_name: bucket,
          object_path: objectPath,
          source_sha256: sourceSha256,
          byte_size: size,
          content_type: record.content_type,
          original_name: path.basename(relativePath),
          migrated_at: record.migrated_at,
        } };
      });
  }

  // After a commit: what the document's file list has in Storage need not stay here too.
  async function leaveDisk(documentKind, folderPath, uploaded) {
    const folder = path.resolve(rootDir, folderPath);
    const payload = JSON.parse(await readFile(path.join(folder, "data", documentPayloadFileName(documentKind)), "utf8"));
    for (const { source_key: key, source_sha256: sha256, byte_size: size, objectPath } of uploaded) {
      const relativeToFolder = key.slice(`file:${folderPath}/`.length, -sha256.length - 1);
      const file = path.join(folder, relativeToFolder);
      if (mayLeave({ ...payload, ...payload.payload, documentKind }, relativeToFolder, size) && !await storedAt(file) && await hasSameBytes(file, sha256)) await standIn(file, { sha256, size, objectPath });
    }
  }

  async function sync({ documentKind, documentNo, folderPath, sourceHash }) {
    if (!folderPath) return [];
    const documentSourceKey = `document:${documentKind}:${documentNo}`;
    try {
      const published = await upload({ documentKind, documentNo, folderPath, sourceHash });
      const uploaded = published.map((file) => file.uploaded);
      const fileManifest = published.map((file) => file.manifest);
      const committed = await request(client, "/rest/v1/rpc/commit_document_file_manifest", {
        method: "POST",
        body: { p_document_source_key: documentSourceKey, p_expected_source_hash: sourceHash, p_files: fileManifest },
      });
      if (committed !== true && committed?.[0]?.commit_document_file_manifest !== true) {
        throw fileError("DOCUMENT_FILE_MANIFEST_CONFLICT", "Document changed while its files were being published");
      }
      if (standIns) await leaveDisk(documentKind, folderPath, uploaded);
      return uploaded;
    } catch (error) {
      // Upload paths are content-addressed and are also recorded in the
      // migration ledger. Keep unreferenced versions for the background GC;
      // deleting after a failed CAS could remove identical bytes concurrently
      // committed by the winning writer.
      throw error;
    }
  }

  // The cancellation plan says which effects are done, so a repeat on any server
  // must continue from the cloud copy and not from a leftover local one. A plan
  // older than an already cancelled row is ignored; the row is right by itself.
  async function restoreCancellationPlan({ dataDir, folderPath, rows, status }) {
    const target = path.join(dataDir, "workflow-cancellation.json");
    const row = (Array.isArray(rows) ? rows : []).find(({ source_key: key }) => key === `document_file:${folderPath}/data/workflow-cancellation.json`);
    const body = row && Buffer.from(await downloadObject(storageClient, String(row.object_path || "")));
    if (!body || (status === "cancelled" && JSON.parse(body.toString("utf8")).status !== "cancelled")) {
      await rm(target, { force: true });
      return;
    }
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(temporary, body);
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async function materialize({ rootDir: targetRootDir = rootDir, record = {} }) {
    const folderPath = String(record.folderPath || "");
    const { folder } = assertDocumentFolder(targetRootDir, folderPath);
    const dataDir = path.join(folder, "data");
    const rawDir = path.join(folder, "raw");
    const pdfDir = path.join(folder, "pdf");
    await mkdir(dataDir, { recursive: true });
    await mkdir(rawDir, { recursive: true });
    await mkdir(pdfDir, { recursive: true });

    const documentKind = String(record.documentKind || record.payload?.documentKind || "");
    const documentNo = String(record.documentNo || record.payload?.documentNo || "");
    const documentSourceKey = `document:${documentKind}:${documentNo}`;
    const rows = await request(client, `/rest/v1/document_files?document_source_key=eq.${encodeURIComponent(documentSourceKey)}&order=object_path.asc`);
    // The document adapter exposes cloud rows in its public, flattened shape
    // (payload fields are promoted to the record root), while callers that
    // persist locally may still pass an explicit `payload` object. Accept
    // both shapes so a Cloud Run materialization does not write an empty JSON
    // file and make an otherwise valid document look missing.
    const documentPayload = record.payload && typeof record.payload === "object"
      ? record.payload
      // The owner stays with the document, or the next save would drop it from
      // the cloud row and lock the owner out of their own document.
      : Object.fromEntries(Object.entries(record).filter(([key, value]) => (
        !["sourceKey", "sourceHash"].includes(key) && (key !== "ownerUserId" || value)
      )));
    await writeFile(path.join(dataDir, documentPayloadFileName(documentKind)), `${JSON.stringify(documentPayload, null, 2)}\n`, "utf8");

    // A file the user took out of a draft may still be on this server's disk.
    for (const { storedName } of Array.isArray(documentPayload.removedEvidence) ? documentPayload.removedEvidence : []) {
      const target = path.resolve(rawDir, String(storedName || ""));
      if (path.dirname(target) === path.resolve(rawDir)) await rm(target, { force: true });
    }

    if (documentKind === "workflow_transaction") {
      await restoreCancellationPlan({ dataDir, folderPath, rows, status: documentPayload.status });
    }

    await mapFiles(Array.isArray(rows) ? rows : [], async (row) => {
      const objectPath = String(row.object_path || "");
      const sourceKey = String(row.source_key || "");
      const sourcePath = sourceKey.startsWith("document_file:") ? sourceKey.slice("document_file:".length) : "";
      const relativeToFolder = sourcePath.startsWith(`${folderPath}/`)
        ? sourcePath.slice(folderPath.length + 1)
        : (objectPath.startsWith(`${folderPath}/`) ? objectPath.slice(folderPath.length + 1) : "");
      // JSON is written above; restore both user-uploaded evidence and
      // generated PDFs so the filesystem-oriented readers can expose the
      // same download links after a fresh Cloud Run instance starts.
      const isRuntimeFile = /^(raw|pdf|versions)\//.test(relativeToFolder);
      if (!isRuntimeFile || relativeToFolder.includes("\\") || relativeToFolder.includes("..")) return;
      const targetPath = path.resolve(folder, relativeToFolder);
      if (!targetPath.startsWith(`${folder}${path.sep}`)) return;
      // Reading a large set again and again must not download it each time.
      if (await hasSameBytes(targetPath, String(row.source_sha256 || ""))) return;
      if (relativeToFolder.startsWith("raw/")) await rm(pageCopyOf(targetPath), { force: true });
      if (standIns && row.source_sha256 && mayLeave({ ...documentPayload, documentKind }, relativeToFolder, Number(row.byte_size))) {
        await standIn(targetPath, { sha256: String(row.source_sha256), size: Number(row.byte_size), objectPath });
        return;
      }
      await mkdir(path.dirname(targetPath), { recursive: true });
      const bytes = await Promise.resolve(downloadObject(storageClient, objectPath)).catch((cause) => {
        // Say which file it is. Going on without it would leave it out of the packet in silence.
        throw Object.assign(new Error(`ดึงไฟล์ ${path.basename(relativeToFolder)} จากที่เก็บไฟล์ไม่สำเร็จ`), { code: cause?.code, statusCode: 503, cause });
      });
      await rm(targetPath, { force: true });
      await writeFile(targetPath, Buffer.from(bytes));
    });
    return { folderPath, folder };
  }

  // The disk of a Cloud Run server is its memory, and the files of a document stay there until
  // the server restarts. Takes away what Storage has too, as a restart does; reading a document
  // brings its files back. A document with a file that is not in Storage stays whole.
  // `keep` is the transaction that is being worked on. `above` is how many bytes may stay.
  async function release({ keep = "", above = 0 } = {}) {
    const root = path.resolve(rootDir);
    const files = (await readdir(path.join(root, "documents"), { recursive: true, withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
    if (above) {
      const sizes = await Promise.all(files.map(async (file) => await storedAt(file) ? 0 : stat(file).then((info) => info.size, () => 0)));
      if (sizes.reduce((sum, size) => sum + size, 0) <= above) return [];
    }
    const released = [];
    for (const dataFile of files.filter((file) => path.basename(path.dirname(file)) === "data" && PAYLOAD_FILES.has(path.basename(file)))) {
      const folder = path.dirname(path.dirname(dataFile));
      const saved = JSON.parse(await readFile(dataFile, "utf8"));
      const document = { ...saved, ...(saved.payload && typeof saved.payload === "object" ? saved.payload : {}) };
      const transactionNo = String(document.transactionNo || "");
      if (keep && transactionNo === keep) continue;
      const documentKind = PAYLOAD_FILES.get(path.basename(dataFile)) || String(document.documentKind || "");
      const documentNo = String(document.documentNo || document.requestNo || (documentKind === "workflow_transaction" ? transactionNo : ""));
      if (!documentKind || !documentNo) continue;
      const rows = await request(client, `/rest/v1/document_files?document_source_key=eq.${encodeURIComponent(`document:${documentKind}:${documentNo}`)}&order=object_path.asc`);
      const stored = new Map((Array.isArray(rows) ? rows : []).map((row) => [String(row.source_key || ""), String(row.source_sha256 || "")]));
      let complete = stored.size > 0;
      for (const file of files.filter((item) => item !== dataFile && item.startsWith(`${folder}${path.sep}`) && isStored(item) && !isPageCopy(folder, item))) {
        const sourceKey = `document_file:${path.relative(root, file).split(path.sep).join("/")}`;
        complete = complete && await hasSameBytes(file, stored.get(sourceKey));
      }
      if (!complete) continue;
      await rm(folder, { recursive: true, force: true });
      released.push(`${documentKind}:${documentNo}`);
    }
    return released;
  }

  return Object.freeze({ materialize, release, store, sync, upload });
}

module.exports = { STORAGE_MIGRATION_NAME, collectFiles, createDocumentFileSynchronizer };
