const { mkdir, readdir, readFile, stat, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { chunks, originalBytes } = require("./stored-files.logic.js");
const { isCloudRunEnvironment } = require("./cloud-run.logic.js");
const { createSupabaseAdminClient, supabaseRequest } = require("./supabase.logic.js");

async function readCloudCredential(key) {
  const rows = await supabaseRequest(createSupabaseAdminClient(), `/rest/v1/integration_credentials?credential_key=eq.${encodeURIComponent(key)}&select=payload&limit=1`);
  return rows?.[0]?.payload || null;
}
async function saveCredential(rootDir, kind, data) {
  if (isCloudRunEnvironment()) {
    await supabaseRequest(createSupabaseAdminClient(), "/rest/v1/integration_credentials?on_conflict=credential_key", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: { credential_key: `google-drive-${kind}`, payload: data, updated_at: new Date().toISOString() },
    });
    return;
  }
  await writeJson(kind === "config" ? getConfigPath(rootDir) : getTokenPath(rootDir), data);
}

const driveFolderMimeType = "application/vnd.google-apps.folder";
const driveScopes = [
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/spreadsheets",
];
const driveScope = driveScopes.join(" ");
const defaultDriveBasePath = "หจก.สวีทเฮาส์ เดซี่/เอกสารบัญชี";
function googleApiBaseUrl() { return String(process.env.GOOGLE_API_BASE_URL || "https://www.googleapis.com").replace(/\/$/, ""); }
function googleOAuthTokenUrl() { return process.env.GOOGLE_OAUTH_TOKEN_URL || "https://oauth2.googleapis.com/token"; }

function getConfigDir(rootDir) {
  return path.join(rootDir, "config");
}

function getConfigPath(rootDir) {
  return path.join(getConfigDir(rootDir), "google-drive-config.json");
}

function getTokenPath(rootDir) {
  return path.join(getConfigDir(rootDir), "google-drive-token.json");
}

