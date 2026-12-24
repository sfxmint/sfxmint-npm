// Local-only MCP tools and local file auto-upload wrappers for `npx sfxmint mcp`.
//
// Security invariants:
// - ROBLOX_OPEN_CLOUD_KEY is read ONLY from process.env (never from tool arguments) and sent ONLY
//   to parseRobloxOrigin()-validated https://apis.roblox.com (or loopback in tests).
// - Local filesystem paths (video_path) are stripped before forwarding calls to remote /mcp.

import { constants as fsConstants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import {
  ROBLOX_API_ORIGIN,
  parseCreator,
  parseRobloxOrigin,
  uploadRobloxDir,
  uploadRobloxFiles,
} from "./roblox.mjs";

export const VIDEO_SPOT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB (matches remote spot_video_sfx upload_token limit)
export const VIDEO_FOLEY_MAX_BYTES = 95 * 1024 * 1024; // 95 MB (matches remote POST /api/v1/tools/video-upload limit)
export const VIDEO_UPLOAD_TIMEOUT_MS = 180_000;

export const VIDEO_MIME = Object.freeze({
  ".mp4": "video/mp4",
  ".webm": "video/webm",
});

export const VIDEO_PATH_TOOLS = Object.freeze({
  spot_video_sfx: Object.freeze({
    maxBytes: VIDEO_SPOT_MAX_BYTES,
    maxLabel: "5 MB",
    description:
      "Local path to an .mp4 or .webm clip (<= 5 MB); automatically uploaded to SFXMint temporary storage via POST /api/v1/tools/video-upload to obtain upload_token.",
  }),
  generate_video_audio: Object.freeze({
    maxBytes: VIDEO_FOLEY_MAX_BYTES,
    maxLabel: "95 MB",
    description:
      "Local path to an .mp4 or .webm clip (<= 95 MB); automatically uploaded to SFXMint temporary storage via POST /api/v1/tools/video-upload to obtain upload_token.",
  }),
});

const ROBLOX_ALLOWED_ARGS = new Set([
  "directory",
  "files",
  "user_id",
  "group_id",
  "luau_out",
  "map_out",
  "dry_run",
]);

const FORBIDDEN_CREDENTIAL_KEY_RE = /(api[_-]?key|open[_-]?cloud[_-]?key|roblox[_-]?key|^key$|token|secret|auth)/i;

export const UPLOAD_TO_ROBLOX_TOOL = Object.freeze({
  name: "upload_to_roblox",
  description:
    "Upload local audio files (.mp3, .wav, .ogg, .flac) directly from this machine to Roblox Open Cloud Assets API v1 using the local ROBLOX_OPEN_CLOUD_KEY environment variable, deduplicating by SHA-256 per creator in roblox-assets.json and generating a Rojo-ready SoundConfig.luau module with rbxassetid:// URIs.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      directory: {
        type: "string",
        description:
          "Local directory containing .mp3, .wav, .ogg, or .flac files (or path to a sounds.json manifest in that directory).",
      },
      files: {
        type: "array",
        items: { type: "string" },
        description:
          "Explicit list of local audio file paths to upload when directory is not provided.",
      },
      user_id: {
        type: "string",
        description: "Numeric Roblox user ID for asset creation (falls back to ROBLOX_USER_ID).",
      },
      group_id: {
        type: "string",
        description: "Numeric Roblox group ID for asset creation (falls back to ROBLOX_GROUP_ID).",
      },
      luau_out: {
        type: "string",
        description: "Optional output path for the generated SoundConfig.luau module.",
      },
      map_out: {
        type: "string",
        description: "Optional output path for the roblox-assets.json SHA-256 deduplication map.",
      },
      dry_run: {
        type: "boolean",
        description:
          "Validate files, check SHA-256 cache/deduplication, and preview uploads without calling the Roblox API (default: false).",
      },
    },
  },
  annotations: Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  }),
});

export const LOCAL_TOOLS = Object.freeze([UPLOAD_TO_ROBLOX_TOOL]);
export const LOCAL_TOOL_NAMES = new Set(LOCAL_TOOLS.map((tool) => tool.name));

function mcpJson(payload, { isError = false } = {}) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

