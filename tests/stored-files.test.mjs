import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { fakeGoogle } from "../mcp/google.fixture.mjs";
import drive from "../forms/google-drive.logic.js";
import stored from "../forms/stored-files.logic.js";
import { createDocumentFileSynchronizer } from "../forms/supabase-document-files.logic.js";

const python = process.env.SWEET_HOUSE_PYTHON || "python3";
const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
const folderPath = "documents/2027/01/requests/REQ-2027-01-0001_demo";

// Noise does not compress, so each picture is large enough to leave the disk.
function photos(folder, names, size = 1700) {
  execFileSync(python, ["-c", `
import os, sys
from PIL import Image
size = int(sys.argv[2])
for name in sys.argv[3:]: Image.frombytes("RGB", (size, size), os.urandom(size * size * 3)).save(f"{sys.argv[1]}/{name}", quality=60)
`, folder, String(size), ...names]);
}
const sizeOf = (file) => JSON.parse(execFileSync(python, ["-c", "import sys, json; from PIL import Image; print(json.dumps(Image.open(sys.argv[1]).size))", file], { encoding: "utf8" }));

// Storage in memory behind the real synchronizer, and a server root with one document folder.
async function server(t, objects = new Map()) {
  const rootDir = await mkdtemp(join(tmpdir(), "stored-files-"));
  const raw = join(rootDir, folderPath, "raw");
  await mkdir(raw, { recursive: true });
  const uploads = [];
  const state = { manifest: [], down: false };
  const client = { url: "https://project.supabase.co", serviceRoleKey: "server-secret", fetchImpl: async (url, options = {}) => {
    if (url.includes("commit_document_file_manifest")) { state.manifest = JSON.parse(options.body).p_files; return new Response("true"); }
    if (url.includes("/storage/v1/")) return new Response(objects.get(decodeURIComponent(url.split("/sweet-house-files/")[1])));
    if (url.includes("/document_files")) return new Response(JSON.stringify(state.manifest));
    return new Response("{}");
  } };
  const files = createDocumentFileSynchronizer({ rootDir, client, storageClient: { ...client, bucket: "sweet-house-files" }, standIns: true,
    uploadObject: async (_, { objectPath, body }) => { uploads.push(objectPath); objects.set(objectPath, Buffer.from(body.arrayBuffer ? await body.arrayBuffer() : body)); } });
  stored.useStorage({ python: () => python, store: files.store,
    download: async (objectPath, range) => {
      if (state.down) throw new Error("storage is down");
      return objects.get(objectPath).subarray(range?.start ?? 0, range?.end);
    } });
  t.after(async () => { stored.useStorage(null); await rm(rootDir, { recursive: true, force: true }); });
  return { rootDir, raw, objects, uploads, files, state };
}
const settle = ({ rootDir }, ...names) => stored.withPageCopies(async (copy) => { for (const file of names) await stored.settlePhoto(rootDir, file, copy); });
const all = async (parts) => { const list = []; for await (const part of parts) list.push(part); return Buffer.concat(list); };

test("a photo leaves the disk only after Storage has it byte for byte, and comes back unchanged", async (t) => {
  const s = await server(t);
  photos(s.raw, ["A1_receipt_001.jpg"], 3600);
  const file = join(s.raw, "A1_receipt_001.jpg");
  const original = await readFile(file);
  assert.ok(original.length > 4 * 1024 * 1024, "longer than one part of a download");
  await settle(s, file);
  assert.deepEqual([...s.objects].map(([name, body]) => [name, sha(body)]), [[`${folderPath}/raw/A1_receipt_001.jpg.${sha(original)}`, sha(original)]]);

  // In its place: same name and size, hardly any disk, and nobody can take it for the photo.
  const info = await stat(file);
  assert.equal(info.size, original.length);
  assert.ok(info.blocks * 512 < 100_000, `${info.blocks * 512} bytes on disk`);
  if (process.getuid?.() !== 0) await assert.rejects(readFile(file), { code: "EACCES" });
  assert.ok(Math.max(...sizeOf(stored.pageCopyOf(file))) < 3600, "the PDF gets a smaller copy");

  assert.ok((await stored.originalBytes(file)).equals(original));
  assert.ok((await all(stored.chunks(file))).equals(original));
  assert.ok((await stored.originalPart(file, 100, 5000)).equals(original.subarray(100, 5000)));
  assert.deepEqual(await stored.fileDigest(file), { sha256: sha(original), size: original.length });
  const copy = join(s.raw, "copy.jpg");
  await stored.shareFile(file, copy);
  assert.ok((await stored.originalBytes(copy)).equals(original));
  await stored.fetchBack(file);
  assert.ok((await readFile(file)).equals(original));
});