async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function readJsonFromEnvironment(name) {
  const raw = String(process.env[name] || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeJson(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function normalizeDrivePath(value = "") {
  return String(value).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

// A text that is safe as one name on Drive.
function sanitizeDriveName(value, fallback = "เอกสาร") {
  const sanitized = String(value || fallback)
    .replace(/[\\/\u0000-\u001f\u007f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  return sanitized || fallback;
}

function splitDrivePath(value = "") {
  return normalizeDrivePath(value).split("/").map((part) => part.trim()).filter(Boolean);
}

function escapeDriveQueryValue(value = "") {
  return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return {
    ".csv": "text/csv",
    ".html": "text/html",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".json": "application/json",
    ".md": "text/markdown",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".txt": "text/plain",
  }[ext] || "application/octet-stream";
}

async function saveGoogleDriveConfig({ rootDir, clientId, clientSecret, driveBasePath = defaultDriveBasePath }) {
  if (!String(clientId || "").trim()) throw new Error("Missing Google OAuth Client ID");
  const existingConfig = await getGoogleDriveConfig(rootDir);
  const savedClientSecret = String(clientSecret || "").trim() || existingConfig?.clientSecret || "";
  if (!savedClientSecret) throw new Error("Missing Google OAuth Client Secret");

  const config = {
    clientId: String(clientId).trim(),
    clientSecret: savedClientSecret,
    driveBasePath: normalizeDrivePath(driveBasePath) || defaultDriveBasePath,
    updatedAt: new Date().toISOString(),
  };
  await saveCredential(rootDir, "config", config);
  const token = await getGoogleDriveToken(rootDir);

  return {
    configured: true,
    authenticated: Boolean(token?.refresh_token),
    clientId: config.clientId,
    clientSecretSaved: true,
    driveBasePath: config.driveBasePath,
  };
}

async function getGoogleDriveConfig(rootDir) {
  return (isCloudRunEnvironment() ? await readCloudCredential("google-drive-config") : await readJsonIfExists(getConfigPath(rootDir))) || readJsonFromEnvironment("GOOGLE_DRIVE_CONFIG_JSON");
}

async function getGoogleDriveToken(rootDir) {
  return (isCloudRunEnvironment() ? await readCloudCredential("google-drive-token") : await readJsonIfExists(getTokenPath(rootDir))) || readJsonFromEnvironment("GOOGLE_DRIVE_TOKEN_JSON");
}

async function getGoogleDriveStatus(rootDir) {
  const config = await getGoogleDriveConfig(rootDir);
  const token = await getGoogleDriveToken(rootDir);

  return {
    configured: Boolean(config?.clientId && config?.clientSecret),
    authenticated: Boolean(token?.refresh_token),
    clientId: config?.clientId || "",
    clientSecretSaved: Boolean(config?.clientSecret),
    driveBasePath: config?.driveBasePath || defaultDriveBasePath,
    scope: token?.scope || "",
    tokenExpiresAt: token?.expiresAt || 0,
  };
}

async function buildGoogleOAuthUrl({ rootDir, redirectUri, state = "" }) {
  const config = await getGoogleDriveConfig(rootDir);
  if (!config?.clientId || !config?.clientSecret) {
    throw new Error("Google Drive is not configured");
  }

  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", driveScope);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  if (state) url.searchParams.set("state", state);
  return url.toString();
}

async function fetchJson(fetchImpl, url, options) {
  const response = await fetchImpl(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorCode = typeof data.error === "string" ? data.error : data.error?.message;
    const errorDescription = data.error_description || data.error?.error_description;
    const detail = [errorCode, errorDescription].filter(Boolean).join(": ");
    throw new Error(detail || `Google API request failed: ${response.status}`);
  }
  return data;
}

async function exchangeGoogleOAuthCode({
  rootDir,
  code,
  redirectUri,
  fetchImpl = fetch,
  nowMs = () => Date.now(),
}) {
  if (!code) throw new Error("Missing Google OAuth code");
  const config = await getGoogleDriveConfig(rootDir);
  if (!config?.clientId || !config?.clientSecret) {
    throw new Error("Google Drive is not configured");
  }

  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
  });
  const token = await fetchJson(fetchImpl, googleOAuthTokenUrl(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const savedToken = {
    ...token,
    expiresAt: nowMs() + Number(token.expires_in || 0) * 1000,
    updatedAt: new Date().toISOString(),
  };
  await saveCredential(rootDir, "token", savedToken);

  return {
    authenticated: true,
    expiresAt: savedToken.expiresAt,
    scope: savedToken.scope || driveScope,
  };
}

async function getValidAccessToken({ rootDir, fetchImpl = fetch, nowMs = () => Date.now() }) {
  const config = await getGoogleDriveConfig(rootDir);
  const token = await getGoogleDriveToken(rootDir);
  if (!config?.clientId || !config?.clientSecret) {
    throw new Error("Google Drive is not configured");
  }
  if (!token?.refresh_token) {
    throw new Error("Google Drive is not authenticated. Open /google-drive and login first.");
  }
  if (token.access_token && Number(token.expiresAt || 0) > nowMs() + 60_000) {
    return token.access_token;
  }

  const refreshed = await fetchJson(fetchImpl, googleOAuthTokenUrl(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: "refresh_token",
      refresh_token: token.refresh_token,
    }),
  });
  const savedToken = {
    ...token,
    ...refreshed,
    refresh_token: refreshed.refresh_token || token.refresh_token,
    expiresAt: nowMs() + Number(refreshed.expires_in || 0) * 1000,
    updatedAt: new Date().toISOString(),
  };
  await saveCredential(rootDir, "token", savedToken);
  return savedToken.access_token;
}

async function driveFetchJson({ accessToken, fetchImpl = fetch, url, options = {} }) {
  const headers = {
    authorization: `Bearer ${accessToken}`,
    ...(options.headers || {}),
  };
  return fetchJson(fetchImpl, url, { ...options, headers });
}

async function findDriveFolder({ accessToken, fetchImpl, name, parentId }) {
  const query = [
    `'${escapeDriveQueryValue(parentId)}' in parents`,
    `name = '${escapeDriveQueryValue(name)}'`,
    `mimeType = '${driveFolderMimeType}'`,
    "trashed = false",
  ].join(" and ");
  const url = new URL(`${googleApiBaseUrl()}/drive/v3/files`);
  url.searchParams.set("q", query);
  url.searchParams.set("fields", "files(id,name,webViewLink)");
  url.searchParams.set("pageSize", "1");
  const data = await driveFetchJson({ accessToken, fetchImpl, url: url.toString() });
  return data.files?.[0] || null;
}

async function findDriveFile({ accessToken, fetchImpl, name, parentId }) {
  const query = [
    `'${escapeDriveQueryValue(parentId)}' in parents`,
    `name = '${escapeDriveQueryValue(name)}'`,
    `mimeType != '${driveFolderMimeType}'`,
    "trashed = false",
  ].join(" and ");
  const url = new URL(`${googleApiBaseUrl()}/drive/v3/files`);
  url.searchParams.set("q", query);
  url.searchParams.set("fields", "files(id,name,webViewLink)");
  url.searchParams.set("pageSize", "1");
  const data = await driveFetchJson({ accessToken, fetchImpl, url: url.toString() });
  return data.files?.[0] || null;
}

async function createDriveFolder({ accessToken, fetchImpl, name, parentId }) {
  return driveFetchJson({
    accessToken,
    fetchImpl,
    url: `${googleApiBaseUrl()}/drive/v3/files`,
    options: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name,
        mimeType: driveFolderMimeType,
        parents: [parentId],
      }),
    },
  });
}

async function ensureDrivePath({ accessToken, fetchImpl = fetch, pathParts, startParentId = "root" }) {
  let parentId = startParentId;
  let folder = null;

  for (const name of pathParts) {
    folder = await findDriveFolder({ accessToken, fetchImpl, name, parentId });
    if (!folder) {
      folder = await createDriveFolder({ accessToken, fetchImpl, name, parentId });
    }
    parentId = folder.id;
  }

  return folder || { id: startParentId, webViewLink: "https://drive.google.com/drive/my-drive" };
}

async function collectFiles(dir, baseDir = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const absolutePath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(absolutePath, baseDir));
      continue;
    }
    if (!entry.isFile()) continue;
    files.push({
      absolutePath,
      relativePath: path.relative(baseDir, absolutePath),
      name: entry.name,
    });
  }

  return files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function normalizeManifestRelativePath(value) {
  const normalized = normalizeDrivePath(value);
  const parts = normalized.split("/").filter(Boolean);
  if (!parts.length || parts.some((part) => part === "." || part === ".." || /[\u0000-\u001f\u007f]/.test(part))) {
    throw new Error("Invalid Google Drive manifest path");
  }
  return parts.join("/");
}