function sanitizeSecret(text, secret) {
  const str = String(text ?? "");
  return secret ? str.replaceAll(secret, "[REDACTED]") : str;
}

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Augments remote video tools (`spot_video_sfx`, `generate_video_audio`) locally with an optional
 * `video_path` input parameter and relaxes `upload_token` from `required` when present.
 */
export function augmentRemoteTool(tool) {
  if (!tool || !Object.hasOwn(VIDEO_PATH_TOOLS, tool.name)) return tool;
  const cfg = VIDEO_PATH_TOOLS[tool.name];
  const schema = tool.inputSchema ?? { type: "object", properties: {} };
  const properties = {
    ...(schema.properties ?? {}),
    video_path: {
      type: "string",
      description: cfg.description,
    },
  };
  const nextSchema = {
    ...schema,
    properties,
  };
  if (Array.isArray(schema.required)) {
    const remaining = schema.required.filter((req) => req !== "upload_token");
    if (remaining.length > 0) {
      nextSchema.required = remaining;
    } else {
      delete nextSchema.required;
    }
  }
  return {
    ...tool,
    inputSchema: nextSchema,
  };
}

/**
 * Local MCP handler for `upload_to_roblox`.
 * Never accepts credentials in `rawArgs`, never throws unhandled exceptions, and enforces
 * `parseRobloxOrigin()` before any network request.
 */
