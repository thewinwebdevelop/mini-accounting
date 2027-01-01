"use strict";
// The disk of a Cloud Run server is its memory (512 MiB for everything), and the photos of
// one monthly set are close to 400 MB. A file that is safe in Storage therefore leaves the disk
// and a stand-in keeps its place: same name, same size, no content. The original in Storage is
// never changed. A stand-in cannot be opened by anyone (mode 000), so code that does not know
// about it fails with EACCES instead of using a file without content.
//
// PDFs are drawn from page copies: every photo in the size a printed page needs, in the folder
// `page-copies` of its document. They are never stored in Supabase or sent to Drive.
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createReadStream } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createInterface } = require("node:readline");
const v8 = require("node:v8");
const { runInNewContext } = require("node:vm");

const SMALLEST = 256 * 1024; // smaller files are not worth a download later
const CHUNK = 4 * 1024 * 1024;
const STORAGE_MAX = 50 * 1024 * 1024; // the bucket takes no larger file
const PACKET_ROOM = 2 * 1024 * 1024; // the forms, the checklist and the transfer slip of a packet
const PAGE_COPIES = "page-copies";
const PHOTO = /\.(jpe?g|png|webp)$/i;
const STAND_IN = "STAND-IN: the original is in Storage\n";

// This server's memory holds both the disk and this list, so they live equally long. A stand-in
// that is not in the list counts as missing and is made again from the document's file list.
const standIns = new Map();
let storage = null;
const unlessMissing = (error) => { if (error.code !== "ENOENT") throw error; };

// `store(root, file)` puts a file in Storage and returns {sha256, size, objectPath}.
// `download(objectPath, range?)` reads it back.
function useStorage(value) { storage = value; }
const active = () => Boolean(storage);

// Files that were read stay in Node's memory until it cleans up, and it does not know that a
// Python process is about to need that memory.
let collect;
function returnMemory() {
  if (!collect) {
    v8.setFlagsFromString("--expose-gc");
    collect = runInNewContext("gc");
  }
  collect();
}

async function storedAt(file) {
  const info = await fs.stat(file).catch(unlessMissing);
  if (!info || info.mode & 0o777) return null;
  const known = standIns.get(`${info.dev}:${info.ino}`);
  return known?.size === info.size ? known : null;
}

const documentFolder = (file) => path.dirname(path.dirname(file));
const pageCopyOf = (file) => path.join(documentFolder(file), PAGE_COPIES, `${path.basename(file)}.jpg`);
const isRawPhoto = (file) => path.basename(path.dirname(file)) === "raw" && PHOTO.test(file);