function assertManifestFileInsideRoot(rootDir, absolutePath) {
  const root = path.resolve(rootDir);
  const file = path.resolve(absolutePath);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Google Drive manifest file is outside the application root");
  }
  return file;
}

// The full number of a requester's account stays in the system. Drive gets the last 4 digits.
async function withoutAccountNo(file) {
  const content = await originalBytes(file);
  if (!content.includes('"requesterAccount"')) return content;
  const record = JSON.parse(content);
  if (record.requesterAccount) delete record.requesterAccount.accountNo;
  return Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
}

// Four packets of 45 MB at the same time do not fit in the memory of a Cloud Run server, so a
// large file is read while it is sent. A file that turns out wrong breaks off its own upload.
const READ_WHILE_SENT = 2 * 1024 * 1024;
async function driveContent(file) {
  const body = file.name?.endsWith(".json") ? await withoutAccountNo(file.absolutePath) : null;
  if (body) return { size: body.length, request: { body } };
  const { size } = await stat(file.absolutePath);
  if (size > READ_WHILE_SENT) return { size, request: { body: chunks(file.absolutePath), duplex: "half" } };
  const bytes = await originalBytes(file.absolutePath);
  return { size: bytes.length, request: { body: bytes } };
}

async function uploadFileToDrive({ accessToken, fetchImpl = fetch, file, parentId, fileId = "" }) {
  const { size, request } = await driveContent(file);
  const mimeType = getMimeType(file.absolutePath);
  const endpoint = fileId
    ? `${googleApiBaseUrl()}/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=resumable&fields=id,name,webViewLink`
    : `${googleApiBaseUrl()}/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink`;
  const session = await fetchImpl(endpoint, {
    method: fileId ? "PATCH" : "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": mimeType,
      "x-upload-content-length": String(size),
    },
    body: JSON.stringify({
      name: file.name,
      ...(fileId ? {} : { parents: [parentId] }),
    }),
  });
  if (!session.ok) {
    const error = typeof session.text === "function" ? await session.text().catch(() => "") : "";
    throw new Error(error || `Cannot create Drive upload session: ${session.status}`);
  }
  const uploadUrl = session.headers?.get("location");
  if (!uploadUrl) throw new Error("Google Drive did not return an upload URL");

  const upload = await fetchImpl(uploadUrl, {
    method: "PUT",
    headers: {
      "content-type": mimeType,
      "content-length": String(size),
    },
    ...request,
  });
  const data = await upload.json().catch(() => ({}));
  if (!upload.ok) {
    throw new Error(data.error?.message || data.error || `Cannot upload ${file.relativePath}`);
  }
  return data;
}

