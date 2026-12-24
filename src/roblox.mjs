// Upload local audio files directly to Roblox via the Open Cloud Assets API v1,
// deduplicate by SHA-256 (per creator) so monthly upload slots are never wasted,
// resume pending operations after interruptions, and emit a Rojo-ready
// SoundConfig.luau module with real rbxassetid:// URIs.
//
// Runs strictly on the developer's machine: ROBLOX_OPEN_CLOUD_KEY is sent only
// to https://apis.roblox.com (never redirected, never sent to sfxmint.com).

import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, parse, resolve, sep } from "node:path";

export const ROBLOX_API_ORIGIN = "https://apis.roblox.com";
export const ROBLOX_MAP_FILE = "roblox-assets.json";
export const ROBLOX_LUAU_FILE = "SoundConfig.luau";
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024; // Roblox Open Cloud audio limit: 20 MB

export const AUDIO_MIME = Object.freeze({
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
});

const LUAU_KEYWORDS = new Set([
  "and", "break", "do", "else", "elseif", "end", "false", "for",
  "function", "if", "in", "local", "nil", "not", "or", "repeat",
  "return", "then", "true", "until", "while",
]);

const LUAU_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_OP_PATH = /^operations\/[A-Za-z0-9_-]+$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function cleanText(text, max) {
  return String(text ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Validates the Roblox Open Cloud origin.
 * Only https://apis.roblox.com (default port, no credentials) or loopback hosts
 * (for local unit tests) are permitted so ROBLOX_OPEN_CLOUD_KEY can never be
 * exfiltrated to an arbitrary third-party host.
 */
export function parseRobloxOrigin(raw) {
  const url = new URL(raw ?? ROBLOX_API_ORIGIN);
  if (url.username || url.password) {
    throw new Error(`Refusing Roblox API origin with embedded credentials: ${url.origin}`);
  }
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname) && (url.protocol === "http:" || url.protocol === "https:");
  const isOfficial = url.protocol === "https:" && url.hostname === "apis.roblox.com" && (url.port === "" || url.port === "443");
  if (!isOfficial && !isLoopback) {
    throw new Error(
      `Refusing untrusted Roblox API origin "${url.origin}": only ${ROBLOX_API_ORIGIN} (or localhost for tests) is allowed.`,
    );
  }
  return new URL(url.origin);
}

/** Validates creator target: either a numeric userId or a numeric groupId, never both. */
export function parseCreator({ userId, groupId }) {
  const user = userId ? String(userId).trim() : "";
  const group = groupId ? String(groupId).trim() : "";
  if (user && group) {
    throw new Error("Pass either --user <userId> or --group <groupId>, not both.");
  }
  if (!user && !group) {
    throw new Error(
      "Missing Roblox creator target. Pass --user <userId> (or ROBLOX_USER_ID) or --group <groupId> (or ROBLOX_GROUP_ID).",
    );
  }
  if (user && !/^\d+$/.test(user)) throw new Error(`Invalid --user id "${user}": expected digits only.`);
  if (group && !/^\d+$/.test(group)) throw new Error(`Invalid --group id "${group}": expected digits only.`);
  return user ? { userId: user } : { groupId: group };
}

export function creatorKey(creator) {
  return creator.userId ? `user:${creator.userId}` : `group:${creator.groupId}`;
}

/** Converts a filename stem or role key into a clean key name. */
export function normalizeKey(stem) {
  return String(stem)
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "sound";
}

function luauKey(key) {
  return LUAU_IDENT.test(key) && !LUAU_KEYWORDS.has(key)
    ? key
    : `[${luauString(key)}]`;
}

function luauString(value) {
  return `"${String(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")}"`;
}

/** Writes a file via a same-directory temp file + atomic rename so interruptions never leave truncated files. */
async function atomicWriteFile(filePath, content) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(tmpPath, content);
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

/**
 * Resolves a target path through symlinks on the deepest existing ancestor so
 * symlink aliases and case-insensitive paths (macOS/Windows) are caught before
 * any write can clobber an input audio file, manifest, map, or lock file.
 */
async function canonicalPathKey(filePath) {
  const abs = resolve(filePath);
  const tail = [];
  let cur = abs;
  while (true) {
    try {
      const real = await realpath(cur);
      const joined = tail.length ? join(real, ...tail.reverse()) : real;
      return CASE_INSENSITIVE_FS ? joined.toLowerCase() : joined;
    } catch (err) {
      if (err?.code !== "ENOENT") {
        return CASE_INSENSITIVE_FS ? abs.toLowerCase() : abs;
      }
      const parent = dirname(cur);
      if (parent === cur) return CASE_INSENSITIVE_FS ? abs.toLowerCase() : abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/** Acquires an exclusive sidecar lock file to prevent concurrent runs from double-uploading or clobbering the map. */
async function acquireLock(mapPath) {
  const lockPath = `${mapPath}.lock`;
  await mkdir(dirname(lockPath), { recursive: true });
  let fh;
  try {
    fh = await open(lockPath, "wx");
    await fh.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n");
    await fh.close();
  } catch (err) {
    await fh?.close().catch(() => {});
    if (err && err.code === "EEXIST") {
      throw new Error(
        `Another roblox-upload appears to be running (lock file exists: ${lockPath}). Wait for it to finish, or remove the lock file if a previous run crashed.`,
      );
    }
    throw err;
  }
  return async () => {
    await unlink(lockPath).catch(() => {});
  };
}

/** Reads optional SFXMint sounds.json in the audio directory for richer metadata. */
async function readSfxManifest(dir) {
  try {
    const raw = JSON.parse(await readFile(join(dir, "sounds.json"), "utf8"));
    const byFile = new Map();
    for (const [role, entry] of Object.entries(raw?.files ?? {})) {
      if (entry && typeof entry.file === "string") {
        byFile.set(entry.file, { role, ...entry });
      }
    }
    return byFile;
  } catch (err) {
    if (err.code === "ENOENT") return new Map();
    return new Map();
  }
}

/**
 * Reads existing roblox-assets.json map if present.
 * Supports v2 multi-creator maps (`{ version: 2, creators: { ... } }`) and
 * upgrades v1 single-creator maps (`{ version: 1, creator, assets }`) in memory.
 */
export async function readRobloxMap(mapPath) {
  try {
    const raw = JSON.parse(await readFile(mapPath, "utf8"));
    if (raw && typeof raw === "object") {
      if (raw.creators && typeof raw.creators === "object") {
        return { version: 2, creators: raw.creators };
      }
      if (raw.creator && raw.assets && typeof raw.assets === "object") {
        const ck = creatorKey(raw.creator);
        return {
          version: 2,
          creators: {
            [ck]: {
              creator: raw.creator,
              assets: { ...raw.assets },
              pending: raw.pending && typeof raw.pending === "object" ? { ...raw.pending } : {},
            },
          },
        };
      }
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  return { version: 2, creators: {} };
}

async function readBoundedAudioFile(filePath, name) {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  const fh = await open(filePath, openFlags);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`${name}: audio path must be a regular file`);
    if (st.size === 0) throw new Error(`${name}: audio file is empty`);
    if (st.size > MAX_AUDIO_BYTES) {
      throw new Error(
        `${name}: exceeds Roblox's 20 MB audio limit (${(st.size / 1024 / 1024).toFixed(1)} MB)`,
      );
    }
    const cap = MAX_AUDIO_BYTES + 1;
    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(256 * 1024, cap);
    while (total < cap) {
      const toRead = Math.min(chunkSize, cap - total);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, null);
      if (bytesRead <= 0) break;
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    if (bytes.length === 0) throw new Error(`${name}: audio file is empty`);
    if (bytes.length > MAX_AUDIO_BYTES) {
      throw new Error(
        `${name}: exceeds Roblox's 20 MB audio limit (${(bytes.length / 1024 / 1024).toFixed(1)} MB)`,
      );
    }
    return bytes;
  } finally {
    await fh.close().catch(() => {});
  }
}

async function buildAudioItem({ filePath, name, ext, mime, manifestByFile }) {
  const bytes = await readBoundedAudioFile(filePath, name);
  const meta = manifestByFile.get(name);
  const stem = name.slice(0, -ext.length);
  const baseKey = normalizeKey(meta?.role ?? stem);
  const displayName = cleanText(meta?.title ?? stem.replace(/[_-]+/g, " "), 50) || baseKey;
  const descParts = [
    meta?.license ? `License: ${meta.license}.` : "Uploaded with sfxmint CLI.",
    meta?.page_url ? `Source: ${meta.page_url}` : "",
  ].filter(Boolean);
  return {
    key: baseKey,
    file: name,
    filePath: resolve(filePath),
    ext: ext.slice(1),
    mime,
    bytes,
    sha256: sha256(bytes),
    displayName,
    description: cleanText(descParts.join(" "), 1000),
    sourceUrl: meta?.page_url ?? null,
    license: meta?.license ?? null,
  };
}

function assignUniqueKeys(files) {
  // Guarantee every file gets a unique Luau key even when 3+ filenames normalize identically.
  const usedKeys = new Set();
  for (const f of files) {
    let candidate = f.key;
    if (usedKeys.has(candidate)) {
      const withExt = normalizeKey(`${f.key}_${f.ext}`);
      candidate = withExt;
      let n = 2;
      while (usedKeys.has(candidate)) {
        candidate = `${withExt}_${n++}`;
      }
    }
    f.key = candidate;
    usedKeys.add(candidate);
  }
  return files;
}

function commonParentDir(dirs) {
  if (!dirs.length) return process.cwd();
  let current = resolve(dirs[0]);
  const root = parse(current).root;
  for (let i = 1; i < dirs.length; i++) {
    const target = resolve(dirs[i]);
    if (parse(target).root !== root) return process.cwd();
    while (current !== target && !target.startsWith(current.endsWith(sep) ? current : current + sep)) {
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  if (dirname(current) === current) return process.cwd();
  return current;
}

/** Scans a directory for supported Roblox audio files (non-recursive, sorted, guaranteed unique keys). */
export async function scanAudioFiles(dir) {
  const absDir = resolve(dir);
  const entries = await readdir(absDir, { withFileTypes: true });
  const manifestByFile = await readSfxManifest(absDir);
  const files = [];

  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = extname(ent.name).toLowerCase();
    const mime = AUDIO_MIME[ext];
    if (!mime) continue;
    const filePath = join(absDir, ent.name);
    files.push(await buildAudioItem({ filePath, name: ent.name, ext, mime, manifestByFile }));
  }

  files.sort((a, b) => a.file.localeCompare(b.file));
  return assignUniqueKeys(files);
}

/** Validates and loads an explicit list of local Roblox audio file paths. */
export async function loadAudioFiles(filePaths) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw new Error("Provide at least one local audio file path (.mp3, .ogg, .wav, .flac).");
  }
  const manifestCache = new Map();
  const seenPaths = new Set();
  const files = [];
  const parentDirs = [];

  for (const raw of filePaths) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error("Each entry in files must be a non-empty local file path.");
    }
    const absPath = resolve(raw.trim());
    const pathKey = await canonicalPathKey(absPath);
    if (seenPaths.has(pathKey)) continue;
    seenPaths.add(pathKey);

    let st;
    try {
      st = await stat(absPath);
    } catch (err) {
      if (err?.code === "ENOENT") throw new Error(`Audio file not found: ${raw.trim()}`);
      throw err;
    }
    if (!st.isFile()) {
      throw new Error(`${raw.trim()}: expected a regular audio file, not a directory.`);
    }
    const name = basename(absPath);
    const ext = extname(name).toLowerCase();
    const mime = AUDIO_MIME[ext];
    if (!mime) {
      throw new Error(`${name}: unsupported audio format "${ext || "(none)"}". Supported formats: .mp3, .ogg, .wav, .flac.`);
    }
    const parent = dirname(absPath);
    parentDirs.push(parent);
    if (!manifestCache.has(parent)) {
      manifestCache.set(parent, await readSfxManifest(parent));
    }
    files.push(await buildAudioItem({ filePath: absPath, name, ext, mime, manifestByFile: manifestCache.get(parent) }));
  }

  assignUniqueKeys(files);
  const uniqueParents = [...new Set(parentDirs)];
  return {
    files,
    baseDir: commonParentDir(uniqueParents),
    manifestPaths: uniqueParents.map((d) => join(d, "sounds.json")),
  };
}

/** Extracts the numeric Roblox asset ID from an Open Cloud Operation response. */
export function extractAssetId(op) {
  const res = op?.response;
  if (!res || typeof res !== "object") return null;
  if (typeof res.assetId === "string" && /^\d+$/.test(res.assetId)) return res.assetId;
  if (typeof res.assetId === "number" && Number.isInteger(res.assetId)) return String(res.assetId);
  if (typeof res.path === "string") {
    const m = res.path.match(/assets\/(\d+)/);
    if (m) return m[1];
  }
  return null;
}

function normalizeOperationPath(op) {
  const raw = typeof op?.path === "string"
    ? op.path.replace(/^\/+/, "")
    : op?.operationId
      ? `operations/${op.operationId}`
      : "";
  if (!SAFE_OP_PATH.test(raw)) {
    throw new Error(`Invalid Roblox operation path "${raw || "(empty)"}"`);
  }
  return raw;
}

async function readApiError(res) {
  const text = await res.text().catch(() => "");
  try {
    const json = JSON.parse(text);
    const msg = json.message ?? json.error?.message ?? json.errors?.[0]?.message;
    if (msg) return `HTTP ${res.status}: ${msg}`;
  } catch {
    // plain text body
  }
  return `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`;
}

function abortableSleep(ms, signal, sleepImpl) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  if (sleepImpl) {
    return Promise.race([
      sleepImpl(ms),
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("Aborted")), { once: true });
      }),
    ]);
  }
  return new Promise((resolvePromise, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function safeFetchRoblox(url, opts, fetchImpl, signal) {
  const res = await fetchImpl(url, { ...opts, redirect: "manual", signal });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Refusing HTTP ${res.status} redirect from ${url.origin} to protect ROBLOX_OPEN_CLOUD_KEY`);
  }
  return res;
}

/**
 * Polls an existing Roblox Open Cloud operation path until completion, bounded
 * by `timeoutMs` via AbortController.
 */
async function pollOperation({
  origin,
  apiKey,
  file,
  initialOp,
  opPath,
  fetchImpl,
  pollIntervalMs,
  signal,
  sleep,
}) {
  let op = initialOp ?? { path: opPath, done: false };
  let currentPath = opPath ?? normalizeOperationPath(op);

  while (!op.done) {
    currentPath = normalizeOperationPath(op);
    await abortableSleep(pollIntervalMs, signal, sleep);
    const pollUrl = new URL(`/assets/v1/${currentPath}`, origin);
    const pollRes = await safeFetchRoblox(
      pollUrl,
      { method: "GET", headers: { "x-api-key": apiKey } },
      fetchImpl,
      signal,
    );
    if (!pollRes.ok) {
      const err = new Error(`${file}: Roblox operation poll failed (${await readApiError(pollRes)})`);
      err.status = pollRes.status;
      throw err;
    }
    op = await pollRes.json();
  }

  if (op.error) {
    const reason = op.error.message ?? JSON.stringify(op.error);
    const err = new Error(`${file}: Roblox rejected the audio (${reason})`);
    err.permanent = true;
    throw err;
  }

  const assetId = extractAssetId(op);
  if (!assetId) {
    const err = new Error(`${file}: Roblox operation finished without an assetId`);
    err.permanent = true;
    throw err;
  }

  return {
    assetId,
    soundId: `rbxassetid://${assetId}`,
    revisionId: op.response?.revisionId ?? null,
    operationPath: op.path ?? currentPath,
  };
}

/**
 * Uploads one audio file to Roblox Open Cloud Assets API v1 (or resumes polling
 * `resumeOperationPath` if a previous attempt already submitted the POST).
 * Enforces origin trust, no-redirect, and a shared AbortController deadline.
 */
export async function uploadSingleAudio({
  origin = new URL(ROBLOX_API_ORIGIN),
  apiKey,
  creator,
  item,
  resumeOperationPath = null,
  onOperation,
  fetchImpl = globalThis.fetch,
  pollIntervalMs = 1500,
  timeoutMs = 60_000,
  sleep,
}) {
  const safeOrigin = parseRobloxOrigin(origin instanceof URL ? origin.href : origin);
  const controller = new AbortController();
  const timeoutErr = new Error(
    `${item.file}: timed out after ${timeoutMs} ms waiting for Roblox Open Cloud`,
  );
  const timer = setTimeout(() => controller.abort(timeoutErr), timeoutMs);

  try {
    if (resumeOperationPath) {
      const cleanPath = normalizeOperationPath({ path: resumeOperationPath });
      return await pollOperation({
        origin: safeOrigin,
        apiKey,
        file: item.file,
        opPath: cleanPath,
        fetchImpl,
        pollIntervalMs,
        signal: controller.signal,
        sleep,
      });
    }

    const form = new FormData();
    form.set(
      "request",
      JSON.stringify({
        assetType: "Audio",
        displayName: item.displayName,
        description: item.description,
        creationContext: { creator },
      }),
    );
    form.set("fileContent", new Blob([item.bytes], { type: item.mime }), item.file);

    const createUrl = new URL("/assets/v1/assets", safeOrigin);
    const createRes = await safeFetchRoblox(
      createUrl,
      { method: "POST", headers: { "x-api-key": apiKey }, body: form },
      fetchImpl,
      controller.signal,
    );
    if (!createRes.ok) {
      throw new Error(`${item.file}: Roblox upload failed (${await readApiError(createRes)})`);
    }

    const op = await createRes.json();
    if (!op.done) {
      const opPath = normalizeOperationPath(op);
      await onOperation?.(opPath);
      return await pollOperation({
        origin: safeOrigin,
        apiKey,
        file: item.file,
        initialOp: op,
        opPath,
        fetchImpl,
        pollIntervalMs,
        signal: controller.signal,
        sleep,
      });
    }

    if (op.error) {
      const reason = op.error.message ?? JSON.stringify(op.error);
      const err = new Error(`${item.file}: Roblox rejected the audio (${reason})`);
      err.permanent = true;
      throw err;
    }

    const assetId = extractAssetId(op);
    if (!assetId) {
      throw new Error(`${item.file}: Roblox operation finished without an assetId`);
    }

    return {
      assetId,
      soundId: `rbxassetid://${assetId}`,
      revisionId: op.response?.revisionId ?? null,
      operationPath: op.path ?? null,
    };
  } catch (err) {
    if (controller.signal.aborted) {
      throw controller.signal.reason ?? timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Formats a Rojo-ready SoundConfig.luau ModuleScript from uploaded asset entries. */
export function renderSoundConfigLuau(assets) {
  const keys = Object.keys(assets).sort();
  const lines = [
    "-- Generated by `npx sfxmint roblox-upload`. Re-run to sync new sounds.",
    "-- Audio files from SFXMint's library are CC0 1.0 (public domain).",
    "",
    "export type SoundEntry = {",
    "\tid: string,",
    "\tfile: string,",
    "\tvolume: number,",
    "\tjitter: number,",
    "}",
    "",
    "local SoundConfig: { [string]: SoundEntry } = {",
  ];
  for (const key of keys) {
    const a = assets[key];
    lines.push(
      `\t${luauKey(key)} = { id = ${luauString(a.soundId)}, file = ${luauString(a.file)}, volume = 0.7, jitter = 0.05 },`,
    );
  }
  lines.push("}", "", "return SoundConfig", "");
  return lines.join("\n");
}

/**
 * Batch-uploads all supported audio files in `dir` to Roblox Open Cloud,
 * deduplicating by SHA-256 per creator (both across runs and within a fresh run),
 * resuming interrupted operations, locking against concurrent runs, and writing
 * files atomically.
 */
async function runRobloxUpload({
  baseDir,
  files,
  manifestPaths,
  creator,
  apiKey,
  mapPath,
  luauPath,
  origin = new URL(ROBLOX_API_ORIGIN),
  dryRun = false,
  force = false,
  fetchImpl = globalThis.fetch,
  pollIntervalMs = 1500,
  timeoutMs = 60_000,
  sleep,
  onProgress,
}) {
  const safeOrigin = parseRobloxOrigin(origin instanceof URL ? origin.href : origin);
  const absDir = resolve(baseDir);
  const resolvedMapPath = resolve(mapPath ?? join(absDir, ROBLOX_MAP_FILE));
  const resolvedLuauPath = luauPath === false ? null : resolve(luauPath ?? join(absDir, ROBLOX_LUAU_FILE));
  const resolvedLockPath = `${resolvedMapPath}.lock`;

  const mapKey = await canonicalPathKey(resolvedMapPath);
  const lockKey = await canonicalPathKey(resolvedLockPath);
  const luauKeyPath = resolvedLuauPath ? await canonicalPathKey(resolvedLuauPath) : null;

  if (luauKeyPath && luauKeyPath === mapKey) {
    throw new Error(`--luau and --map cannot point to the same file (${resolvedMapPath}).`);
  }
  if (luauKeyPath && luauKeyPath === lockKey) {
    throw new Error(`--luau (${resolvedLuauPath}) cannot use the reserved lock file path.`);
  }
  for (const manifestPath of manifestPaths) {
    const manifestKey = await canonicalPathKey(manifestPath);
    if (mapKey === manifestKey) {
      throw new Error(`--map (${resolvedMapPath}) cannot overwrite the SFXMint sounds.json manifest.`);
    }
    if (luauKeyPath && luauKeyPath === manifestKey) {
      throw new Error(`--luau (${resolvedLuauPath}) cannot overwrite the SFXMint sounds.json manifest.`);
    }
  }

  for (const f of files) {
    const audioKey = await canonicalPathKey(f.filePath);
    if (audioKey === mapKey) {
      throw new Error(`--map (${resolvedMapPath}) collides with input audio file ${f.file}.`);
    }
    if (luauKeyPath && audioKey === luauKeyPath) {
      throw new Error(`--luau (${resolvedLuauPath}) collides with input audio file ${f.file}.`);
    }
  }

  const releaseLock = dryRun ? null : await acquireLock(resolvedMapPath);
  try {
    const fullMap = await readRobloxMap(resolvedMapPath);
    const ck = creatorKey(creator);
    const existingBucket = fullMap.creators[ck] ?? { creator, assets: {}, pending: {} };

    // Always preserve existing entries (for this creator and other creators).
    // With --force, entries are only replaced once their new upload succeeds.
    const nextAssets = { ...(existingBucket.assets ?? {}) };
    const nextPending = { ...(existingBucket.pending ?? {}) };

    // History hashes are reused unless --force is passed; batchHashes are always reused
    // within the current run so duplicate files on an initial upload never POST twice.
    const historyByHash = new Map();
    if (!force) {
      for (const entry of Object.values(nextAssets)) {
        if (entry?.sha256 && entry?.assetId) historyByHash.set(entry.sha256, entry);
      }
    }
    const batchByHash = new Map();
    const dryRunPlannedByHash = new Map();

    const persistMap = async () => {
      const updated = {
        version: 2,
        creators: {
          ...fullMap.creators,
          [ck]: { creator, assets: nextAssets, pending: nextPending },
        },
      };
      await atomicWriteFile(resolvedMapPath, JSON.stringify(updated, null, 2) + "\n");
    };

    const uploaded = [];
    const resumed = [];
    const skipped = [];
    let failed = null;

    for (const item of files) {
      // Always check within-batch completed uploads first.
      const batchReused = batchByHash.get(item.sha256);
      if (batchReused) {
        const entry = {
          file: item.file,
          sha256: item.sha256,
          assetId: batchReused.assetId,
          soundId: `rbxassetid://${batchReused.assetId}`,
          displayName: item.displayName,
          uploadedAt: batchReused.uploadedAt,
        };
        nextAssets[item.key] = entry;
        skipped.push({ key: item.key, ...entry });
        onProgress?.({ status: "skipped", key: item.key, file: item.file, soundId: entry.soundId });
        continue;
      }

      // Pending operation takes precedence over stale history (including after an interrupted --force),
      // so retries always recover the already-submitted POST before spending another upload slot.
      const pendingOp = nextPending[item.sha256] ?? null;

      if (!pendingOp) {
        const existingForKey = !force && nextAssets[item.key]?.sha256 === item.sha256 ? nextAssets[item.key] : null;
        const reused = existingForKey ?? (!force ? historyByHash.get(item.sha256) : null);
        if (reused) {
          const entry = {
            file: item.file,
            sha256: item.sha256,
            assetId: reused.assetId,
            soundId: `rbxassetid://${reused.assetId}`,
            displayName: item.displayName,
            uploadedAt: reused.uploadedAt,
          };
          nextAssets[item.key] = entry;
          skipped.push({ key: item.key, ...entry });
          onProgress?.({ status: "skipped", key: item.key, file: item.file, soundId: entry.soundId });
          continue;
        }
      }

      if (dryRun) {
        const planned = dryRunPlannedByHash.get(item.sha256);
        if (planned) {
          skipped.push({
            key: item.key,
            file: item.file,
            sha256: item.sha256,
            soundId: null,
            duplicateOf: planned,
          });
          onProgress?.({ status: "skipped", key: item.key, file: item.file, soundId: null });
        } else if (pendingOp) {
          dryRunPlannedByHash.set(item.sha256, item.key);
          resumed.push({
            key: item.key,
            file: item.file,
            sha256: item.sha256,
            displayName: item.displayName,
            operationPath: pendingOp.operationPath,
          });
          onProgress?.({ status: "dry-run-resume", key: item.key, file: item.file });
        } else {
          dryRunPlannedByHash.set(item.sha256, item.key);
          uploaded.push({
            key: item.key,
            file: item.file,
            sha256: item.sha256,
            displayName: item.displayName,
            bytes: item.bytes.length,
            soundId: null,
          });
          onProgress?.({ status: "dry-run", key: item.key, file: item.file });
        }
        continue;
      }

      if (!apiKey) {
        throw new Error(
          "Missing ROBLOX_OPEN_CLOUD_KEY. Create an Open Cloud API key with Assets (Write) permission in Roblox Creator Hub and set ROBLOX_OPEN_CLOUD_KEY in your environment.",
        );
      }

      try {
        const res = await uploadSingleAudio({
          origin: safeOrigin,
          apiKey,
          creator,
          item,
          resumeOperationPath: pendingOp?.operationPath ?? null,
          onOperation: async (operationPath) => {
            nextPending[item.sha256] = {
              operationPath,
              key: item.key,
              file: item.file,
              displayName: item.displayName,
              startedAt: new Date().toISOString(),
            };
            await persistMap();
          },
          fetchImpl,
          pollIntervalMs,
          timeoutMs,
          sleep,
        });
        const entry = {
          file: item.file,
          sha256: item.sha256,
          assetId: res.assetId,
          soundId: res.soundId,
          displayName: item.displayName,
          uploadedAt: new Date().toISOString(),
        };
        nextAssets[item.key] = entry;
        delete nextPending[item.sha256];
        batchByHash.set(item.sha256, entry);
        historyByHash.set(item.sha256, entry);
        if (pendingOp) {
          resumed.push({ key: item.key, ...entry });
        } else {
          uploaded.push({ key: item.key, ...entry });
        }
        onProgress?.({ status: pendingOp ? "resumed" : "uploaded", key: item.key, file: item.file, soundId: entry.soundId });

        await persistMap();
      } catch (err) {
        if (err?.permanent || err?.status === 404) {
          delete nextPending[item.sha256];
          await persistMap().catch(() => {});
        }
        failed = { key: item.key, file: item.file, message: err instanceof Error ? err.message : String(err) };
        break;
      }
    }

    if (!dryRun && (uploaded.length > 0 || resumed.length > 0 || skipped.length > 0)) {
      await persistMap();
      if (resolvedLuauPath) {
        await atomicWriteFile(resolvedLuauPath, renderSoundConfigLuau(nextAssets));
      }
    }

    return {
      dir: absDir,
      creator,
      dryRun,
      mapPath: resolvedMapPath,
      luauPath: resolvedLuauPath,
      uploaded,
      resumed,
      skipped,
      failed,
      assets: nextAssets,
      pending: nextPending,
    };
  } finally {
    await releaseLock?.();
  }
}

async function precheckOutputPaths({ baseDir, mapPath, luauPath, manifestPaths = [] }) {
  const absDir = baseDir ? resolve(baseDir) : null;
  const resolvedMapPath = mapPath ? resolve(mapPath) : absDir ? resolve(join(absDir, ROBLOX_MAP_FILE)) : null;
  const resolvedLuauPath = luauPath === false ? null : luauPath ? resolve(luauPath) : absDir ? resolve(join(absDir, ROBLOX_LUAU_FILE)) : null;
  if (!resolvedMapPath) return;
  const resolvedLockPath = `${resolvedMapPath}.lock`;
  const mapKey = await canonicalPathKey(resolvedMapPath);
  const lockKey = await canonicalPathKey(resolvedLockPath);
  const luauKeyPath = resolvedLuauPath ? await canonicalPathKey(resolvedLuauPath) : null;
  if (luauKeyPath && luauKeyPath === mapKey) {
    throw new Error(`--luau and --map cannot point to the same file (${resolvedMapPath}).`);
  }
  if (luauKeyPath && luauKeyPath === lockKey) {
    throw new Error(`--luau (${resolvedLuauPath}) cannot use the reserved lock file path.`);
  }
  for (const manifestPath of manifestPaths) {
    const manifestKey = await canonicalPathKey(manifestPath);
    if (mapKey === manifestKey) {
      throw new Error(`--map (${resolvedMapPath}) cannot overwrite the SFXMint sounds.json manifest.`);
    }
    if (luauKeyPath && luauKeyPath === manifestKey) {
      throw new Error(`--luau (${resolvedLuauPath}) cannot overwrite the SFXMint sounds.json manifest.`);
    }
  }
}

export async function uploadRobloxDir({ dir, ...rest }) {
  parseRobloxOrigin(rest.origin instanceof URL ? rest.origin.href : rest.origin);
  const absDir = resolve(dir);
  await precheckOutputPaths({
    baseDir: absDir,
    mapPath: rest.mapPath,
    luauPath: rest.luauPath,
    manifestPaths: [join(absDir, "sounds.json")],
  });
  const files = await scanAudioFiles(absDir);
  if (!files.length) {
    throw new Error(`No supported audio files (.mp3, .ogg, .wav, .flac) found in ${absDir}`);
  }
  return runRobloxUpload({
    baseDir: absDir,
    files,
    manifestPaths: [join(absDir, "sounds.json")],
    ...rest,
  });
}

/** Batch-uploads an explicit list of local audio files to Roblox Open Cloud. */
export async function uploadRobloxFiles({ files: filePaths, ...rest }) {
  parseRobloxOrigin(rest.origin instanceof URL ? rest.origin.href : rest.origin);
  await precheckOutputPaths({
    baseDir: null,
    mapPath: rest.mapPath,
    luauPath: rest.luauPath,
  });
  const { files, baseDir, manifestPaths } = await loadAudioFiles(filePaths);
  return runRobloxUpload({
    baseDir,
    files,
    manifestPaths,
    ...rest,
  });
}