export async function handleUploadToRoblox(rawArgs, options = {}) {
  const env = options.env ?? process.env;
  const apiKey = typeof env.ROBLOX_OPEN_CLOUD_KEY === "string" ? env.ROBLOX_OPEN_CLOUD_KEY.trim() : "";

  try {
    if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
      return mcpJson(
        { error: "invalid_arguments", message: "upload_to_roblox arguments must be an object." },
        { isError: true },
      );
    }
    const args = rawArgs ?? {};

    for (const key of Object.keys(args)) {
      if (FORBIDDEN_CREDENTIAL_KEY_RE.test(key)) {
        return mcpJson(
          {
            error: "forbidden_parameter",
            message:
              "API keys are not accepted in upload_to_roblox tool arguments. Set ROBLOX_OPEN_CLOUD_KEY in your local environment instead so credentials stay out of chat logs.",
          },
          { isError: true },
        );
      }
      if (!ROBLOX_ALLOWED_ARGS.has(key)) {
        return mcpJson(
          {
            error: "invalid_arguments",
            message: `Unknown parameter "${key}". Allowed parameters: ${[...ROBLOX_ALLOWED_ARGS].join(", ")}.`,
          },
          { isError: true },
        );
      }
    }

    if (args.directory !== undefined && (typeof args.directory !== "string" || !args.directory.trim())) {
      return mcpJson(
        { error: "invalid_arguments", message: "directory must be a non-empty string path." },
        { isError: true },
      );
    }
    if (
      args.files !== undefined &&
      (!Array.isArray(args.files) || args.files.length === 0 || !args.files.every((f) => typeof f === "string" && f.trim()))
    ) {
      return mcpJson(
        { error: "invalid_arguments", message: "files must be a non-empty array of local file paths." },
        { isError: true },
      );
    }
    if (args.user_id !== undefined && (typeof args.user_id !== "string" || !args.user_id.trim())) {
      return mcpJson(
        { error: "invalid_arguments", message: "user_id must be a numeric string (e.g. \"123456\")." },
        { isError: true },
      );
    }
    if (args.group_id !== undefined && (typeof args.group_id !== "string" || !args.group_id.trim())) {
      return mcpJson(
        { error: "invalid_arguments", message: "group_id must be a numeric string (e.g. \"987654\")." },
        { isError: true },
      );
    }
    if (args.luau_out !== undefined && (typeof args.luau_out !== "string" || !args.luau_out.trim())) {
      return mcpJson(
        { error: "invalid_arguments", message: "luau_out must be a non-empty string file path." },
        { isError: true },
      );
    }
    if (args.map_out !== undefined && (typeof args.map_out !== "string" || !args.map_out.trim())) {
      return mcpJson(
        { error: "invalid_arguments", message: "map_out must be a non-empty string file path." },
        { isError: true },
      );
    }
    if (args.dry_run !== undefined && typeof args.dry_run !== "boolean") {
      return mcpJson(
        { error: "invalid_arguments", message: "dry_run must be a boolean." },
        { isError: true },
      );
    }

    const hasDir = args.directory !== undefined;
    const hasFiles = args.files !== undefined;
    if (!hasDir && !hasFiles) {
      return mcpJson(
        {
          error: "missing_input",
          message:
            "Provide either directory (folder of .mp3/.wav/.ogg/.flac files or sounds.json) or files (array of local audio file paths).",
        },
        { isError: true },
      );
    }
    if (hasDir && hasFiles) {
      return mcpJson(
        { error: "ambiguous_input", message: "Provide either directory or files, not both." },
        { isError: true },
      );
    }

    let safeOrigin;
    try {
      const rawOrigin =
        (options.robloxOrigin instanceof URL ? options.robloxOrigin.href : String(options.robloxOrigin ?? "").trim()) ||
        String(env.ROBLOX_API_ORIGIN ?? "").trim() ||
        ROBLOX_API_ORIGIN;
      safeOrigin = parseRobloxOrigin(rawOrigin);
    } catch (err) {
      return mcpJson(
        { error: "untrusted_origin", message: sanitizeSecret(err?.message ?? String(err), apiKey) },
        { isError: true },
      );
    }

    // Only fall back to env creator variables when the caller omitted both user_id and group_id,
    // so an explicit group_id does not conflict with a default ROBLOX_USER_ID in the environment.
    const explicitCreator = args.user_id !== undefined || args.group_id !== undefined;
    let creator;
    try {
      creator = parseCreator({
        userId: explicitCreator ? args.user_id : env.ROBLOX_USER_ID,
        groupId: explicitCreator ? args.group_id : env.ROBLOX_GROUP_ID,
      });
    } catch (err) {
      const msg = String(err?.message ?? err)
        .replaceAll("--user <userId>", "user_id")
        .replaceAll("--group <groupId>", "group_id")
        .replaceAll("--user", "user_id")
        .replaceAll("--group", "group_id");
      return mcpJson(
        { error: "invalid_creator", message: msg },
        { isError: true },
      );
    }

    const dryRun = args.dry_run === true;
    if (!dryRun && !apiKey) {
      return mcpJson(
        {
          error: "missing_roblox_api_key",
          message:
            "Missing ROBLOX_OPEN_CLOUD_KEY environment variable. Create an Open Cloud API key with Assets (Write) permission in Roblox Creator Hub and set ROBLOX_OPEN_CLOUD_KEY in your local environment (or pass dry_run: true to preview without uploading).",
        },
        { isError: true },
      );
    }

    const sharedOpts = {
      creator,
      apiKey,
      mapPath: args.map_out?.trim(),
      luauPath: args.luau_out?.trim(),
      origin: safeOrigin,
      dryRun,
      fetchImpl: options.fetchImpl,
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
      sleep: options.sleep,
    };

    let res;
    if (hasDir) {
      const absTarget = resolve(args.directory.trim());
      let st;
      try {
        st = await stat(absTarget);
      } catch (err) {
        if (err?.code === "ENOENT") {
          return mcpJson(
            { error: "directory_not_found", message: `Directory not found: ${args.directory.trim()}` },
            { isError: true },
          );
        }
        throw err;
      }
      let targetDir = absTarget;
      if (st.isFile()) {
        if (basename(absTarget).toLowerCase() === "sounds.json") {
          targetDir = dirname(absTarget);
        } else {
          return mcpJson(
            {
              error: "invalid_directory",
              message: `directory must be a folder (or sounds.json manifest), not a file: ${args.directory.trim()}. Use the files parameter for individual audio files.`,
            },
            { isError: true },
          );
        }
      } else if (!st.isDirectory()) {
        return mcpJson(
          { error: "invalid_directory", message: `Path is not a directory: ${args.directory.trim()}` },
          { isError: true },
        );
      }
      res = await uploadRobloxDir({ dir: targetDir, ...sharedOpts });
    } else {
      res = await uploadRobloxFiles({ files: args.files, ...sharedOpts });
    }

    const summary = {
      uploaded: res.uploaded.length,
      resumed: res.resumed.length,
      skipped: res.skipped.length,
    };

    if (res.failed) {
      return mcpJson(
        {
          ok: false,
          error: "roblox_upload_failed",
          message: sanitizeSecret(res.failed.message, apiKey),
          failed: {
            ...res.failed,
            message: sanitizeSecret(res.failed.message, apiKey),
          },
          dir: res.dir,
          creator: res.creator,
          dry_run: res.dryRun,
          map_path: res.mapPath,
          luau_path: res.luauPath,
          summary,
          uploaded: res.uploaded,
          resumed: res.resumed,
          skipped: res.skipped,
        },
        { isError: true },
      );
    }

    return mcpJson({
      ok: true,
      dir: res.dir,
      creator: res.creator,
      dry_run: res.dryRun,
      map_path: res.mapPath,
      luau_path: res.luauPath,
      summary,
      uploaded: res.uploaded,
      resumed: res.resumed,
      skipped: res.skipped,
      assets: res.assets,
    });
  } catch (err) {
    const rawMsg = sanitizeSecret(err instanceof Error ? err.message : String(err), apiKey);
    const normalizedMsg = rawMsg.replace(/--map\b/g, "map_out").replace(/--luau\b/g, "luau_out");
    return mcpJson(
      {
        error: "roblox_upload_error",
        message: normalizedMsg,
      },
      { isError: true },
    );
  }
}

