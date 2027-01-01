import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createDocumentFileSynchronizer } from "../forms/supabase-document-files.logic.js";

test("document file synchronizer uploads files and writes the storage ledger", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-cloud-files-"));
  const folderPath = "documents/2026/REQ-2026-09-0001_demo";
  const folder = join(rootDir, folderPath, "raw");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "receipt.jpg"), Buffer.from("receipt-bytes"));

  const calls = [];
  const client = { fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url.includes("commit_document_file_manifest")) {
      return new Response("true", { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }, url: "https://project.supabase.co", serviceRoleKey: "server-secret" };
  const storageClient = { url: client.url, bucket: "sweet-house-files", serviceRoleKey: client.serviceRoleKey, fetchImpl: client.fetchImpl };

  try {
    const result = await createDocumentFileSynchronizer({ rootDir, client, storageClient });
    const sourceHash = "doc-version-a";
    const synced = await result.sync({ documentKind: "expense_request", documentNo: "REQ-2026-09-0001", folderPath, sourceHash });
    assert.equal(synced.length, 1);
    const fileHash = crypto.createHash("sha256").update("receipt-bytes").digest("hex");
    assert.equal(synced[0].objectPath, `${folderPath}/raw/receipt.jpg.${fileHash}`);
    assert.ok(calls.some(call => call.url.includes("/storage/v1/object/sweet-house-files/")));
    const ledgerCall = calls.find(call => call.url.includes("storage_migration_records"));
    assert.ok(ledgerCall);
    assert.match(String(ledgerCall.options.body), /receipt\.jpg/);
    const manifestCall = calls.find(call => call.url.includes("commit_document_file_manifest"));
    assert.ok(manifestCall);
    assert.equal(JSON.parse(manifestCall.options.body).p_expected_source_hash, sourceHash);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("stale document file publication keeps its immutable upload out of the visible manifest", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-cloud-files-stale-"));
  const folderPath = "documents/2026/REQ-2026-09-0099_demo";
  await mkdir(join(rootDir, folderPath, "pdf"), { recursive: true });
  await writeFile(join(rootDir, folderPath, "pdf", "request.pdf"), Buffer.from("version-a"));
  const calls = [];
  const uploaded = [];
  const client = { url: "https://project.supabase.co", serviceRoleKey: "server-secret", fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url.includes("commit_document_file_manifest")) return new Response("false", { status: 200 });
    return new Response("{}", { status: 200 });
  } };
  const storageClient = { ...client, bucket: "sweet-house-files" };
  const sync = createDocumentFileSynchronizer({
    rootDir,
    client,
    storageClient,
    uploadObject: async (_storage, value) => uploaded.push(value),
  });
  try {
    await assert.rejects(sync.sync({ documentKind: "expense_request", documentNo: "REQ-2026-09-0099", folderPath, sourceHash: "stale-hash" }), { code: "DOCUMENT_FILE_MANIFEST_CONFLICT" });
    assert.equal(uploaded.length, 1);
    assert.match(uploaded[0].objectPath, /request\.pdf\.[a-f0-9]{64}$/);
    assert.equal(calls.filter(call => call.url.includes("document_files")).length, 0);
    assert.equal(calls.filter(call => call.url.includes("commit_document_file_manifest")).length, 1);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("document file synchronizer materializes a cloud document into the temporary runtime root", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-cloud-materialize-"));
  const folderPath = "documents/2026/REQ-2026-09-0002_demo";
  const documentFile = `${folderPath}/data/submission.json`;
  const rawFile = `${folderPath}/raw/receipt.jpg`;
  const pdfFile = `${folderPath}/pdf/01_expense_request.pdf`;
  const client = {
    url: "https://project.supabase.co",
    serviceRoleKey: "server-secret",
    fetchImpl: async (url) => {
      if (String(url).includes("/rest/v1/document_files")) {
        return new Response(JSON.stringify([
          { object_path: documentFile, content_type: "application/json" },
          { object_path: rawFile, content_type: "image/jpeg" },
          { object_path: pdfFile, content_type: "application/pdf" },
        ]), { status: 200 });
      }
      if (String(url).includes("/storage/v1/object") && String(url).endsWith("receipt.jpg")) {
        return new Response(Buffer.from("receipt-from-storage"), { status: 200 });
      }
      if (String(url).includes("/storage/v1/object") && String(url).endsWith("01_expense_request.pdf")) {
        return new Response(Buffer.from("pdf-from-storage"), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    },
  };
  const storageClient = { ...client, bucket: "sweet-house-files" };
  const synchronizer = createDocumentFileSynchronizer({ rootDir, client, storageClient });
  const record = {
    documentKind: "expense_request",
    documentNo: "REQ-2026-09-0002",
    folderPath,
    payload: { requestNo: "REQ-2026-09-0002", folderPath, evidenceFiles: { receipt: [{ storedName: "receipt.jpg" }] } },
  };

  try {
    await synchronizer.materialize({ rootDir, record });
    assert.deepEqual(JSON.parse(await readFile(join(rootDir, folderPath, "data", "submission.json"), "utf8")), record.payload);
    assert.deepEqual(await readFile(join(rootDir, folderPath, "raw", "receipt.jpg")), Buffer.from("receipt-from-storage"));
    assert.deepEqual(await readFile(join(rootDir, folderPath, "pdf", "01_expense_request.pdf")), Buffer.from("pdf-from-storage"));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("document file synchronizer materializes flattened cloud adapter records with their payload", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-cloud-materialize-flat-"));
  const folderPath = "documents/2026/09/workflow-transactions/TXN-2026-09-0001_demo";
  const client = {
    url: "https://project.supabase.co",
    serviceRoleKey: "server-secret",
    fetchImpl: async () => new Response(JSON.stringify([]), { status: 200 }),
  };
  const storageClient = { ...client, bucket: "sweet-house-files" };
  const synchronizer = createDocumentFileSynchronizer({ rootDir, client, storageClient });
  const record = {
    documentKind: "workflow_transaction",
    documentNo: "TXN-2026-09-0001",
    folderPath,
    transactionNo: "TXN-2026-09-0001",
    accountingMonth: "2026-09",
    status: "in_progress",
    ownerUserId: "user-1",
    title: "ร้านพี่หมวย",
    templateSnapshot: { templateId: "stock_no_tax_invoice_director_transfer" },
  };

  try {
    await synchronizer.materialize({ rootDir, record });
    const payload = JSON.parse(await readFile(join(rootDir, folderPath, "data", "workflow-transaction.json"), "utf8"));
    assert.equal(payload.transactionNo, record.transactionNo);
    assert.equal(payload.status, record.status);
    assert.equal(payload.title, record.title);
    assert.equal(payload.ownerUserId, "user-1", "the next save must not lose the owner");
    assert.deepEqual(payload.templateSnapshot, record.templateSnapshot);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("a file removed from a draft on another server is deleted here when the document is loaded", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-cloud-removed-"));
  const folderPath = "documents/2026/09/expense-requests/REQ-2026-09-0001_demo";
  const client = { url: "https://project.supabase.co", serviceRoleKey: "server-secret", fetchImpl: async () => new Response("[]", { status: 200 }) };
  try {
    await mkdir(join(rootDir, folderPath, "raw"), { recursive: true });
    for (const name of ["A1_receipt_001.pdf", "A1_receipt_002.pdf"]) await writeFile(join(rootDir, folderPath, "raw", name), name);
    const record = { documentKind: "expense_request", documentNo: "REQ-2026-09-0001", folderPath, removedEvidence: [{ storedName: "A1_receipt_001.pdf" }, { storedName: "../data/submission.json" }] };
    await createDocumentFileSynchronizer({ rootDir, client, storageClient: { ...client, bucket: "sweet-house-files" } }).materialize({ record });
    assert.deepEqual(await readdir(join(rootDir, folderPath, "raw")), ["A1_receipt_002.pdf"]);
    assert.deepEqual(await readdir(join(rootDir, folderPath, "data")), ["submission.json"]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("materializing a workflow transaction makes its cancellation plan match the cloud", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-cloud-cancel-plan-"));
  const folderPath = "documents/2026/09/workflow-transactions/TXN-2026-09-0001_demo";
  const target = join(rootDir, folderPath, "data", "workflow-cancellation.json");
  let rows = [{ source_key: `document_file:${folderPath}/data/workflow-cancellation.json`, object_path: "plan" }];
  const plan = { status: "cancellation_pending" };
  const client = { url: "https://project.supabase.co", serviceRoleKey: "server-secret", fetchImpl: async () => new Response(JSON.stringify(rows), { status: 200 }) };
  const synchronizer = createDocumentFileSynchronizer({ rootDir, client, storageClient: client, downloadObject: async () => Buffer.from(JSON.stringify(plan)) });
  const load = status => synchronizer.materialize({ record: { documentKind: "workflow_transaction", documentNo: "TXN-2026-09-0001", folderPath, status } });
  try {
    await load("cancellation_pending");
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")), plan);
    await load("cancelled");
    await assert.rejects(readFile(target), { code: "ENOENT" }, "a plan older than the row is not used");
    await load("cancellation_pending");
    rows = [];
    await load("in_progress");
    await assert.rejects(readFile(target), { code: "ENOENT" }, "a plan the cloud never got is not used");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("restoring a document skips files it already has, keeps the rest and reports one that fails", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-cloud-files-many-"));
  const folderPath = "documents/2026/REQ-2026-09-0100_demo";
  const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
  const names = Array.from({ length: 12 }, (_, index) => `file-${index}.png`);
  const downloads = [];
  let broken = "";
  const client = { url: "https://project.supabase.co", serviceRoleKey: "server-secret", fetchImpl: async (url) => {
    if (url.includes("/storage/v1/")) {
      const name = names.find((candidate) => url.includes(`/${candidate}`));
      downloads.push(name);
      return name === broken ? new Response("no", { status: 500 }) : new Response(name, { status: 200 });
    }
    return new Response(JSON.stringify(names.map((name) => ({ source_key: `document_file:${folderPath}/raw/${name}`, object_path: `${folderPath}/raw/${name}.${sha(name)}`, source_sha256: sha(name) }))), { status: 200 });
  } };
  const files = createDocumentFileSynchronizer({ rootDir, client, storageClient: { ...client, bucket: "sweet-house-files" } });
  const document = { documentKind: "expense_request", documentNo: "REQ-2026-09-0100", folderPath, payload: {} };
  try {
    await files.materialize({ record: document });
    assert.deepEqual([...downloads].sort(), [...names].sort());
    for (const name of names) assert.equal(await readFile(join(rootDir, folderPath, "raw", name), "utf8"), name);
    downloads.length = 0;
    await writeFile(join(rootDir, folderPath, "raw", names[3]), "changed");
    await files.materialize({ record: document });
    assert.deepEqual(downloads, [names[3]]);
    await rm(join(rootDir, folderPath, "raw", names[5]));
    broken = names[5];
    await assert.rejects(files.materialize({ record: document }), (error) => error.message.includes("file-5.png") && error.statusCode === 503 && !!error.cause);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("released documents leave this server only when Storage has every file, and come back when read", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "sweet-house-cloud-files-release-"));
  const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
  const folderOf = (no) => `documents/2027/01/requests/${no}_demo`;
  const stored = {}; // by document: file name -> content
  const client = { url: "https://project.supabase.co", serviceRoleKey: "server-secret", fetchImpl: async (url) => {
    const no = Object.keys(stored).find((candidate) => decodeURIComponent(url).includes(candidate));
    if (url.includes("/storage/v1/")) return new Response(Object.entries(stored[no]).find(([name]) => url.includes(`/${name}.`))[1], { status: 200 });
    return new Response(JSON.stringify(Object.entries(stored[no] || {}).map(([name, body]) => ({
      source_key: `document_file:${folderOf(no)}/raw/${name}`, object_path: `${folderOf(no)}/raw/${name}.${sha(body)}`, source_sha256: sha(body) }))), { status: 200 });
  } };
  const files = createDocumentFileSynchronizer({ rootDir, client, storageClient: { ...client, bucket: "sweet-house-files" } });
  const record = (no, transactionNo) => ({ documentKind: "expense_request", documentNo: no, folderPath: folderOf(no), payload: { requestNo: no, transactionNo } });
  const here = async () => (await readdir(join(rootDir, "documents/2027/01/requests")).catch(() => [])).map((name) => name.slice(0, 5)).sort();
  try {
    assert.deepEqual(await files.release(), [], "an empty server has nothing to release");
    for (const no of ["REQ-1", "REQ-2", "REQ-3", "REQ-4"]) {
      stored[no] = { "bill.png": `bill of ${no}`, "slip.png": `slip of ${no}` };
      await files.materialize({ record: record(no, no.replace("REQ", "TXN")) });
    }
    assert.deepEqual(await files.release({ above: 1024 * 1024 }), [], "a small amount stays");
    await writeFile(join(rootDir, folderOf("REQ-3"), "raw", "new.png"), "not in Storage yet");
    await writeFile(join(rootDir, folderOf("REQ-4"), "raw", "slip.png"), "changed here");
    assert.deepEqual(await files.release({ keep: "TXN-2", above: 1 }), ["expense_request:REQ-1"]);
    assert.deepEqual(await here(), ["REQ-2", "REQ-3", "REQ-4"]);
    assert.equal(await readFile(join(rootDir, folderOf("REQ-3"), "raw", "new.png"), "utf8"), "not in Storage yet");
    await files.materialize({ record: record("REQ-1", "TXN-1") });
    assert.equal(await readFile(join(rootDir, folderOf("REQ-1"), "raw", "slip.png"), "utf8"), "slip of REQ-1");
    delete stored["REQ-1"];
    assert.deepEqual(await files.release(), ["expense_request:REQ-2"], "a document that Storage does not know stays");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
