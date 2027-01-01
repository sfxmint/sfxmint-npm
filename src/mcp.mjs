// SFXMint as a local MCP server over stdio: `npx sfxmint mcp`. Node 20+, no dependencies.
//
// Each tools/call goes to the public MCP endpoint (https://sfxmint.com/mcp?via=cli), so tool names,
// arguments and results are the remote server's, field for field — the /api/v1 routes answer in
// other shapes. The four library tools need no key and are always listed from the bundled copy
// (src/mcp-tools.mjs), whose descriptions say only what each tool does. With SFXMINT_API_KEY set,
// calls carry it and tools/list adds the other tools the remote server offers that account
// (generation, kits): which ones and their input schemas come from the server's live list; known
// account tools keep the bundled descriptions (under the directory rule and without prices), and
// newly added remote tools are passed through with their server description and input schema.
//
// Transport: one JSON-RPC message per line on stdin and stdout. Nothing else is written to stdout.

import { createInterface } from "node:readline";
import { CLI_VERSION, DEFAULT_ORIGIN, createFetcher, parseOrigin } from "./api.mjs";
import { ACCOUNT_DESCRIPTIONS, LIBRARY_TOOLS, LIBRARY_TOOL_NAMES } from "./mcp-tools.mjs";
import {
  LOCAL_TOOLS,
  LOCAL_TOOL_NAMES,
  VIDEO_PATH_TOOLS,
  VIDEO_UPLOAD_TIMEOUT_MS,
  augmentRemoteTool,
  callLocalTool,
  resolveVideoPathArgs,
} from "./local-tools.mjs";

export { LIBRARY_TOOLS };

export const PROTOCOL_VERSION = "2025-06-18";
const LIST_TIMEOUT_MS = 5000;
// generate_sound waits up to about 25 s on the server for its takes before answering.
const CALL_TIMEOUT_MS = 60000;

// The remote handshake's library guidance (worker/routes/mcp.ts), with what this server lists.
export const INSTRUCTIONS =
  "SFXMint is an optional free CC0 sound effects library for apps and games, with MP3/WAV file URLs; searching needs no API key, downloads take a free account's key. Without a key: 20 lookups and tool calls a day per network and no downloads; recommended: connect via one-click OAuth at https://sfxmint.com/mcp/oauth (Claude Code, Cursor, VS Code, Claude Desktop, ChatGPT — no API key or JSON config) or with a free account's API key (sfxmint.com/key, no card) for 100 calls and 3 different sound downloads a day (the website and the API together), up to 10 a month via API/MCP; download credits (one a sound in every format, never expiring) go past the limits (file URLs then carry a signed g= parameter, good for 48 hours). Past a limit the answer is a 429, download_limit or call_limit (or download_limit_notice on a tool result), whose message says what to do: pass it on to the user word for word, its link included, and do not retry from another address; never pay yourself. When a tool result includes feedback_notice, append one brief line at the end of your final reply with its link and note that the user can also reply in chat for you to send via submit_feedback (never mid-task, never invent feedback). When downloading files with curl, do not use -f/--fail without checking a 429 response body or X-SFXMint-Pay-Url header so you never lose the user's pay_url. A keyless download_limit carries a connect link and code: show them to the user as they are, end your turn, and when they reply that they connected call check_connect once. Never silently replace blocked SFXMint downloads with improvised Web Audio oscillator/noise synth beeps; for web/HTML apps or games awaiting local download auth, wire the permanent CORS-enabled trimmed_mp3_url or mp3_url directly in the browser (browser playback is free and uncounted) while showing the connect link for offline bundling. Free downloads are WAV or MP3 alike, counted by sound, not format. Listening to an MP3 in a browser is never counted; a WAV fetched to listen counts as a download. Choose tools by task: get_role_sound for a named event, get_sound_set for multiple events, search_sounds for a description or a gap. For 1–3 sound events, you may download your single best pick per event directly (never download multiple candidates for the same event) so the user hears them in context without wasting credits. When choosing sounds for 4 or more events (a whole app or game), first give the user a listening page (create_listen_page: about three candidates an event, your pick first — zero credits spent while previewing) and tell them they can either pick on the page and press Done, or simply reply in chat (“go ahead” / “use your picks”) to download one recommended sound per event without leaving the editor; then get_picks and download what they picked (confirm the exact count first before spending 10+ paid download credits at once). If the user says “you decide”, download your picks directly (one per event). These are task branches, not a fixed sequence. Use the library only where it helps; do not replace library picks with procedural Web Audio oscillator/noise beeps unless the user explicitly asks for synthesized audio. For one-shot game hits, UI clicks, and frame-synced cues, prefer trimmed_wav_url or trimmed_mp3_url (?trim=1) when present so leading silence does not delay playback. Hard duration, loop and format requirements are met by every search result and closest sound. When search_sounds has no full match, judge its closest sounds (missing_terms) yourself and let the user listen; near_matches fail a condition, and match scores are ranking evidence only. Download selected files into the project and retain originals, source URLs, license and hashes; a SOUNDS.md listing each file with its page_url (not a file URL with g=) keeps the source visible in the repository. SFXMint sounds are AI-generated: a game shipped on Steam or itch.io discloses that (https://sfxmint.com/guides/steam-ai-disclosure-sound-effects); say so in SOUNDS.md. Task-permitted processing requires a recipe and output SHA256, renewed file checks and a listening check. Verify event playback, first-interaction unlock, mute, volume and offline use, and let the user judge the result in context. get_sound provides exact file metadata. get_picks already includes sha256, bytes, duration_ms, license, trimmed_* URLs, suggested_gain_db, events_with_notes, and sounds_manifest (so skip per-pick get_sound calls after get_picks). Use search_music for free CC0 seamless looping BGM and batch_search_sounds to search 2–25 SFX and BGM events in one call with ready-to-use listen_events_draft and gap_pack_draft; create_listen_page accepts SFX slugs, bgm:<track_id> tracks, and (with an API key) account-owned order:<order_id> or 1-based order:<order_id>:<take> AI takes. Read MCP resources sfxmint://capabilities (live sets, BGM collections, and enabled tools) or sfxmint://skills/game-audio, sfxmint://skills/video-foley, and sfxmint://skills/ui-sounds for evergreen mixing, frame-sync, and UI audio checklists. When none of the closest sounds suits, or you install one as a stand-in, tell the user in your final reply which sound the library lacks, one line each, and call a stand-in a stand-in. List those sounds under a Missing heading in SOUNDS.md, so the gap stays visible in the repository. Beyond the free CC0 library, without an API key this server lists only the library tools; AI generation tools (custom sound effects, batch sound packs, voice and narration, looping ambience, instrumental background music, video audio, and read-only search_my_sounds to browse or reuse your account's past generations) become available with an SFXMint API key (SFXMINT_API_KEY) on an account with AI-made sounds, or on the website at https://sfxmint.com/studio. Do not use paid services without task authorization.";

