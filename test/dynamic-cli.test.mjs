import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  compactPayload,
  executeDynamicCall,
  fetchLiveGuide,
  fetchLiveTools,
  formatCallOutput,
  formatToolHelp,
  formatToolsList,
  parseCallArgv,
} from "../src/dynamic-cli.mjs";
import { CLI_LATEST_HEADER, CLI_VERSION, isNewerSemver } from "../src/api.mjs";
import { startServer } from "./helpers.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "sfxmint.mjs");

function runCli(args, { env = {}, stdin = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (stdin) child.stdin.write(stdin);
    child.stdin.end();
  });
}

function makeMockMcpRoutes({ extraTools = [], onCall } = {}) {
  const remoteTools = [
    {
      name: "search_sounds",
      description: "Search the CC0 sound effects library with optional hard constraints.",
      inputSchema: {
        type: "object",
        properties: {
          q: { type: "string", description: "Search terms." },
          limit: { type: "number", minimum: 1, maximum: 10, description: "Max results." },
          max_duration_ms: { type: "number", description: "Hard max duration." },
          loop: { type: "boolean", description: "Require seamless loop." },
        },
        required: ["q"],
      },
    },
    {
      name: "batch_search_sounds",
      description: "Batch search 2-25 events in one call.",
      inputSchema: {
        type: "object",
        properties: {
          events: {
            type: "array",
            description: "List of events.",
            items: {
              type: "object",
              properties: {
                key: { type: "string" },
                query: { type: "string" },
                kind: { type: "string", enum: ["sfx", "music"] },
              },
              required: ["key", "query"],
            },
          },
        },
        required: ["events"],
      },
    },
    {
      name: "spot_video_sfx",
      description: "Detect SFX events in an uploaded video clip.",
      inputSchema: {
        type: "object",
        properties: {
          upload_token: { type: "string", description: "Upload token." },
        },
        required: ["upload_token"],
      },
    },
    ...extraTools,
  ];
  return {
    "/mcp": (_url, msg) => {
      if (msg.method === "initialize") {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-06-18",
            serverInfo: { name: "sfxmint", version: "1.99.0" },
            instructions: "LIVE_SERVER_INSTRUCTIONS: 1-3 events direct, 4+ listen page.",
          },
        };
      }
      if (msg.method === "tools/list") {
        return { jsonrpc: "2.0", id: msg.id, result: { tools: remoteTools } };
      }
      if (msg.method === "tools/call") {
        if (onCall) return onCall(msg);
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  results: [
                    {
                      slug: "retro-game-jump-01",
                      title: "Smooth 8-Bit Jump",
                      duration_ms: 1000,
                      trimmed_ms: 315,
                      tags: ["a", "b", "c", "d", "e", "f", "g", "h"],
                      acoustics: {
                        onset_ms: 0,
                        peak_ms: 119,
                        peak_dbfs: -4.6,
                        envelope: [63, 100, 62, 29, 0, 0, 0, 0],
                        bands: { low: 22, mid: 78, high: 0 },
                        character: ["balanced", "fast attack"],
                      },
                      trimmed_wav_url: "https://sfxmint.com/dl/retro-game-jump-01.wav?trim=1&src=mcp",
                      checks: [{ requirement: "duration <= 1500ms", state: "satisfied" }],
                      unverified_requirements: [],
                    },
                  ],
                }),
              },
            ],
          },
        };
      }
      return { status: 404, body: { error: "not_found" } };
    },
  };
}

test("parseCallArgv parses JSON, dynamic --kebab flags, --no-flags, negative numbers, and stdin", () => {
  const a = parseCallArgv([
    "search_sounds",
    '{"q":"coin","limit":2}',
    "--max-duration-ms",
    "1500",
    "--target-lufs",
    "-14",
    "--no-loop",
    "--raw",
    "--origin",
    "http://127.0.0.1:9999",
  ]);
  assert.equal(a.toolName, "search_sounds");
  assert.deepEqual(a.args, { q: "coin", limit: 2, max_duration_ms: 1500, target_lufs: -14, loop: false });
  assert.equal(a.control.raw, true);
  assert.equal(a.control.origin, "http://127.0.0.1:9999");

  const b = parseCallArgv(["batch_search_sounds", "-"], {
    stdinText: '{"events":[{"key":"jump","query":"jump"}]}',
  });
  assert.equal(b.toolName, "batch_search_sounds");
  assert.deepEqual(b.args, { events: [{ key: "jump", query: "jump" }] });
});