export async function callLocalTool(name, args, options = {}) {
  if (name === UPLOAD_TO_ROBLOX_TOOL.name) {
    return handleUploadToRoblox(args, options);
  }
  return mcpJson(
    { error: "unknown_local_tool", message: `Unknown local tool: ${name}` },
    { isError: true },
  );
}

function videoTooLargeError(toolName, cfg, sizeBytes) {
  const hint =
    toolName === "spot_video_sfx"
      ? " Pass timestamped storyboard frames for larger clips, or use generate_video_audio (up to 95 MB)."
      : "";
  return {
    ok: false,
    result: mcpJson(
      {
        error: "video_too_large",
        message: `Video file (${formatMb(sizeBytes)}) exceeds the ${cfg.maxLabel} limit for ${toolName}.${hint}`,
      },
      { isError: true },
    ),
  };
}

async function readBoundedFile(fh, maxBytes) {
  const cap = maxBytes + 1;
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
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

/**
 * Resolves `video_path` on `spot_video_sfx` and `generate_video_audio`:
 * validates the local MP4/WebM file, uploads it to `POST /api/v1/tools/video-upload`,
 * injects the resulting `upload_token`, and strips `video_path` before forwarding to `/mcp`.
 */
export async function resolveVideoPathArgs(
  toolName,
  rawArgs,
  { http, origin, uploadTimeoutMs = VIDEO_UPLOAD_TIMEOUT_MS },
) {
  const cfg = VIDEO_PATH_TOOLS[toolName];
  if (!cfg) {
    return { ok: true, arguments: rawArgs ?? {} };
  }
  if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    return { ok: true, arguments: rawArgs };
  }
  const nextArgs = { ...(rawArgs ?? {}) };
  const hasVideoPath = Object.hasOwn(nextArgs, "video_path") && nextArgs.video_path !== undefined && nextArgs.video_path !== null;
  const hasUploadToken = typeof nextArgs.upload_token === "string" && nextArgs.upload_token.trim().length > 0;
  const hasAlternativeSpotInput =
    toolName === "spot_video_sfx" &&
    ((Array.isArray(nextArgs.frames) && nextArgs.frames.length > 0) ||
      (typeof nextArgs.video_data_url === "string" && nextArgs.video_data_url.trim().length > 0));

  if (!hasVideoPath) {
    delete nextArgs.video_path;
    return { ok: true, arguments: nextArgs };
  }

  // Always strip video_path so local filesystem paths are never forwarded to the remote server.
  const rawPath = nextArgs.video_path;
  delete nextArgs.video_path;

  if (hasUploadToken || hasAlternativeSpotInput) {
    return { ok: true, arguments: nextArgs };
  }

  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return {
      ok: false,
      result: mcpJson(
        {
          error: "invalid_video_path",
          message: "video_path must be a non-empty local path to an .mp4 or .webm file.",
        },
        { isError: true },
      ),
    };
  }

  if (!http?.hasKey) {
    return {
      ok: false,
      result: mcpJson(
        {
          error: "api_key_required",
          message:
            "Uploading a local video via video_path requires SFXMINT_API_KEY to be set in your environment. Create a key at https://sfxmint.com/dashboard/keys.",
        },
        { isError: true },
      ),
    };
  }

  const trimmedPath = rawPath.trim();
  const absPath = resolve(trimmedPath);
  const ext = extname(absPath).toLowerCase();
  const contentType = VIDEO_MIME[ext] ?? null;

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  let fh;
  let bytes;
  try {
    try {
      fh = await open(absPath, openFlags);
    } catch (err) {
      if (err?.code === "EISDIR") {
        return {
          ok: false,
          result: mcpJson(
            { error: "invalid_video_path", message: "video_path must point to a regular file, not a directory." },
            { isError: true },
          ),
        };
      }
      if (!contentType) {
        return {
          ok: false,
          result: mcpJson(
            {
              error: "invalid_video_format",
              message: `Unsupported video format "${ext || "(none)"}". Only .mp4 and .webm files are supported.`,
            },
            { isError: true },
          ),
        };
      }
      if (err?.code === "ENOENT") {
        return {
          ok: false,
          result: mcpJson(
            { error: "video_not_found", message: `Video file not found: ${trimmedPath}` },
            { isError: true },
          ),
        };
      }
      return {
        ok: false,
        result: mcpJson(
          { error: "video_read_error", message: `Could not access video file: ${err?.message ?? String(err)}` },
          { isError: true },
        ),
      };
    }

    const st = await fh.stat();
    if (!st.isFile()) {
      return {
        ok: false,
        result: mcpJson(
          { error: "invalid_video_path", message: "video_path must point to a regular file, not a directory." },
          { isError: true },
        ),
      };
    }

    if (!contentType) {
      return {
        ok: false,
        result: mcpJson(
          {
            error: "invalid_video_format",
            message: `Unsupported video format "${ext || "(none)"}". Only .mp4 and .webm files are supported.`,
          },
          { isError: true },
        ),
      };
    }

    if (st.size <= 0) {
      return {
        ok: false,
        result: mcpJson(
          { error: "empty_video_file", message: "Video file is empty (0 bytes)." },
          { isError: true },
        ),
      };
    }

    if (st.size > cfg.maxBytes) {
      return videoTooLargeError(toolName, cfg, st.size);
    }

    bytes = await readBoundedFile(fh, cfg.maxBytes);
  } catch (err) {
    return {
      ok: false,
      result: mcpJson(
        { error: "video_read_error", message: `Could not read video file: ${err?.message ?? String(err)}` },
        { isError: true },
      ),
    };
  } finally {
    await fh?.close().catch(() => {});
  }

  if (bytes.byteLength <= 0) {
    return {
      ok: false,
      result: mcpJson(
        { error: "empty_video_file", message: "Video file is empty (0 bytes)." },
        { isError: true },
      ),
    };
  }

  if (bytes.byteLength > cfg.maxBytes) {
    return videoTooLargeError(toolName, cfg, bytes.byteLength);
  }

  if (typeof http?.postBinary !== "function") {
    return {
      ok: false,
      result: mcpJson(
        {
          error: "video_upload_unavailable",
          message: "Configured HTTP client does not support binary video uploads.",
        },
        { isError: true },
      ),
    };
  }

  const uploadUrl = new URL("/api/v1/tools/video-upload", origin);
  if (http.via) uploadUrl.searchParams.set("via", http.via);

  let uploadReply;
  try {
    uploadReply = await http.postBinary(uploadUrl, bytes, {
      contentType,
      timeoutMs: uploadTimeoutMs,
    });
  } catch (err) {
    const remoteCode = typeof err?.body?.error === "string" ? err.body.error : "video_upload_failed";
    const remoteMsg =
      typeof err?.body?.message === "string" && err.body.message.trim()
        ? err.body.message.trim()
        : `Video upload failed (${err instanceof Error ? err.message : String(err)}).`;
    return {
      ok: false,
      result: mcpJson(
        {
          error: remoteCode,
          ...(err?.status ? { status: err.status } : {}),
          message: remoteMsg,
        },
        { isError: true },
      ),
    };
  }

  const uploadToken = typeof uploadReply?.upload_token === "string" ? uploadReply.upload_token.trim() : "";
  if (!uploadToken) {
    return {
      ok: false,
      result: mcpJson(
        {
          error: "video_upload_failed",
          message: "SFXMint video upload response did not include an upload_token.",
        },
        { isError: true },
      ),
    };
  }

  nextArgs.upload_token = uploadToken;
  return { ok: true, arguments: nextArgs };
}