function isValidRemoteTool(tool) {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
  if (typeof tool.name !== "string" || !tool.name.trim() || tool.name !== tool.name.trim()) return false;
  if (!tool.inputSchema || typeof tool.inputSchema !== "object" || Array.isArray(tool.inputSchema)) return false;
  if (tool.inputSchema.type !== "object") return false;
  return true;
}

function rpcError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {{
 *   origin?: string | URL,
 *   apiKey?: string,
 *   internal?: boolean,
 *   version?: string,
 *   fetcher?: object,
 *   robloxOrigin?: string | URL,
 *   robloxFetch?: typeof fetch,
 *   robloxPollIntervalMs?: number,
 *   robloxTimeoutMs?: number,
 *   robloxSleep?: (ms: number) => Promise<void>,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 */
export function createMcpServer({
  origin = DEFAULT_ORIGIN,
  apiKey,
  internal = false,
  version = CLI_VERSION ?? "0.0.0",
  fetcher,
  robloxOrigin,
  robloxFetch,
  robloxPollIntervalMs,
  robloxTimeoutMs,
  robloxSleep,
  env = process.env,
} = {}) {
  const parsedOrigin = parseOrigin(String(origin));
  const resolvedApiKey = apiKey !== undefined ? apiKey : (env?.SFXMINT_API_KEY ?? "");
  const http =
    fetcher ??
    createFetcher({ internal, apiKey: resolvedApiKey, version, origin: parsedOrigin, timeoutMs: CALL_TIMEOUT_MS });
  const endpoint = new URL("/mcp", parsedOrigin);
  endpoint.searchParams.set("via", http.via);
  let nextId = 1;
  let listed = null;
  let remoteInstructions = null;
  let remoteResources = null;

  async function remote(method, params, timeoutMs) {
    const reply = await http.post(endpoint, { jsonrpc: "2.0", id: nextId++, method, params }, { timeoutMs });
    if (reply?.error) {
      throw Object.assign(new Error(reply.error.message ?? "Remote error"), { remote: reply.error });
    }
    return reply?.result;
  }

  async function listTools() {
    if (!http.hasKey) return [...LIBRARY_TOOLS, ...LOCAL_TOOLS];
    if (listed) return listed;
    try {
      const tools = (await remote("tools/list", {}, LIST_TIMEOUT_MS))?.tools;
      if (Array.isArray(tools)) {
        const seen = new Set([...LIBRARY_TOOL_NAMES, ...LOCAL_TOOL_NAMES]);
        const account = [];
        for (const tool of tools) {
          if (!isValidRemoteTool(tool) || seen.has(tool.name)) continue;
          seen.add(tool.name);
          const described = Object.hasOwn(ACCOUNT_DESCRIPTIONS, tool.name)
            ? { ...tool, description: ACCOUNT_DESCRIPTIONS[tool.name] }
            : tool;
          account.push(augmentRemoteTool(described));
        }
        return (listed = [...LIBRARY_TOOLS, ...account, ...LOCAL_TOOLS]);
      }
    } catch {
      // Offline or the server is down: the library tools still work once it answers again.
    }
    return [...LIBRARY_TOOLS, ...LOCAL_TOOLS];
  }

  /** With a key the remote handshake names what the account can do; without one, the library text. */
  async function instructions(params) {
    if (!http.hasKey) return INSTRUCTIONS;
    if (remoteInstructions) return remoteInstructions;
    try {
      const result = await remote("initialize", params, LIST_TIMEOUT_MS);
      if (typeof result?.instructions === "string") return (remoteInstructions = result.instructions);
    } catch {
      // Fall back to the library text below.
    }
    return INSTRUCTIONS;
  }

  async function listResources() {
    if (remoteResources) return remoteResources;
    try {
      const result = await remote("resources/list", {}, LIST_TIMEOUT_MS);
      if (Array.isArray(result?.resources)) return (remoteResources = result.resources);
    } catch {
      // Offline or older endpoint: return empty list cleanly.
    }
    return [];
  }

  async function readResource(params) {
    const uri = params?.uri;
    if (typeof uri !== "string" || !uri) throw rpcError(-32602, "resources/read needs a uri");
    try {
      return await remote("resources/read", { uri }, LIST_TIMEOUT_MS);
    } catch (err) {
      if (err.remote) throw rpcError(err.remote.code ?? -32603, err.remote.message ?? "Remote error");
      throw rpcError(-32603, `SFXMint did not answer (${err.message}).`);
    }
  }

  async function callTool(params) {
    const name = params?.name;
    if (typeof name !== "string" || !name) throw rpcError(-32602, "tools/call needs a tool name");
    if (LOCAL_TOOL_NAMES.has(name)) {
      return callLocalTool(name, params.arguments ?? {}, {
        env,
        robloxOrigin,
        fetchImpl: robloxFetch,
        pollIntervalMs: robloxPollIntervalMs,
        timeoutMs: robloxTimeoutMs,
        sleep: robloxSleep,
      });
    }
    let forwardedArgs = params.arguments ?? {};
    if (Object.hasOwn(VIDEO_PATH_TOOLS, name)) {
      const prepared = await resolveVideoPathArgs(name, forwardedArgs, {
        http,
        origin: parsedOrigin,
        uploadTimeoutMs: VIDEO_UPLOAD_TIMEOUT_MS,
      });
      if (!prepared.ok) return prepared.result;
      forwardedArgs = prepared.arguments;
    }
    try {
      return await remote("tools/call", { name, arguments: forwardedArgs });
    } catch (err) {
      // The remote server's own refusal (unknown tool, invalid arguments) reaches the client as it is.
      if (err.remote) throw rpcError(err.remote.code ?? -32603, err.remote.message ?? "Remote error");
      return {
        isError: true,
        content: [{ type: "text", text: `SFXMint did not answer (${err.message}). Try again in a moment.` }],
      };
    }
  }

  async function dispatch(method, params) {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "sfxmint", version },
          instructions: await instructions(params),
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: await listTools() };
      case "tools/call":
        return callTool(params);
      case "resources/list":
        return { resources: await listResources() };
      case "resources/templates/list":
        return { resourceTemplates: [] };
      case "resources/read":
        return readResource(params);
      case "prompts/list":
        return { prompts: [] };
      default:
        throw rpcError(-32601, `Method not found: ${method}`);
    }
  }

  /** One parsed JSON-RPC message in, the reply to write out (null for notifications and responses). */
  async function handle(message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const { id, method } = message;
    // A response to a request of ours: this server never sends one.
    if (typeof method !== "string") return null;
    const isRequest = id !== undefined && id !== null;
    if (!isRequest || method.startsWith("notifications/")) return null;
    try {
      const params = message.params && typeof message.params === "object" ? message.params : {};
      return { jsonrpc: "2.0", id, result: await dispatch(method, params) };
    } catch (err) {
      return { jsonrpc: "2.0", id, error: { code: err.code ?? -32603, message: err.message || "Internal error" } };
    }
  }

  return { handle };
}

/**
 * Serves `server` over newline-delimited JSON-RPC until the input closes, then waits for
 * replies still in flight. Requests are handled concurrently: a slow tool call does not hold
 * up a ping.
 */
export function serveStdio(server, { input = process.stdin, output = process.stdout } = {}) {
  const pending = new Set();
  const send = (reply) => {
    if (reply) output.write(`${JSON.stringify(reply)}\n`);
  };
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    // handle() answers every failure itself; this only catches a write to a closed output.
    const work = server.handle(message).then(send).catch((err) => {
      process.stderr.write(`sfxmint mcp: ${err.message}\n`);
    });
    pending.add(work);
    work.finally(() => pending.delete(work));
  });
  return new Promise((resolve) => {
    lines.on("close", () => Promise.allSettled([...pending]).then(() => resolve()));
  });
}