test("an original that is missing, cut short or changed in Storage is refused and never used", async (t) => {
  const s = await server(t);
  photos(s.raw, ["A1_receipt_001.jpg"]);
  const file = join(s.raw, "A1_receipt_001.jpg");
  const original = await readFile(file);
  await settle(s, file);
  const [[name]] = s.objects;
  const copy = stored.pageCopyOf(file);
  const wrong = Buffer.from(original);
  wrong[1000] ^= 255;
  for (const [body, down, code] of [[wrong, false, "STORAGE_VERIFY_FAILED"], [original.subarray(0, -1), false, "STORAGE_VERIFY_FAILED"], [original, true, undefined]]) {
    s.objects.set(name, body);
    s.state.down = down;
    await rm(copy, { force: true });
    const before = await readdir(join(s.rootDir, folderPath));
    for (const use of [() => stored.originalBytes(file), () => all(stored.chunks(file)), () => stored.fetchBack(file), () => stored.readyForPdf(s.raw)]) {
      await assert.rejects(use(), (error) => error.statusCode === 503 && error.code === code && error.message.includes("A1_receipt_001.jpg"));
    }
    assert.ok(await stored.storedAt(file), "still marked as not being here");
    assert.deepEqual(await readdir(join(s.rootDir, folderPath)), before, "nothing half-done is left");
  }
  s.objects.set(name, original);
  s.state.down = false;
  await stored.readyForPdf(s.raw);
  assert.ok(sizeOf(copy)[0]);
});

test("a photo stays when it cannot be stored or drawn, and a small or other file always stays", async (t) => {
  const s = await server(t);
  photos(s.raw, ["A1_receipt_001.jpg"]);
  photos(s.raw, ["A1_receipt_002.jpg"], 60);
  await writeFile(join(s.raw, "A5_photo_001.jpg"), crypto.randomBytes(400_000));
  await writeFile(join(s.raw, "A2_invoice_001.pdf"), crypto.randomBytes(400_000));
  const names = await readdir(s.raw);
  const before = await Promise.all(names.map((name) => readFile(join(s.raw, name))));
  await settle(s, ...names.filter((name) => name !== "A1_receipt_001.jpg").map((name) => join(s.raw, name)));
  assert.equal(s.uploads.length, 0);
  stored.useStorage({ python: () => python, store: async () => { throw new Error("storage is down"); } });
  await assert.rejects(settle(s, join(s.raw, "A1_receipt_001.jpg")), /storage is down/);
  for (const [i, name] of names.entries()) assert.ok((await readFile(join(s.raw, name))).equals(before[i]), name);
});

test("a set's photos are not sent to Storage twice, follow a new name, and are made ready again on a fresh server", async (t) => {
  const s = await server(t);
  await mkdir(join(s.rootDir, folderPath, "data"));
  const payload = { requestNo: "REQ-2027-01-0001", folderPath, expenseSet: { setId: "s" } };
  const write = (root) => writeFile(join(root, folderPath, "data", "submission.json"), JSON.stringify(payload));
  await write(s.rootDir);
  photos(s.raw, ["A1_receipt_001.jpg", "A1_receipt_002.jpg"]);
  const originals = await Promise.all(["A1_receipt_001.jpg", "A1_receipt_002.jpg"].map((name) => readFile(join(s.raw, name))));
  await settle(s, join(s.raw, "A1_receipt_001.jpg"));
  const sync = () => s.files.sync({ documentKind: "expense_request", documentNo: payload.requestNo, folderPath, sourceHash: "x" });
  await sync();
  assert.equal(s.uploads.filter((name) => name.includes("/raw/")).length, 2, "each original once");
  assert.ok(s.state.manifest.every((file) => !file.object_path.includes("page-copies")), "page copies stay out of Storage");
  for (const name of ["A1_receipt_001.jpg", "A1_receipt_002.jpg"]) assert.ok(await stored.storedAt(join(s.raw, name)), name);

  // The bills change places: the files swap names and Storage gets the right content under each.
  await rename(join(s.raw, "A1_receipt_001.jpg"), join(s.raw, "x.jpg"));
  await rename(join(s.raw, "A1_receipt_002.jpg"), join(s.raw, "A1_receipt_001.jpg"));
  await rename(join(s.raw, "x.jpg"), join(s.raw, "A1_receipt_002.jpg"));
  await sync();
  const listed = Object.fromEntries(s.state.manifest.filter((file) => file.object_path.includes("/raw/")).map((file) => [file.object_path.split("/").at(-1).slice(0, 18), sha(s.objects.get(file.object_path))]));
  assert.deepEqual(listed, { "A1_receipt_001.jpg": sha(originals[1]), "A1_receipt_002.jpg": sha(originals[0]) });

  const fresh = await server(t, s.objects);
  fresh.state.manifest = s.state.manifest;
  await fresh.files.materialize({ record: { documentKind: "expense_request", documentNo: payload.requestNo, folderPath, payload } });
  const first = join(fresh.raw, "A1_receipt_001.jpg");
  assert.ok(await stored.storedAt(first));
  assert.ok((await stored.originalBytes(first)).equals(originals[1]));
  await stored.readyForPdf(fresh.raw);
  assert.ok(sizeOf(stored.pageCopyOf(first))[0]);
});