test("compactPayload strips noisy visual fields while keeping acoustics, URLs, SHA-256, and /listen/429 guidance", () => {
  const input = {
    slug: "impact-sword-03",
    trimmed_ms: 530,
    trimmed_wav_url: "https://sfxmint.com/dl/impact-sword-03.wav?trim=1",
    format_metadata: { wav: { sha256: "abc123" } },
    tags: ["1", "2", "3", "4", "5", "6", "7", "8"],
    acoustics: {
      onset_ms: 60,
      peak_ms: 221,
      rms_dbfs: -22.3,
      envelope: [1, 2, 3, 4, 5],
      bands: { low: 10, mid: 30, high: 60 },
      character: ["bright"],
    },
    checks: [{ requirement: "duration", state: "satisfied" }],
    unverified_requirements: [],
    listen_url: "https://sfxmint.com/listen/abc",
    user_message: "Listen here",
    next: "Call get_picks",
    connect_url: "https://sfxmint.com/c/ABCD-1234",
    upgrade_url: "https://sfxmint.com/pricing?for=api",
  };
  const out = compactPayload(input);
  assert.equal("envelope" in out.acoustics, false);
  assert.equal("bands" in out.acoustics, false);
  assert.equal(out.acoustics.onset_ms, 60);
  assert.equal(out.acoustics.peak_ms, 221);
  assert.deepEqual(out.acoustics.character, ["bright"]);
  assert.equal("checks" in out, false);
  assert.equal("unverified_requirements" in out, false);
  assert.equal(out.tags.length, 6);
  assert.equal(out.format_metadata.wav.sha256, "abc123");
  assert.equal(out.listen_url, "https://sfxmint.com/listen/abc");
  assert.equal(out.connect_url, "https://sfxmint.com/c/ABCD-1234");
  assert.equal(out.upgrade_url, "https://sfxmint.com/pricing?for=api");

  // Unsatisfied checks MUST be preserved.
  const withUnsat = compactPayload({
    checks: [{ requirement: "loop", state: "unsatisfied" }],
  });
  assert.equal(withUnsat.checks.length, 1);
});

test("fetchLiveTools auto-discovers future server tools, expands nested item fields, augments video_path, and merges local tools", async () => {
  const server = await startServer(
    makeMockMcpRoutes({
      extraTools: [
        {
          name: "future_server_tool",
          description: "Brand new server capability added after CLI release.",
          inputSchema: {
            type: "object",
            properties: { scene: { type: "string", description: "Scene prompt." } },
            required: ["scene"],
          },
        },
      ],
    }),
  );
  try {
    const tools = await fetchLiveTools({ origin: server.origin, apiKey: "sfx_test_key" });
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("future_server_tool"), "future remote tool discovered without CLI update");
    assert.ok(names.includes("upload_to_roblox"), "local Roblox tool merged");
    const spot = tools.find((t) => t.name === "spot_video_sfx");
    assert.ok(spot.inputSchema.properties.video_path, "video_path local wrapper augmented");
    assert.equal(server.requests[0].authorization, "Bearer sfx_test_key");

    const listText = formatToolsList(tools);
    assert.match(listText, /future_server_tool/);
    assert.match(listText, /upload_to_roblox.*\[local\]/);

    const batchHelp = formatToolHelp(tools.find((t) => t.name === "batch_search_sounds"));
    assert.match(batchHelp, /item fields: key\* \(string\), query\* \(string\), kind \("sfx"\|"music"\)/);

    const guide = await fetchLiveGuide({ origin: server.origin });
    assert.match(guide.instructions, /LIVE_SERVER_INSTRUCTIONS/);
  } finally {
    await server.close();
  }
});

test("executeDynamicCall appends self-healing parameter hint on -32602 and skips discovery on 429", async () => {
  const server = await startServer(
    makeMockMcpRoutes({
      onCall: (msg) => {
        if (msg.params.name === "search_sounds" && !msg.params.arguments?.q) {
          return {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: "q is required" },
          };
        }
        return {
          status: 429,
          body: {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32029, message: "call_limit: 20 lookups reached" },
          },
        };
      },
    }),
  );
  try {
    await assert.rejects(
      executeDynamicCall({ toolName: "search_sounds", args: {}, origin: server.origin }),
      (err) => {
        assert.match(err.message, /q is required/);
        assert.match(err.message, /Expected args for search_sounds: q\*:string/);
        return true;
      },
    );
    const before429 = server.requests.length;
    await assert.rejects(
      executeDynamicCall({ toolName: "search_sounds", args: { q: "coin" }, origin: server.origin }),
      (err) => {
        assert.equal(err.status, 429);
        assert.match(err.message, /call_limit/);
        return true;
      },
    );
    assert.equal(server.requests.length - before429, 1, "429 does not make a redundant tools/list call");
  } finally {
    await server.close();
  }
});