// Both Google APIs must resolve the same accounting year. Drive's drive.file
// scope may hide ancestors created by other apps, so migrated years can pin
// the original app-owned directory without widening the OAuth grant.
function expenseLocation(config, year, env = process.env) {
  if (!/^20[0-9]{2}$/.test(year)) throw new Error("Invalid accounting year");
  const base = splitDrivePath(config?.driveBasePath || defaultDriveBasePath);
  if (base.at(-1) === "เอกสารบัญชี" && base.length > 1) base.pop();
  const parts = [...base, String(Number(year) + 543), "02 รายจ่าย", "เอกสารจากเว็บ"];
  const folderId = base.join("/") === splitDrivePath(defaultDriveBasePath)[0]
    ? env["GOOGLE_EXPENSE_FOLDER_" + year] : "";
  return { parts, folderId };
}

async function expenseRoot({ config, year, accessToken, fetchImpl }) {
  const { parts, folderId } = expenseLocation(config, year);
  if (!folderId) return { parts, pathParts: parts, startParentId: "root" };
  const folder = await driveFetchJson({
    accessToken, fetchImpl,
    url: googleApiBaseUrl() + "/drive/v3/files/" + encodeURIComponent(folderId)
      + "?fields=id,name,mimeType,trashed,capabilities(canAddChildren)",
  });
  if (folder?.id !== folderId || folder.name !== parts.at(-1) || folder.trashed
      || folder.mimeType !== driveFolderMimeType || !folder.capabilities?.canAddChildren) {
    throw new Error("ตรวจสอบสิทธิ์และโฟลเดอร์รายจ่ายประจำปีก่อนซิงก์");
  }
  return { parts, pathParts: [], startParentId: folderId };
}

async function resolveUploadFolder({ config, drivePath, accessToken, fetchImpl }) {
  const [year, month, ...rest] = splitDrivePath(drivePath);
  if (!/^(0[1-9]|1[0-2])$/.test(month)) throw new Error("Invalid accounting month");
  const root = await expenseRoot({ config, year, accessToken, fetchImpl });
  const rootFolder = await ensureDrivePath({
    accessToken, fetchImpl, startParentId: root.startParentId,
    pathParts: [...root.pathParts, month, ...rest],
  });
  return { rootFolder, rootPathParts: [...root.parts, month, ...rest] };
}