test("documents that are not in a monthly set keep every file on the server", async (t) => {
  const s = await server(t);
  await mkdir(join(s.rootDir, folderPath, "data"));
  await writeFile(join(s.rootDir, folderPath, "data", "submission.json"), JSON.stringify({ requestNo: "REQ-2027-01-0001", folderPath }));
  photos(s.raw, ["A1_receipt_001.jpg"]);
  const original = await readFile(join(s.raw, "A1_receipt_001.jpg"));
  await s.files.sync({ documentKind: "expense_request", documentNo: "REQ-2027-01-0001", folderPath, sourceHash: "x" });
  assert.ok((await readFile(join(s.raw, "A1_receipt_001.jpg"))).equals(original));
});

test("files too large for one packet or for Storage are refused with what to do, before anything is sent", async (t) => {
  const s = await server(t);
  const MB = 1024 * 1024;
  const names = ["A1_receipt_001.pdf", "A1_receipt_002.pdf", "A1_receipt_003.jpg"];
  photos(s.raw, names.slice(2), 3600);
  assert.ok((await stat(join(s.raw, names[2]))).size > 4 * MB);
  await writeFile(join(s.raw, names[0]), "");
  await truncate(join(s.raw, names[0]), 17 * MB);
  await writeFile(join(s.raw, names[1]), "");
  await truncate(join(s.raw, names[1]), 27 * MB);
  await settle(s, join(s.raw, names[2]));
  // A photo counts as its page copy: its original would be over the limit.
  await stored.assertPacketFits(s.raw, names);
  await truncate(join(s.raw, names[1]), 31 * MB);
  await assert.rejects(stored.assertPacketFits(s.raw, names), (error) => error.statusCode === 413 && /ประมาณ \d+ MB.*เกิน 48 MB.*expense_set_remove/.test(error.message));

  const sync = () => s.files.sync({ documentKind: "payment_voucher", documentNo: "PV-1", folderPath, sourceHash: "x" });
  const before = s.uploads.length;
  await truncate(join(s.raw, names[1]), 50 * MB + 1);
  await assert.rejects(sync(), (error) => error.statusCode === 413 && /A1_receipt_002\.pdf ใหญ่ 51 MB เกิน 50 MB/.test(error.message));
  assert.equal(s.uploads.length, before, "no file of the document was sent");
  // Without Storage there is no such limit.
  stored.useStorage(null);
  await stored.assertPacketFits(s.raw, names);
});

test("memory of files that were read is free before a PDF is drawn", async () => {
  const before = process.memoryUsage().arrayBuffers;
  (() => { for (let n = 0; n < 8; n++) new Uint8Array(4 * 1024 * 1024).fill(1); })();
  stored.returnMemory();
  // Another thread gives the memory back, which takes a moment.
  const kept = () => process.memoryUsage().arrayBuffers - before;
  for (let n = 0; n < 100 && kept() >= 4 * 1024 * 1024; n++) await new Promise((done) => setTimeout(done, 20));
  assert.ok(kept() < 4 * 1024 * 1024);
});

test("a large file reaches Drive byte for byte without being read whole, and a wrong one never does", async (t) => {
  const s = await server(t);
  const google = await fakeGoogle(t);
  await google.connect(s.rootDir);
  const before = Object.fromEntries(Object.keys(google.env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, google.env);
  t.after(() => { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  photos(s.raw, ["A1_receipt_001.jpg"], 3600);
  const photo = join(s.raw, "A1_receipt_001.jpg");
  const packet = join(s.rootDir, folderPath, "packet.pdf");
  await writeFile(packet, crypto.randomBytes(9 * 1024 * 1024));
  const originals = [await readFile(photo), await readFile(packet)].map(sha).sort();
  await settle(s, photo);
  assert.ok(await stored.storedAt(photo));
  const bodies = [];
  const send = (drivePath) => drive.uploadFilesToGoogleDrive({ rootDir: s.rootDir, drivePath,
    files: [photo, packet].map((absolutePath) => ({ absolutePath, relativePath: absolutePath.split("/").at(-1) })),
    fetchImpl: (url, options) => { if (options?.method === "PUT") bodies.push(Buffer.isBuffer(options.body)); return fetch(url, options); } });
  await send("2027/01/test");
  assert.deepEqual(bodies, [false, false]);
  assert.deepEqual(google.files().map((file) => sha(file.content)).sort(), originals);

  const [[name, content]] = [...s.objects];
  s.objects.set(name, Buffer.concat([content.subarray(0, -1), Buffer.from([content.at(-1) ^ 1])]));
  await assert.rejects(send("2027/01/other"));
  assert.equal(google.files().filter((file) => file.path.endsWith(".jpg")).length, 1);
});