test("CLI subprocess supports tools, help <tool>, guide, call (compact + --raw), and local upload_to_roblox", async () => {
  const server = await startServer(makeMockMcpRoutes());
  const dir = await mkdtemp(join(tmpdir(), "sfxmint-dyncli-"));
  await writeFile(join(dir, "coin.mp3"), Buffer.from("ID3mock"));
  try {
    const tRes = await runCli(["tools", "--origin", server.origin]);
    assert.equal(tRes.code, 0, tRes.stderr);
    assert.match(tRes.stdout, /search_sounds/);
    assert.match(tRes.stdout, /upload_to_roblox/);

    const hRes = await runCli(["help", "batch_search_sounds", "--origin", server.origin]);
    assert.equal(hRes.code, 0, hRes.stderr);
    assert.match(hRes.stdout, /item fields: key\*/);

    const gRes = await runCli(["guide", "--origin", server.origin]);
    assert.equal(gRes.code, 0, gRes.stderr);
    assert.match(gRes.stdout, /LIVE_SERVER_INSTRUCTIONS/);

    const cCompact = await runCli(["call", "search_sounds", "--q", "jump", "--origin", server.origin]);
    assert.equal(cCompact.code, 0, cCompact.stderr);
    assert.equal(cCompact.stdout.trim().includes("\n"), false, "compact output is single-line JSON for token savings");
    const compactJson = JSON.parse(cCompact.stdout);
    assert.equal(compactJson.results[0].slug, "retro-game-jump-01");
    assert.equal("envelope" in compactJson.results[0].acoustics, false);
    assert.equal("checks" in compactJson.results[0], false);

    const cRaw = await runCli(["call", "search_sounds", '{"q":"jump"}', "--raw", "--origin", server.origin]);
    assert.equal(cRaw.code, 0, cRaw.stderr);
    const rawJson = JSON.parse(cRaw.stdout);
    assert.ok(Array.isArray(rawJson.content), "--raw preserves full MCP envelope");
    assert.match(rawJson.content[0].text, /"envelope"/);

    const cLocal = await runCli([
      "call",
      "upload_to_roblox",
      "--directory",
      dir,
      "--user-id",
      "12345",
      "--dry-run",
    ]);
    assert.equal(cLocal.code, 0, cLocal.stderr);
    const localJson = JSON.parse(cLocal.stdout);
    assert.equal(localJson.dry_run, true);
    assert.equal(localJson.uploaded.length, 1);

    assert.match(formatCallOutput({ content: [{ type: "text", text: "plain message" }] }), /^plain message\n$/);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("isNewerSemver and X-SFXMint-Cli-Latest print gentle stderr update hint without polluting stdout JSON", async () => {
  assert.equal(isNewerSemver("0.6.0", "0.5.0"), true);
  assert.equal(isNewerSemver("1.0.0", "0.9.9"), true);
  assert.equal(isNewerSemver("0.5.0", "0.5.0-rc.1"), true);
  assert.equal(isNewerSemver("0.5.0", "0.5.0"), false);
  assert.equal(isNewerSemver("0.4.9", "0.5.0"), false);
  assert.equal(isNewerSemver("invalid", "0.5.0"), false);

  const server = await startServer({
    "/mcp": (_url, msg) => ({
      status: 200,
      headers: { [CLI_LATEST_HEADER]: "9.9.0" },
      body:
        msg.method === "tools/list"
          ? {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "search_sounds",
                    description: "Search sounds.",
                    inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
                  },
                ],
              },
            }
          : {
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
            },
    }),
  });
  try {
    const res = await runCli(["call", "search_sounds", "--q", "coin", "--origin", server.origin], {
      env: { SFXMINT_INTERNAL: "", SFXMINT_NO_UPDATE_NOTIFIER: "" },
    });
    assert.equal(res.code, 0);
    assert.deepEqual(JSON.parse(res.stdout), { ok: true }, "stdout remains pure JSON");
    assert.ok(res.stderr.includes(`Update available: sfxmint ${CLI_VERSION} -> 9.9.0`));

    const muted = await runCli(["call", "search_sounds", "--q", "coin", "--origin", server.origin], {
      env: { SFXMINT_INTERNAL: "", SFXMINT_NO_UPDATE_NOTIFIER: "1" },
    });
    assert.equal(muted.code, 0);
    assert.equal(muted.stderr, "", "SFXMINT_NO_UPDATE_NOTIFIER=1 silences update hint");
  } finally {
    await server.close();
  }
});