const PARALLEL_CALLS = 4;
// After a failure nothing new starts, but what already started finishes before it is reported,
// or a retry could create the same file next to one that is still being written.
async function inParallel(items, work) {
  const waiting = [...items];
  const next = async () => {
    if (!waiting.length) return;
    await work(waiting.shift());
    return next();
  };
  const workers = await Promise.allSettled(Array.from({ length: PARALLEL_CALLS }, () => next().catch((error) => {
    waiting.length = 0;
    throw error;
  })));
  const failed = workers.find((worker) => worker.status === "rejected");
  if (failed) throw failed.reason;
}

async function listDriveNames({ accessToken, fetchImpl, parentId }) {
  const names = [];
  let pageToken = "";
  do {
    const url = new URL(`${googleApiBaseUrl()}/drive/v3/files`);
    url.searchParams.set("q", `'${escapeDriveQueryValue(parentId)}' in parents and trashed = false`);
    url.searchParams.set("fields", "nextPageToken,files(name)");
    url.searchParams.set("pageSize", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const data = await driveFetchJson({ accessToken, fetchImpl, url: url.toString() });
    names.push(...(data.files || []).map((file) => file.name));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return names;
}

// Reads the folders back: every file and folder must be in its place once, and nothing else
// may be among the evidence.
const RECHECK_MS = 1000;
async function checkOnDrive({ accessToken, fetchImpl, directoryIds, paths }) {
  const problems = [];
  await inParallel(directoryIds, async ([directory, parentId]) => {
    const wanted = paths.filter((item) => parentPath(item) === directory).map((item) => path.posix.basename(item).normalize("NFC"));
    let found;
    // What was just sent may take a moment to be listed.
    for (let tries = 0; tries < 3; tries += 1) {
      if (tries) await new Promise((resolve) => setTimeout(resolve, RECHECK_MS));
      found = (await listDriveNames({ accessToken, fetchImpl, parentId })).map((name) => name.normalize("NFC"));
      if (wanted.every((name) => found.includes(name))) break;
    }
    const at = (name) => [directory, name].filter(Boolean).join("/");
    for (const name of new Set([...wanted, ...found])) {
      const times = found.filter((item) => item === name).length;
      if (!times) problems.push(`ไม่พบ ${at(name)}`);
      else if (!wanted.includes(name)) {
        if (directory) problems.push(`ไม่ควรอยู่ที่นี่ ${at(name)}`);
      } else if (times > 1) problems.push(`ซ้ำ ${times} รายการ ${at(name)}`);
    }
  });
  if (problems.length) throw new Error(`ไฟล์บน Google Drive ไม่ตรงกับชุดเอกสาร ตรวจโฟลเดอร์แล้วส่งใหม่: ${problems.sort().join(", ")}`);
}

const parentPath = (relativePath) => (path.posix.dirname(relativePath) === "." ? "" : path.posix.dirname(relativePath));

// `folders` are made even when no file goes there. `checkAfterwards` reads the folders back
// before the upload counts as done.
async function uploadFilesToGoogleDrive({
  rootDir,
  drivePath,
  files = [],
  folders = [],
  checkAfterwards = false,
  fetchImpl = fetch,
  now = () => new Date().toISOString(),
}) {
  const config = await getGoogleDriveConfig(rootDir);
  const accessToken = await getValidAccessToken({ rootDir, fetchImpl });
  const { rootFolder, rootPathParts } = await resolveUploadFolder({ config, accessToken, fetchImpl, drivePath });
  const directoryCache = new Map([["", rootFolder.id]]);
  const manifest = files
    .map((file) => ({
      absolutePath: assertManifestFileInsideRoot(rootDir, file?.absolutePath),
      relativePath: normalizeManifestRelativePath(file?.relativePath),
    }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const directories = new Set();
  for (const start of [...folders.map(normalizeManifestRelativePath), ...manifest.map((file) => parentPath(file.relativePath))]) {
    for (let directory = start; directory; directory = parentPath(directory)) directories.add(directory);
  }
  const depth = (directory) => directory.split("/").length;
  for (let level = 1; level <= Math.max(0, ...[...directories].map(depth)); level += 1) {
    await inParallel([...directories].filter((directory) => depth(directory) === level).sort(), async (directory) => {
      const folder = await ensureDrivePath({
        accessToken,
        fetchImpl,
        pathParts: [path.posix.basename(directory)],
        startParentId: directoryCache.get(parentPath(directory)),
      });
      directoryCache.set(directory, folder.id);
    });
  }

  // A monthly set can hold close to 200 files. One at a time outlasts a request.
  // Every name is used once, so files uploaded together never create each other twice.
  await inParallel(manifest, async (file) => {
    const name = path.posix.basename(file.relativePath);
    const parentId = directoryCache.get(parentPath(file.relativePath));
    const existingFile = await findDriveFile({ accessToken, fetchImpl, name, parentId });
    await uploadFileToDrive({ accessToken, fetchImpl, file: { ...file, name }, parentId, fileId: existingFile?.id || "" });
  });
  if (checkAfterwards) {
    await checkOnDrive({ accessToken, fetchImpl, directoryIds: [...directoryCache], paths: [...directories, ...manifest.map((file) => file.relativePath)] });
  }

  return {
    syncStatus: "synced",
    layoutVersion: 2,
    driveFolderId: rootFolder.id,
    driveFolderUrl: rootFolder.webViewLink || `https://drive.google.com/drive/folders/${rootFolder.id}`,
    drivePath: rootPathParts.join("/"),
    uploadedFileCount: manifest.length,
    syncedAt: now(),
  };
}

async function uploadFolderToGoogleDrive({ rootDir, folderPath, fetchImpl = fetch, now = () => new Date().toISOString() }) {
  const config = await getGoogleDriveConfig(rootDir);
  const accessToken = await getValidAccessToken({ rootDir, fetchImpl });
  const absoluteFolderPath = path.join(rootDir, folderPath);
  const relativeDrivePath = normalizeDrivePath(folderPath).replace(/^documents\//, "");
  const { rootFolder, rootPathParts } = await resolveUploadFolder({ config, accessToken, fetchImpl, drivePath: relativeDrivePath });
  const files = await collectFiles(absoluteFolderPath);
  const directoryCache = new Map([["", rootFolder.id]]);
  let uploadedFileCount = 0;

  for (const file of files) {
    const dirname = path.dirname(file.relativePath) === "." ? "" : normalizeDrivePath(path.dirname(file.relativePath));
    if (!directoryCache.has(dirname)) {
      const folder = await ensureDrivePath({
        accessToken,
        fetchImpl,
        pathParts: splitDrivePath(dirname),
        startParentId: rootFolder.id,
      });
      directoryCache.set(dirname, folder.id);
    }
    const existingFile = await findDriveFile({
      accessToken, fetchImpl, name: file.name, parentId: directoryCache.get(dirname),
    });
    await uploadFileToDrive({
      accessToken,
      fetchImpl,
      file,
      fileId: existingFile?.id || "",
      parentId: directoryCache.get(dirname),
    });
    uploadedFileCount += 1;
  }

  return {
    syncStatus: "synced",
    driveFolderId: rootFolder.id,
    driveFolderUrl: rootFolder.webViewLink || `https://drive.google.com/drive/folders/${rootFolder.id}`,
    drivePath: rootPathParts.join("/"),
    uploadedFileCount,
    syncedAt: now(),
  };
}

module.exports = {
  expenseRoot,
  expenseLocation,
  buildGoogleOAuthUrl,
  exchangeGoogleOAuthCode,
  driveFetchJson,
  ensureDrivePath,
  getGoogleDriveConfig,
  getValidAccessToken,
  getGoogleDriveStatus,
  normalizeDrivePath,
  sanitizeDriveName,
  saveGoogleDriveConfig,
  splitDrivePath,
  uploadFilesToGoogleDrive,
  uploadFolderToGoogleDrive,
};