// Renaming over the old file leaves other links to it as they are.
async function replaceWith(file, write) {
  const temporary = path.join(path.dirname(path.dirname(file)), `.${crypto.randomUUID()}.tmp`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await write(temporary);
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function standIn(file, { sha256, size, objectPath }) {
  await replaceWith(file, async (temporary) => {
    await fs.writeFile(temporary, STAND_IN);
    await fs.truncate(temporary, size);
    await fs.chmod(temporary, 0);
    const info = await fs.stat(temporary);
    standIns.set(`${info.dev}:${info.ino}`, { sha256, size, objectPath });
  });
}

async function* chunks(file) {
  const known = await storedAt(file);
  if (!known) return yield* createReadStream(file, { highWaterMark: CHUNK });
  const hash = crypto.createHash("sha256");
  for (let start = 0; start < known.size; start += CHUNK) {
    const part = await fromStorage(file, known, { start, end: Math.min(start + CHUNK, known.size) });
    hash.update(part);
    // Checked before the last part goes out, so nobody ever gets the whole of a wrong file.
    if (start + CHUNK >= known.size && hash.digest("hex") !== known.sha256) throw wrongContent(file);
    yield part;
  }
}

const wrongContent = (file) => Object.assign(new Error(`ไฟล์ ${path.basename(file)} จากที่เก็บไฟล์ไม่ตรงกับต้นฉบับ`), { code: "STORAGE_VERIFY_FAILED", statusCode: 503 });
async function fromStorage(file, known, range) {
  const bytes = Buffer.from(await Promise.resolve(storage.download(known.objectPath, range)).catch((cause) => {
    throw Object.assign(new Error(`ดึงไฟล์ ${path.basename(file)} จากที่เก็บไฟล์ไม่สำเร็จ`), { code: cause?.code, statusCode: 503, cause });
  }));
  if (bytes.length !== (range ? range.end - range.start : known.size)) throw wrongContent(file);
  return bytes;
}

// The original, wherever it is.
async function originalBytes(file) {
  const known = await storedAt(file);
  if (!known) return fs.readFile(file);
  const bytes = await fromStorage(file, known);
  if (crypto.createHash("sha256").update(bytes).digest("hex") !== known.sha256) throw wrongContent(file);
  return bytes;
}

async function originalPart(file, start, end) {
  const known = await storedAt(file);
  if (known) return fromStorage(file, known, { start, end: Math.min(end, known.size) });
  const handle = await fs.open(file);
  try {
    const part = Buffer.alloc(Math.min(end, (await handle.stat()).size) - start);
    await handle.read(part, 0, part.length, start);
    return part;
  } finally {
    await handle.close();
  }
}

async function fileDigest(file) {
  const known = await storedAt(file);
  if (known) return { sha256: known.sha256, size: known.size };
  const hash = crypto.createHash("sha256");
  let size = 0;
  for await (const part of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    hash.update(part);
    size += part.length;
  }
  return { sha256: hash.digest("hex"), size };
}

// Puts the original back in place of its stand-in.
async function fetchBack(file) {
  if (!await storedAt(file)) return;
  const bytes = await originalBytes(file);
  await replaceWith(file, (temporary) => fs.writeFile(temporary, bytes));
}

// A copy that shares the content where the disk can. A stand-in stays a stand-in.
async function shareFile(source, target) {
  await fs.link(source, target).catch(async (error) => {
    if (error.code === "EEXIST") throw error;
    const known = await storedAt(source);
    if (known) await standIn(target, known);
    else await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  });
}

// One Python process makes all page copies, one photo after the other.
async function withPageCopies(work) {
  let child;
  let answers;
  let problem = "";
  async function copy(source, target) {
    if (!child) {
      child = spawn(storage.python(), [path.join(__dirname, "..", "scripts", "page_copies.py")], { stdio: ["pipe", "pipe", "pipe"] });
      child.on("error", (error) => { problem = error.message; });
      child.stdin.on("error", () => {});
      child.stderr.on("data", (text) => { problem = `${problem}${text}`.slice(-2000); });
      answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    child.stdin.write(`${JSON.stringify({ source, target })}\n`);
    const { value, done } = await answers.next();
    if (done) throw new Error(`ย่อรูปสำหรับ PDF ไม่สำเร็จ: ${problem}`);
    return JSON.parse(value).made;
  }
  try {
    return await work(copy);
  } finally {
    if (child?.pid) {
      const closed = child.exitCode === null && child.signalCode === null ? once(child, "close") : null;
      child.stdin.end();
      await closed;
    }
  }
}

// A photo whose page copy exists leaves the disk as soon as it is in Storage. A photo that
// cannot be opened stays, so the PDF names the problem as it always did.
async function settlePhoto(root, file, copy) {
  if (!storage || !isRawPhoto(file)) return;
  await fs.rm(pageCopyOf(file), { force: true });
  if ((await fs.stat(file)).size < SMALLEST || !await copy(file, pageCopyOf(file))) return;
  await standIn(file, await storage.store(root, file));
}

// What the PDFs need from the files of a document: a page copy of each photo that is not here.
async function readyForPdf(rawDir, names) {
  if (!storage) return;
  const files = (names || await fs.readdir(rawDir).catch((error) => unlessMissing(error) || [])).map((name) => path.join(rawDir, name));
  await withPageCopies(async (copy) => {
    for (const file of files) {
      const known = await storedAt(file);
      if (!known || await fs.stat(pageCopyOf(file)).catch(unlessMissing)) continue;
      const original = path.join(documentFolder(file), `.${crypto.randomUUID()}${path.extname(file)}`);
      try {
        await fs.writeFile(original, await originalBytes(file));
        if (!await copy(original, pageCopyOf(file))) await fs.rename(original, file);
      } finally {
        await fs.rm(original, { force: true });
      }
    }
  });
}

// The packet of a set holds every file of it and is made after the money was sent. A set whose
// packet Storage would refuse must therefore stop before it is sent for approval.
async function assertPacketFits(rawDir, names) {
  if (!storage) return;
  await readyForPdf(rawDir, names);
  let size = 0;
  for (const file of names.map((name) => path.join(rawDir, name))) size += (await fs.stat(pageCopyOf(file)).catch(unlessMissing) || await fs.stat(file)).size;
  if (size <= STORAGE_MAX - PACKET_ROOM) return;
  const mb = (bytes) => Math.ceil(bytes / 1024 / 1024);
  throw Object.assign(new Error(`หลักฐานของชุดนี้รวมกันประมาณ ${mb(size)} MB ใน PDF เกิน ${mb(STORAGE_MAX - PACKET_ROOM)} MB ที่ PDF ชุดรวมหนึ่งไฟล์เก็บได้ ยังไม่ได้ส่งขออนุมัติ ให้นำบางบิลออกจากชุดด้วย expense_set_remove แล้วใส่ในอีกชุด`), { statusCode: 413 });
}

module.exports = { PAGE_COPIES, PHOTO, SMALLEST, STORAGE_MAX, active, assertPacketFits, chunks, fetchBack, fileDigest, originalBytes, originalPart, pageCopyOf, readyForPdf, replaceWith, returnMemory, settlePhoto, shareFile, standIn, storedAt, useStorage, withPageCopies };
