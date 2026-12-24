// Thin dynamic CLI over https://sfxmint.com/mcp (Node 20+, zero dependencies).
//
// Why this exists:
// - Keeps agent context near zero tokens when idle (no 20-tool MCP schema permanently loaded).
// - Stays 100% synced with future server tools, parameter schemas, and workflow instructions
//   by querying live `tools/list`, `initialize`, and `tools/call` on the remote MCP endpoint.
// - Compacts noisy fields (e.g. 16-point waveform envelopes, redundant satisfied checks) by
//   default while preserving every decision-critical field: acoustics metrics, download URLs,
//   SHA-256 hashes, /listen preview guidance, and 429/402 connect or upgrade links.

import { CLI_VERSION, DEFAULT_ORIGIN, createFetcher, parseOrigin } from "./api.mjs";
import {
  LOCAL_TOOLS,
  LOCAL_TOOL_NAMES,
  VIDEO_PATH_TOOLS,
  VIDEO_UPLOAD_TIMEOUT_MS,
  augmentRemoteTool,
  callLocalTool,
  resolveVideoPathArgs,
} from "./local-tools.mjs";
import { PROTOCOL_VERSION } from "./mcp.mjs";

const DISCOVERY_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 60_000;

/** CLI-only control flags recognized by `sfxmint call` (never forwarded as tool arguments). */
const CALL_CONTROL_VALUE_FLAGS = new Set(["origin", "roblox-origin"]);
const CALL_CONTROL_BOOL_FLAGS = new Set(["raw", "json", "stdin", "help", "h"]);

function isValidTool(tool) {
  return (
    Boolean(tool) &&
    typeof tool === "object" &&
    !Array.isArray(tool) &&
    typeof tool.name === "string" &&
    tool.name.trim().length > 0 &&
    tool.inputSchema &&
    typeof tool.inputSchema === "object" &&
    !Array.isArray(tool.inputSchema)
  );
}

function endpointFor(origin, via) {
  const url = new URL("/mcp", parseOrigin(String(origin)));
  url.searchParams.set("via", via);
  return url;
}

/** Execute one live JSON-RPC 2.0 call against /mcp using the shared trusted-origin fetcher. */
export async function remoteMcpRequest(
  {
    origin = DEFAULT_ORIGIN,
    fetcher,
    apiKey = process.env.SFXMINT_API_KEY,
    internal = process.env.SFXMINT_INTERNAL === "1",
    version = CLI_VERSION ?? "0.0.0",
    timeoutMs = CALL_TIMEOUT_MS,
  } = {},
  method,
  params = {},
) {
  const parsedOrigin = parseOrigin(String(origin));
  const http =
    fetcher ??
    createFetcher({
      origin: parsedOrigin,
      apiKey,
      internal,
      version,
      timeoutMs,
    });
  const endpoint = endpointFor(parsedOrigin, http.via);
  const reply = await http.post(
    endpoint,
    { jsonrpc: "2.0", id: 1, method, params },
    { timeoutMs },
  );
  if (reply?.error) {
    const err = new Error(reply.error.message || "Remote MCP error");
    err.code = reply.error.code;
    err.remote = reply.error;
    throw err;
  }
  return { result: reply?.result, http, origin: parsedOrigin, latestCliVersion: http.state?.latestCliVersion ?? null };
}

/** Fetch the live merged tool catalog from remote /mcp + local-only tools (e.g. upload_to_roblox). */
export async function fetchLiveTools(opts = {}) {
  const { result, latestCliVersion } = await remoteMcpRequest(
    { ...opts, timeoutMs: opts.timeoutMs ?? DISCOVERY_TIMEOUT_MS },
    "tools/list",
    {},
  );
  if (opts.onLatestVersion && latestCliVersion) opts.onLatestVersion(latestCliVersion);
  const remoteTools = Array.isArray(result?.tools) ? result.tools : [];
  const merged = [];
  const seen = new Set();
  for (const tool of remoteTools) {
    if (!isValidTool(tool) || seen.has(tool.name) || LOCAL_TOOL_NAMES.has(tool.name)) continue;
    seen.add(tool.name);
    merged.push({ ...augmentRemoteTool(tool), _local: false });
  }
  for (const localTool of LOCAL_TOOLS) {
    if (seen.has(localTool.name)) continue;
    seen.add(localTool.name);
    merged.push({ ...localTool, _local: true });
  }
  return merged;
}

/** Fetch live server workflow instructions via `initialize`. */
export async function fetchLiveGuide(opts = {}) {
  const { result, latestCliVersion } = await remoteMcpRequest(
    { ...opts, timeoutMs: opts.timeoutMs ?? DISCOVERY_TIMEOUT_MS },
    "initialize",
    {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "sfxmint-cli", version: opts.version ?? CLI_VERSION ?? "0.0.0" },
    },
  );
  if (opts.onLatestVersion && latestCliVersion) opts.onLatestVersion(latestCliVersion);
  return {
    server: result?.serverInfo ?? { name: "sfxmint" },
    protocolVersion: result?.protocolVersion ?? PROTOCOL_VERSION,
    instructions: typeof result?.instructions === "string" ? result.instructions : "",
    latestCliVersion,
  };
}

/** First concise sentence of a tool description for the compact `sfxmint tools` directory. */
export function shortDescription(description, maxLen = 96) {
  const clean = String(description ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  const dot = clean.search(/\.\s/);
  const first = dot > 12 && dot <= maxLen ? clean.slice(0, dot + 1) : clean;
  if (first.length <= maxLen) return first;
  return `${first.slice(0, maxLen - 1).trimEnd()}…`;
}

/** Format `sfxmint tools` as a compact token-saving directory (~200-350 tokens for 20+ tools). */
export function formatToolsList(tools) {
  const width = Math.max(18, ...tools.map((t) => t.name.length + 2));
  const lines = [`SFXMint live tools (${tools.length}):`, ""];
  for (const tool of tools) {
    const tag = tool._local ? " [local]" : "";
    lines.push(`  ${tool.name.padEnd(width)}${shortDescription(tool.description)}${tag}`);
  }
  lines.push("");
  lines.push("Next: sfxmint help <tool>  |  sfxmint call <tool> '<json>'  |  sfxmint guide");
  return `${lines.join("\n")}\n`;
}

function formatSchemaType(prop) {
  if (!prop || typeof prop !== "object") return "any";
  if (Array.isArray(prop.enum) && prop.enum.length) {
    const shown = prop.enum.slice(0, 6).map((v) => JSON.stringify(v)).join("|");
    return prop.enum.length > 6 ? `${shown}|…` : shown;
  }
  if (prop.type === "array") {
    const itemType = prop.items?.type ?? "any";
    return `${itemType}[]`;
  }
  return String(prop.type ?? "any");
}

function exampleValueFor(prop) {
  if (!prop || typeof prop !== "object") return "...";
  if (Array.isArray(prop.enum) && prop.enum.length) return prop.enum[0];
  if (prop.type === "number" || prop.type === "integer") return prop.minimum ?? 1;
  if (prop.type === "boolean") return true;
  if (prop.type === "array") {
    if (prop.items?.type === "object" && prop.items.properties) {
      const obj = {};
      const req = Array.isArray(prop.items.required) ? prop.items.required : Object.keys(prop.items.properties).slice(0, 2);
      for (const k of req) obj[k] = exampleValueFor(prop.items.properties[k]);
      return [obj];
    }
    return [exampleValueFor(prop.items ?? { type: "string" })];
  }
  if (prop.type === "object") return {};
  return "...";
}

/** Format `sfxmint help <tool>` cleanly for both humans and coding agents. */
export function formatToolHelp(tool) {
  const schema = tool.inputSchema ?? {};
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const entries = Object.entries(props);
  const lines = [
    `${tool.name}${tool._local ? " [local]" : ""}`,
    String(tool.description ?? "").trim(),
    "",
  ];
  if (entries.length === 0) {
    lines.push("Parameters: none");
  } else {
    lines.push("Parameters (* required):");
    const width = Math.max(16, ...entries.map(([k]) => k.length + (required.has(k) ? 3 : 2)));
    for (const [key, prop] of entries) {
      const label = `${key}${required.has(key) ? "*" : ""}`;
      const type = formatSchemaType(prop);
      const desc = shortDescription(prop?.description ?? "", 110);
      lines.push(`  ${label.padEnd(width)} (${type}) ${desc}`.trimEnd());
      if (prop?.type === "array" && prop.items?.type === "object" && prop.items.properties) {
        const itemReq = new Set(Array.isArray(prop.items.required) ? prop.items.required : []);
        const itemParts = Object.entries(prop.items.properties).map(
          ([ik, ip]) => `${ik}${itemReq.has(ik) ? "*" : ""} (${formatSchemaType(ip)})`,
        );
        if (itemParts.length) {
          lines.push(`    item fields: ${itemParts.join(", ")}`);
        }
      }
    }
  }
  const example = {};
  for (const key of required) {
    example[key] = exampleValueFor(props[key]);
  }
  if (Object.keys(example).length === 0 && entries.length > 0) {
    const [firstKey, firstProp] = entries[0];
    example[firstKey] = exampleValueFor(firstProp);
  }
  lines.push("");
  lines.push(`Example: sfxmint call ${tool.name} '${JSON.stringify(example)}'`);
  return `${lines.join("\n")}\n`;
}

/** Compact one-line parameter hint appended on invalid-argument errors so agents self-correct in 1 turn. */
export function formatCompactParamHint(tool) {
  const props = tool?.inputSchema?.properties ?? {};
  const required = new Set(Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : []);
  const parts = Object.entries(props).map(
    ([k, p]) => `${k}${required.has(k) ? "*" : ""}:${formatSchemaType(p)}`,
  );
  return parts.length
    ? `Expected args for ${tool.name}: ${parts.join(", ")}\nRun: sfxmint help ${tool.name}`
    : `Run: sfxmint help ${tool.name}`;
}

function coerceFlagValue(raw) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  if ((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

/**
 * Parse `sfxmint call <tool> ['<json>' | - | --param value ...] [--raw] [--stdin] [--origin <url>]`.
 * Unknown flags are forwarded dynamically as tool parameters (kebab-case -> snake_case) so new
 * remote parameters work immediately without updating the CLI.
 */
export function parseCallArgv(argv, { stdinText } = {}) {
  const control = { raw: false, json: false, stdin: false, help: false, origin: undefined, robloxOrigin: undefined };
  let toolName = null;
  let positionalJson = null;
  const flagArgs = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-") {
      control.stdin = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      if (arg === "-h") {
        control.help = true;
      } else if (!toolName) {
        toolName = arg;
      } else if (positionalJson === null) {
        positionalJson = arg;
      } else {
        throw new Error(`Unexpected extra argument "${arg}". Pass JSON as one argument or use --key value flags.`);
      }
      continue;
    }
    const [rawName, inline] = arg.slice(2).split(/=(.*)/s);
    if (CALL_CONTROL_BOOL_FLAGS.has(rawName)) {
      if (rawName === "h") control.help = true;
      else control[rawName] = inline === undefined ? true : inline !== "false";
      continue;
    }
    if (CALL_CONTROL_VALUE_FLAGS.has(rawName)) {
      const val = inline !== undefined ? inline : argv[++i];
      if (val === undefined || (inline === undefined && val.startsWith("--"))) {
        throw new Error(`--${rawName} needs a value`);
      }
      if (rawName === "origin") control.origin = val;
      if (rawName === "roblox-origin") control.robloxOrigin = val;
      continue;
    }
    // Dynamic tool parameter: support --no-<flag> for booleans and kebab-case -> snake_case.
    if (rawName.startsWith("no-") && inline === undefined && rawName.length > 3) {
      const key = rawName.slice(3).replace(/-/g, "_");
      flagArgs[key] = false;
      continue;
    }
    const key = rawName.replace(/-/g, "_");
    if (inline !== undefined) {
      flagArgs[key] = coerceFlagValue(inline);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flagArgs[key] = true;
    } else {
      i++;
      flagArgs[key] = coerceFlagValue(next);
    }
  }

  let baseArgs = {};
  if (control.stdin) {
    const raw = String(stdinText ?? "").trim();
    if (raw) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Invalid JSON on stdin: ${err.message}`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Stdin JSON must be a JSON object of tool arguments.");
      }
      baseArgs = parsed;
    }
  }
  if (positionalJson !== null) {
    let parsed;
    try {
      parsed = JSON.parse(positionalJson);
    } catch (err) {
      throw new Error(`Invalid JSON argument: ${err.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Tool arguments must be a JSON object, e.g. '{\"q\":\"coin\"}'.");
    }
    baseArgs = { ...baseArgs, ...parsed };
  }

  return {
    toolName,
    args: { ...baseArgs, ...flagArgs },
    control,
  };
}

/**
 * Strip noisy high-token visual/boilerplate fields while strictly preserving every decision-critical
 * field: acoustics timing/loudness/character, download URLs, SHA-256 format_metadata, /listen URLs
 * & user_message/next guidance, AI order status/takes, and 429/402 connect or upgrade links.
 */
export function compactPayload(value) {
  if (Array.isArray(value)) {
    return value.map(compactPayload);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === "unverified_requirements" && Array.isArray(val) && val.length === 0) {
      continue;
    }
    if (key === "checks" && Array.isArray(val) && val.every((c) => c && c.state === "satisfied")) {
      continue;
    }
    if (key === "acoustics" && val && typeof val === "object" && !Array.isArray(val)) {
      const compactAcoustics = {};
      for (const [ak, av] of Object.entries(val)) {
        // Drop 16-number visual sparkline and redundant band percentages; keep onset/peak/loudness/character.
        if (ak === "envelope" || ak === "bands") continue;
        compactAcoustics[ak] = av;
      }
      out[key] = compactAcoustics;
      continue;
    }
    if (key === "tags" && Array.isArray(val) && val.length > 6) {
      out[key] = val.slice(0, 6);
      continue;
    }
    out[key] = compactPayload(val);
  }
  return out;
}

/** Extract text / JSON from an MCP tools/call result and apply optional compaction. */
export function formatCallOutput(mcpResult, { raw = false } = {}) {
  if (raw) {
    return `${JSON.stringify(mcpResult, null, 2)}\n`;
  }
  const blocks = Array.isArray(mcpResult?.content) ? mcpResult.content : [];
  if (blocks.length === 1 && blocks[0]?.type === "text" && typeof blocks[0].text === "string") {
    const text = blocks[0].text;
    try {
      const parsed = JSON.parse(text);
      return `${JSON.stringify(compactPayload(parsed))}\n`;
    } catch {
      return text.endsWith("\n") ? text : `${text}\n`;
    }
  }
  return `${JSON.stringify(compactPayload(mcpResult))}\n`;
}

/** Coerce string-typed schema fields for local tools (e.g. --user-id 12345 -> "12345"). */
function alignLocalSchemaTypes(tool, args) {
  const props = tool?.inputSchema?.properties ?? {};
  const aligned = { ...args };
  for (const [key, val] of Object.entries(aligned)) {
    if (props[key]?.type === "string" && typeof val === "number") {
      aligned[key] = String(val);
    }
  }
  return aligned;
}

/** Execute `sfxmint call <tool> ...` against local tools or live remote /mcp. */
export async function executeDynamicCall({
  toolName,
  args = {},
  origin = DEFAULT_ORIGIN,
  robloxOrigin,
  fetcher,
  apiKey = process.env.SFXMINT_API_KEY,
  internal = process.env.SFXMINT_INTERNAL === "1",
  version = CLI_VERSION ?? "0.0.0",
  env = process.env,
  robloxFetch,
  robloxPollIntervalMs,
  robloxTimeoutMs,
  robloxSleep,
} = {}) {
  if (!toolName) {
    throw new Error("Missing tool name. Run: sfxmint tools");
  }
  const parsedOrigin = parseOrigin(String(origin));
  if (LOCAL_TOOL_NAMES.has(toolName)) {
    const localTool = LOCAL_TOOLS.find((t) => t.name === toolName);
    const result = await callLocalTool(toolName, alignLocalSchemaTypes(localTool, args), {
      env,
      robloxOrigin,
      fetchImpl: robloxFetch,
      pollIntervalMs: robloxPollIntervalMs,
      timeoutMs: robloxTimeoutMs,
      sleep: robloxSleep,
    });
    return { result, isError: Boolean(result?.isError) };
  }

  const http =
    fetcher ??
    createFetcher({
      origin: parsedOrigin,
      apiKey,
      internal,
      version,
      timeoutMs: CALL_TIMEOUT_MS,
    });

  let forwardedArgs = args;
  if (Object.hasOwn(VIDEO_PATH_TOOLS, toolName)) {
    const prepared = await resolveVideoPathArgs(toolName, forwardedArgs, {
      http,
      origin: parsedOrigin,
      uploadTimeoutMs: VIDEO_UPLOAD_TIMEOUT_MS,
    });
    if (!prepared.ok) {
      return { result: prepared.result, isError: true };
    }
    forwardedArgs = prepared.arguments;
  }

  try {
    const { result } = await remoteMcpRequest(
      { origin: parsedOrigin, fetcher: http, version, timeoutMs: CALL_TIMEOUT_MS },
      "tools/call",
      { name: toolName, arguments: forwardedArgs },
    );
    let isError = Boolean(result?.isError);
    // Remote /mcp also returns structured error JSON objects inside content[0].text on parameter errors.
    if (!isError && Array.isArray(result?.content) && typeof result.content[0]?.text === "string") {
      try {
        const parsed = JSON.parse(result.content[0].text);
        if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
          isError = true;
        }
      } catch {
        // Plain text tool output.
      }
    }
    let paramHint = null;
    if (isError) {
      try {
        const live = await fetchLiveTools({ origin: parsedOrigin, fetcher: http, version });
        const matched = live.find((t) => t.name === toolName);
        if (matched) paramHint = formatCompactParamHint(matched);
      } catch {
        // Best-effort hint only.
      }
    }
    return { result, isError, paramHint, latestCliVersion: http.state?.latestCliVersion ?? null };
  } catch (err) {
    // On -32602 invalid params or unknown tool (never on 429 rate/limit responses), append a compact
    // live parameter hint so the agent self-corrects in 1 turn without guessing.
    const isParamOrToolErr =
      err.status !== 429 &&
      (err.code === -32602 || /invalid|unknown tool|missing|must be|required/i.test(String(err.message ?? "")));
    let hint = "";
    if (isParamOrToolErr) {
      try {
        const live = await fetchLiveTools({ origin: parsedOrigin, fetcher: http, version });
        const matched = live.find((t) => t.name === toolName);
        if (matched) {
          hint = `\n${formatCompactParamHint(matched)}`;
        } else {
          hint = `\nUnknown tool "${toolName}". Available: ${live.map((t) => t.name).join(", ")}`;
        }
      } catch {
        // Keep original remote error if discovery fails.
      }
    }
    const wrapped = new Error(`${err.message}${hint}`);
    wrapped.code = err.code;
    wrapped.status = err.status;
    wrapped.remote = err.remote;
    throw wrapped;
  }
}
