import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpServer, LIBRARY_TOOLS } from "../src/mcp.mjs";
import { CLI_VERSION } from "../src/api.mjs";
import { ACCOUNT_DESCRIPTIONS } from "../src/mcp-tools.mjs";
import { LOCAL_TOOLS, UPLOAD_TO_ROBLOX_TOOL } from "../src/local-tools.mjs";

const SFXMINT_KEY = "sfx_live_" + "a".repeat(40);
const ROBLOX_KEY = "rbx_secret_" + "z".repeat(32);

const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

const parseToolJson = (reply) => JSON.parse(reply.result.content[0].text);

async function makeTempDir(prefix = "sfxmint-local-") {
  return mkdtemp(join(tmpdir(), prefix));
}

async function createSparseFile(filePath, sizeBytes) {
  const fh = await open(filePath, "w");
  try {
    await fh.truncate(sizeBytes);
  } finally {
    await fh.close();
  }
}

const REMOTE_SPOT_TOOL = {
  name: "spot_video_sfx",
  description: "Remote spot description",
  inputSchema: {
    type: "object",
    properties: {
      upload_token: { type: "string", description: "Upload token" },
      video_data_url: { type: "string", description: "Inline video" },
      style: { type: "string", enum: ["auto", "retro"] },
      note: { type: "string" },
    },
  },
};

const REMOTE_FOLEY_TOOL = {
  name: "generate_video_audio",
  description: "Remote foley description",
  inputSchema: {
    type: "object",
    properties: {
      upload_token: { type: "string", description: "Upload token" },
      prompt: { type: "string" },
      preserve_speech: { type: "boolean" },
    },
    required: ["upload_token"],
  },
};

const REMOTE_OTHER_TOOL = {
  name: "generate_sound",
  description: "Remote gen sound",
  inputSchema: {
    type: "object",
    properties: { prompt: { type: "string" } },
    required: ["prompt"],
  },
};

/** Loopback mock for SFXMint supporting both binary POST /api/v1/tools/video-upload and JSON-RPC POST /mcp. */
async function startMockSfxmint({
  tools = [...LIBRARY_TOOLS, REMOTE_SPOT_TOOL, REMOTE_FOLEY_TOOL, REMOTE_OTHER_TOOL],
  onVideoUpload,
  onToolCall,
} = {}) {
  const mcpCalls = [];
  const uploads = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);

    if (url.pathname === "/api/v1/tools/video-upload") {
      const record = {
        method: req.method,
        path: url.pathname,
        via: url.searchParams.get("via"),
        authorization: req.headers.authorization ?? null,
        contentType: req.headers["content-type"] ?? null,
        contentLength: req.headers["content-length"] ?? null,
        cliVersion: req.headers["x-sfxmint-cli-version"] ?? null,
        bytes: raw,
      };
      uploads.push(record);
      const custom = onVideoUpload ? await onVideoUpload(record) : null;
      if (custom) {
        res.writeHead(custom.status ?? 200, { "content-type": custom.contentType ?? "application/json" });
        res.end(typeof custom.body === "string" ? custom.body : JSON.stringify(custom.body ?? {}));
        return;
      }
      const container = record.contentType === "video/webm" ? "webm" : "mp4";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          upload_token: `vtok_${uploads.length}_${container}`,
          duration_s: 4.5,
          bytes: raw.length,
          container,
        }),
      );
      return;
    }

    if (url.pathname === "/mcp") {
      const rpc = JSON.parse(raw.toString("utf8"));
      mcpCalls.push({
        method: rpc.method,
        params: rpc.params,
        authorization: req.headers.authorization ?? null,
        cliVersion: req.headers["x-sfxmint-cli-version"] ?? null,
      });
      if (rpc.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, instructions: "Remote." } }));
        return;
      }
      if (rpc.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools } }));
        return;
      }
      if (rpc.method === "tools/call") {
        const result = onToolCall
          ? await onToolCall(rpc.params)
          : { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: rpc.params.name, received: rpc.params.arguments }) }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        return;
      }
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    mcpCalls,
    uploads,
    close: () => new Promise((r) => server.close(r)),
  };
}

/** Loopback mock for Roblox Open Cloud Assets API v1. */
async function startMockRoblox({ failStatus = null } = {}) {
  const requests = [];
  let seq = 100;
  const pollCounts = new Map();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    requests.push({
      method: req.method,
      path: url.pathname,
      apiKey: req.headers["x-api-key"] ?? null,
      contentType: req.headers["content-type"] ?? null,
      bodyText,
    });

    if (failStatus) {
      res.writeHead(failStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: `Simulated Roblox error ${failStatus}` }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/assets/v1/assets") {
      const opId = `op_${++seq}`;
      pollCounts.set(opId, 0);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: `operations/${opId}`, done: false }));
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/assets/v1/operations/")) {
      const opId = url.pathname.split("/").pop();
      const count = (pollCounts.get(opId) ?? 0) + 1;
      pollCounts.set(opId, count);
      if (count === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ path: `operations/${opId}`, done: false }));
        return;
      }
      const assetId = opId.replace("op_", "777");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          path: `operations/${opId}`,
          done: true,
          response: { path: `assets/${assetId}`, revisionId: "1" },
        }),
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    requests,
    close: () => new Promise((r) => server.close(r)),
  };
}

// ---------------------------------------------------------------------------
// 1. upload_to_roblox tests
// ---------------------------------------------------------------------------

test("upload_to_roblox is listed in tools/list without mutating LIBRARY_TOOLS and exposes no key parameter", async () => {
  const sfx = await startMockSfxmint();
  try {
    const keyless = createMcpServer({ origin: sfx.origin, apiKey: "" });
    const list1 = await keyless.handle(request(1, "tools/list"));
    const names1 = list1.result.tools.map((t) => t.name);
    assert.ok(names1.includes("upload_to_roblox"));
    assert.ok(!LIBRARY_TOOLS.some((t) => t.name === "upload_to_roblox"), "LIBRARY_TOOLS export remains unmodified");
    assert.equal(sfx.mcpCalls.length, 0, "keyless tools/list makes no network calls");

    const schema = UPLOAD_TO_ROBLOX_TOOL.inputSchema;
    assert.equal(schema.additionalProperties, false);
    for (const key of Object.keys(schema.properties)) {
      assert.doesNotMatch(key, /key|token|secret|auth/i, "inputSchema must never include credential parameters");
    }
    assert.deepEqual(
      Object.keys(schema.properties).sort(),
      ["directory", "dry_run", "files", "group_id", "luau_out", "map_out", "user_id"],
    );
    assert.equal(LOCAL_TOOLS.length, 1);

    const keyed = createMcpServer({ origin: sfx.origin, apiKey: SFXMINT_KEY });
    const list2 = await keyed.handle(request(2, "tools/list"));
    const names2 = list2.result.tools.map((t) => t.name);
    assert.ok(names2.includes("upload_to_roblox"));
  } finally {
    await sfx.close();
  }
});

test("upload_to_roblox dry_run validates files and deduplicates without network or ROBLOX_OPEN_CLOUD_KEY", async () => {
  const dir = await makeTempDir();
  const sfx = await startMockSfxmint();
  const roblox = await startMockRoblox();
  try {
    await writeFile(join(dir, "coin.mp3"), Buffer.from("COIN_AUDIO_BYTES"));
    await writeFile(join(dir, "coin_dup.mp3"), Buffer.from("COIN_AUDIO_BYTES"));
    await writeFile(join(dir, "jump.wav"), Buffer.from("JUMP_AUDIO_BYTES"));

    const server = createMcpServer({
      origin: sfx.origin,
      apiKey: "",
      robloxOrigin: roblox.origin,
      env: { ROBLOX_USER_ID: "555123" },
    });

    const reply = await server.handle(
      request(1, "tools/call", {
        name: "upload_to_roblox",
        arguments: { directory: dir, dry_run: true },
      }),
    );
    assert.equal(reply.result.isError, undefined);
    const body = parseToolJson(reply);
    assert.equal(body.ok, true);
    assert.equal(body.dry_run, true);
    assert.deepEqual(body.creator, { userId: "555123" });
    assert.equal(body.summary.uploaded, 2, "duplicate bytes count as 1 planned upload slot");
    assert.equal(body.summary.skipped, 1);
    assert.equal(roblox.requests.length, 0, "dry_run makes zero Roblox API calls");
    assert.equal(sfx.mcpCalls.length, 0, "upload_to_roblox never hits sfxmint.com");
    await assert.rejects(() => readFile(join(dir, "roblox-assets.json")), { code: "ENOENT" });
    await assert.rejects(() => readFile(join(dir, "SoundConfig.luau")), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
    await sfx.close();
    await roblox.close();
  }
});

test("upload_to_roblox uploads directory to loopback mock Roblox server, writes map + Luau, and deduplicates on re-run", async () => {
  const dir = await makeTempDir();
  const outDir = await makeTempDir();
  const sfx = await startMockSfxmint();
  const roblox = await startMockRoblox();
  try {
    await writeFile(join(dir, "coin.mp3"), Buffer.from("FAKE_MP3_COIN"));
    await writeFile(join(dir, "hit.wav"), Buffer.from("FAKE_WAV_HIT"));
    await writeFile(
      join(dir, "sounds.json"),
      JSON.stringify({
        files: {
          pickup_coin: { file: "coin.mp3", title: "Bright Coin", license: "CC0-1.0", page_url: "https://sfxmint.com/sounds/coin" },
        },
      }),
    );

    const mapOut = join(outDir, "custom-roblox-assets.json");
    const luauOut = join(outDir, "CustomSoundConfig.luau");

    const server = createMcpServer({
      origin: sfx.origin,
      apiKey: SFXMINT_KEY,
      robloxOrigin: roblox.origin,
      robloxPollIntervalMs: 1,
      robloxSleep: async () => {},
      env: { ROBLOX_OPEN_CLOUD_KEY: ROBLOX_KEY, ROBLOX_USER_ID: "999999" },
    });

    // Pass sounds.json path directly AND explicit group_id (must override ROBLOX_USER_ID without conflict).
    const first = await server.handle(
      request(1, "tools/call", {
        name: "upload_to_roblox",
        arguments: {
          directory: join(dir, "sounds.json"),
          group_id: "424242",
          map_out: mapOut,
          luau_out: luauOut,
        },
      }),
    );
    assert.equal(first.result.isError, undefined);
    const body1 = parseToolJson(first);
    assert.equal(body1.ok, true);
    assert.equal(body1.dry_run, false);
    assert.deepEqual(body1.creator, { groupId: "424242" });
    assert.equal(body1.summary.uploaded, 2);
    assert.equal(body1.summary.skipped, 0);
    assert.equal(body1.map_path, mapOut);
    assert.equal(body1.luau_path, luauOut);
    assert.equal(body1.assets.pickup_coin.soundId, "rbxassetid://777101");
    assert.equal(body1.assets.hit.soundId, "rbxassetid://777102");

    // Verify ROBLOX_OPEN_CLOUD_KEY went only to the loopback Roblox server, never to SFXMint.
    assert.ok(roblox.requests.length >= 4);
    assert.ok(roblox.requests.every((r) => r.apiKey === ROBLOX_KEY));
    assert.equal(sfx.mcpCalls.length, 0);
    assert.equal(sfx.uploads.length, 0);

    // Verify generated files on disk.
    const savedMap = JSON.parse(await readFile(mapOut, "utf8"));
    assert.equal(savedMap.version, 2);
    assert.equal(savedMap.creators["group:424242"].assets.pickup_coin.assetId, "777101");
    assert.equal(savedMap.creators["group:424242"].assets.hit.assetId, "777102");

    const luau = await readFile(luauOut, "utf8");
    assert.match(luau, /pickup_coin = \{ id = "rbxassetid:\/\/777101", file = "coin\.mp3"/);
    assert.match(luau, /hit = \{ id = "rbxassetid:\/\/777102", file = "hit\.wav"/);

    // Re-running with explicit `files` array reuses SHA-256 cache with ZERO additional HTTP requests.
    const reqsBefore = roblox.requests.length;
    const second = await server.handle(
      request(2, "tools/call", {
        name: "upload_to_roblox",
        arguments: {
          files: [join(dir, "coin.mp3"), join(dir, "hit.wav")],
          group_id: "424242",
          map_out: mapOut,
          luau_out: luauOut,
        },
      }),
    );
    assert.equal(second.result.isError, undefined);
    const body2 = parseToolJson(second);
    assert.equal(body2.ok, true);
    assert.equal(body2.summary.uploaded, 0);
    assert.equal(body2.summary.skipped, 2);
    assert.equal(roblox.requests.length, reqsBefore, "cached SHA-256 entries trigger zero network calls");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
    await sfx.close();
    await roblox.close();
  }
});

test("upload_to_roblox rejects missing key, missing creator, untrusted origin, and any key parameter cleanly", async () => {
  const dir = await makeTempDir();
  const sfx = await startMockSfxmint();
  const roblox = await startMockRoblox();
  try {
    await writeFile(join(dir, "click.mp3"), Buffer.from("CLICK_BYTES"));

    // 1. Key parameter in tool arguments is strictly forbidden.
    const baseServer = createMcpServer({
      origin: sfx.origin,
      robloxOrigin: roblox.origin,
      env: { ROBLOX_OPEN_CLOUD_KEY: ROBLOX_KEY, ROBLOX_USER_ID: "123" },
    });
    for (const badParam of ["api_key", "apiKey", "roblox_open_cloud_key", "key", "token"]) {
      const res = await baseServer.handle(
        request(1, "tools/call", {
          name: "upload_to_roblox",
          arguments: { directory: dir, [badParam]: "leaked_secret" },
        }),
      );
      assert.equal(res.result.isError, true, `${badParam} must be rejected`);
      const payload = parseToolJson(res);
      assert.equal(payload.error, "forbidden_parameter");
      assert.match(payload.message, /ROBLOX_OPEN_CLOUD_KEY/);
    }

    // 2. Missing ROBLOX_OPEN_CLOUD_KEY (when dry_run is false).
    const noKeyServer = createMcpServer({
      origin: sfx.origin,
      robloxOrigin: roblox.origin,
      env: { ROBLOX_USER_ID: "123" },
    });
    const missingKeyRes = await noKeyServer.handle(
      request(2, "tools/call", { name: "upload_to_roblox", arguments: { directory: dir } }),
    );
    assert.equal(missingKeyRes.result.isError, true);
    assert.equal(parseToolJson(missingKeyRes).error, "missing_roblox_api_key");

    // 3. Missing creator (neither user_id/group_id nor env fallback).
    const noCreatorServer = createMcpServer({
      origin: sfx.origin,
      robloxOrigin: roblox.origin,
      env: { ROBLOX_OPEN_CLOUD_KEY: ROBLOX_KEY },
    });
    const missingCreatorRes = await noCreatorServer.handle(
      request(3, "tools/call", { name: "upload_to_roblox", arguments: { directory: dir } }),
    );
    assert.equal(missingCreatorRes.result.isError, true);
    const missingCreatorPayload = parseToolJson(missingCreatorRes);
    assert.equal(missingCreatorPayload.error, "invalid_creator");
    assert.match(missingCreatorPayload.message, /user_id.*ROBLOX_USER_ID/);

    // 4. Untrusted origin (via option or env) rejected cleanly without any network call.
    const evilServer = createMcpServer({
      origin: sfx.origin,
      robloxOrigin: "https://evil.example.com",
      env: { ROBLOX_OPEN_CLOUD_KEY: ROBLOX_KEY, ROBLOX_USER_ID: "123" },
    });
    const untrustedRes = await evilServer.handle(
      request(4, "tools/call", { name: "upload_to_roblox", arguments: { directory: dir } }),
    );
    assert.equal(untrustedRes.result.isError, true);
    const untrustedPayload = parseToolJson(untrustedRes);
    assert.equal(untrustedPayload.error, "untrusted_origin");
    assert.match(untrustedPayload.message, /untrusted/i);

    const evilEnvServer = createMcpServer({
      origin: sfx.origin,
      env: { ROBLOX_OPEN_CLOUD_KEY: ROBLOX_KEY, ROBLOX_USER_ID: "123", ROBLOX_API_ORIGIN: "http://apis.roblox.com" },
    });
    const untrustedEnvRes = await evilEnvServer.handle(
      request(41, "tools/call", { name: "upload_to_roblox", arguments: { directory: dir } }),
    );
    assert.equal(untrustedEnvRes.result.isError, true);
    assert.equal(parseToolJson(untrustedEnvRes).error, "untrusted_origin");

    // Empty ROBLOX_API_ORIGIN env falls back cleanly to official https://apis.roblox.com (dry_run succeeds offline).
    const emptyOriginEnvServer = createMcpServer({
      origin: sfx.origin,
      env: { ROBLOX_USER_ID: "123", ROBLOX_API_ORIGIN: "" },
    });
    const emptyOriginRes = await emptyOriginEnvServer.handle(
      request(42, "tools/call", { name: "upload_to_roblox", arguments: { directory: dir, dry_run: true } }),
    );
    assert.equal(emptyOriginRes.result.isError, undefined);
    assert.equal(parseToolJson(emptyOriginRes).ok, true);

    // 5. Missing both directory and files, or providing both.
    const missingInput = await baseServer.handle(
      request(5, "tools/call", { name: "upload_to_roblox", arguments: {} }),
    );
    assert.equal(missingInput.result.isError, true);
    assert.equal(parseToolJson(missingInput).error, "missing_input");

    const bothInputs = await baseServer.handle(
      request(6, "tools/call", { name: "upload_to_roblox", arguments: { directory: dir, files: [join(dir, "click.mp3")] } }),
    );
    assert.equal(bothInputs.result.isError, true);
    assert.equal(parseToolJson(bothInputs).error, "ambiguous_input");

    // 6. Remote Roblox API error returns clean isError without leaking API key.
    const failingRoblox = await startMockRoblox({ failStatus: 429 });
    try {
      const failServer = createMcpServer({
        origin: sfx.origin,
        robloxOrigin: failingRoblox.origin,
        env: { ROBLOX_OPEN_CLOUD_KEY: ROBLOX_KEY, ROBLOX_USER_ID: "123" },
      });
      const failRes = await failServer.handle(
        request(7, "tools/call", { name: "upload_to_roblox", arguments: { directory: dir } }),
      );
      assert.equal(failRes.result.isError, true);
      const failText = failRes.result.content[0].text;
      assert.ok(!failText.includes(ROBLOX_KEY), "error output must never leak ROBLOX_OPEN_CLOUD_KEY");
      assert.equal(JSON.parse(failText).error, "roblox_upload_failed");
    } finally {
      await failingRoblox.close();
    }

    assert.equal(roblox.requests.length, 0, "rejected calls never hit Roblox API");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await sfx.close();
    await roblox.close();
  }
});

// ---------------------------------------------------------------------------
// 2. video_path auto-upload tests for spot_video_sfx and generate_video_audio
// ---------------------------------------------------------------------------

test("tools/list augments spot_video_sfx and generate_video_audio schemas locally with video_path", async () => {
  const sfx = await startMockSfxmint();
  try {
    const server = createMcpServer({ origin: sfx.origin, apiKey: SFXMINT_KEY });
    const list = await server.handle(request(1, "tools/list"));
    const byName = new Map(list.result.tools.map((t) => [t.name, t]));

    const spot = byName.get("spot_video_sfx");
    assert.ok(spot);
    assert.equal(spot.description, ACCOUNT_DESCRIPTIONS.spot_video_sfx);
    assert.equal(spot.inputSchema.properties.video_path?.type, "string");
    assert.match(spot.inputSchema.properties.video_path?.description ?? "", /5 MB/);
    assert.equal(spot.inputSchema.properties.upload_token?.type, "string");

    const foley = byName.get("generate_video_audio");
    assert.ok(foley);
    assert.equal(foley.description, ACCOUNT_DESCRIPTIONS.generate_video_audio);
    assert.equal(foley.inputSchema.properties.video_path?.type, "string");
    assert.match(foley.inputSchema.properties.video_path?.description ?? "", /95 MB/);
    assert.ok(!foley.inputSchema.required?.includes("upload_token"), "upload_token must not be required when video_path is supported");

    // Unrelated tools are not augmented, and fixture objects were not mutated.
    const other = byName.get("generate_sound");
    assert.equal(other.inputSchema.properties.video_path, undefined);
    assert.deepEqual(REMOTE_FOLEY_TOOL.inputSchema.required, ["upload_token"]);
    assert.equal(REMOTE_FOLEY_TOOL.inputSchema.properties.video_path, undefined);
  } finally {
    await sfx.close();
  }
});

test("video_path auto-uploads local MP4/WebM clips, injects upload_token, and strips video_path before remote /mcp", async () => {
  const dir = await makeTempDir();
  const sfx = await startMockSfxmint();
  try {
    const mp4Bytes = Buffer.from("00000018ftypmp42" + "A".repeat(256));
    const webmBytes = Buffer.from("\x1a\x45\xdf\xa3" + "B".repeat(256));
    const mp4Path = join(dir, "gameplay.MP4");
    const webmPath = join(dir, "trailer.WebM");
    await writeFile(mp4Path, mp4Bytes);
    await writeFile(webmPath, webmBytes);

    const server = createMcpServer({ origin: sfx.origin, apiKey: SFXMINT_KEY });

    // 1. spot_video_sfx with uppercase .MP4
    const spotReply = await server.handle(
      request(1, "tools/call", {
        name: "spot_video_sfx",
        arguments: { video_path: mp4Path, style: "retro", note: "dungeon run" },
      }),
    );
    assert.equal(spotReply.result.isError, undefined);
    assert.equal(sfx.uploads.length, 1);
    assert.equal(sfx.uploads[0].method, "POST");
    assert.equal(sfx.uploads[0].authorization, `Bearer ${SFXMINT_KEY}`);
    assert.equal(sfx.uploads[0].contentType, "video/mp4");
    assert.equal(sfx.uploads[0].contentLength, String(mp4Bytes.length));
    assert.equal(sfx.uploads[0].cliVersion, CLI_VERSION);
    assert.equal(sfx.uploads[0].via, "cli");
    assert.deepEqual(sfx.uploads[0].bytes, mp4Bytes);

    const spotForward = sfx.mcpCalls.at(-1).params;
    assert.equal(spotForward.name, "spot_video_sfx");
    assert.equal(spotForward.arguments.upload_token, "vtok_1_mp4");
    assert.equal(spotForward.arguments.style, "retro");
    assert.equal(spotForward.arguments.note, "dungeon run");
    assert.equal(Object.hasOwn(spotForward.arguments, "video_path"), false, "video_path must be stripped before remote /mcp");

    // 2. generate_video_audio with mixed-case .WebM
    const foleyReply = await server.handle(
      request(2, "tools/call", {
        name: "generate_video_audio",
        arguments: { video_path: webmPath, prompt: "heavy footsteps", preserve_speech: true },
      }),
    );
    assert.equal(foleyReply.result.isError, undefined);
    assert.equal(sfx.uploads.length, 2);
    assert.equal(sfx.uploads[1].contentType, "video/webm");
    assert.equal(sfx.uploads[1].contentLength, String(webmBytes.length));
    assert.deepEqual(sfx.uploads[1].bytes, webmBytes);

    const foleyForward = sfx.mcpCalls.at(-1).params;
    assert.equal(foleyForward.name, "generate_video_audio");
    assert.equal(foleyForward.arguments.upload_token, "vtok_2_webm");
    assert.equal(foleyForward.arguments.prompt, "heavy footsteps");
    assert.equal(foleyForward.arguments.preserve_speech, true);
    assert.equal(Object.hasOwn(foleyForward.arguments, "video_path"), false, "video_path must be stripped before remote /mcp");

    // 3. Passing upload_token alongside video_path skips upload and still strips video_path.
    const explicitReply = await server.handle(
      request(3, "tools/call", {
        name: "generate_video_audio",
        arguments: { upload_token: "vtok_existing", video_path: webmPath },
      }),
    );
    assert.equal(explicitReply.result.isError, undefined);
    assert.equal(sfx.uploads.length, 2, "no upload when upload_token is already present");
    const explicitForward = sfx.mcpCalls.at(-1).params;
    assert.equal(explicitForward.arguments.upload_token, "vtok_existing");
    assert.equal(Object.hasOwn(explicitForward.arguments, "video_path"), false, "video_path must still be stripped");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await sfx.close();
  }
});

test("video_path rejects oversized files, empty files, bad extensions, directories, missing files, and missing API key", async () => {
  const dir = await makeTempDir();
  const sfx = await startMockSfxmint();
  try {
    const emptyMp4 = join(dir, "empty.mp4");
    const over5Mb = join(dir, "six-mb.mp4");
    const over95Mb = join(dir, "huge.webm");
    const badMov = join(dir, "clip.mov");
    const smallMp4 = join(dir, "ok.mp4");
    await writeFile(emptyMp4, Buffer.alloc(0));
    await createSparseFile(over5Mb, 5 * 1024 * 1024 + 1);
    await createSparseFile(over95Mb, 95 * 1024 * 1024 + 1);
    await writeFile(badMov, Buffer.from("MOV_DATA"));
    await writeFile(smallMp4, Buffer.from("MP4_DATA_" + "x".repeat(200)));

    const server = createMcpServer({ origin: sfx.origin, apiKey: SFXMINT_KEY });

    // > 5 MB on spot_video_sfx
    const tooBigSpot = await server.handle(
      request(1, "tools/call", { name: "spot_video_sfx", arguments: { video_path: over5Mb } }),
    );
    assert.equal(tooBigSpot.result.isError, true);
    assert.equal(parseToolJson(tooBigSpot).error, "video_too_large");
    assert.match(parseToolJson(tooBigSpot).message, /5 MB/);

    // > 95 MB on generate_video_audio
    const tooBigFoley = await server.handle(
      request(2, "tools/call", { name: "generate_video_audio", arguments: { video_path: over95Mb } }),
    );
    assert.equal(tooBigFoley.result.isError, true);
    assert.equal(parseToolJson(tooBigFoley).error, "video_too_large");
    assert.match(parseToolJson(tooBigFoley).message, /95 MB/);

    // Empty 0-byte file
    const emptyRes = await server.handle(
      request(3, "tools/call", { name: "spot_video_sfx", arguments: { video_path: emptyMp4 } }),
    );
    assert.equal(emptyRes.result.isError, true);
    assert.equal(parseToolJson(emptyRes).error, "empty_video_file");

    // Bad extension (both existing .mov and nonexistent .avi)
    const badExtRes = await server.handle(
      request(4, "tools/call", { name: "generate_video_audio", arguments: { video_path: badMov } }),
    );
    assert.equal(badExtRes.result.isError, true);
    assert.equal(parseToolJson(badExtRes).error, "invalid_video_format");

    const badExtMissing = await server.handle(
      request(5, "tools/call", { name: "spot_video_sfx", arguments: { video_path: join(dir, "nope.avi") } }),
    );
    assert.equal(badExtMissing.result.isError, true);
    assert.equal(parseToolJson(badExtMissing).error, "invalid_video_format");

    // Directory path instead of regular file
    const dirRes = await server.handle(
      request(6, "tools/call", { name: "spot_video_sfx", arguments: { video_path: dir } }),
    );
    assert.equal(dirRes.result.isError, true);
    assert.equal(parseToolJson(dirRes).error, "invalid_video_path");

    // Nonexistent .mp4
    const missingRes = await server.handle(
      request(7, "tools/call", { name: "spot_video_sfx", arguments: { video_path: join(dir, "missing.mp4") } }),
    );
    assert.equal(missingRes.result.isError, true);
    assert.equal(parseToolJson(missingRes).error, "video_not_found");

    // Missing SFXMINT_API_KEY
    const keylessServer = createMcpServer({ origin: sfx.origin, apiKey: "" });
    const noKeyRes = await keylessServer.handle(
      request(8, "tools/call", { name: "generate_video_audio", arguments: { video_path: smallMp4 } }),
    );
    assert.equal(noKeyRes.result.isError, true);
    assert.equal(parseToolJson(noKeyRes).error, "api_key_required");
    assert.match(parseToolJson(noKeyRes).message, /SFXMINT_API_KEY/);

    assert.equal(sfx.uploads.length, 0, "invalid video_path calls must never trigger an upload");
    assert.equal(sfx.mcpCalls.length, 0, "invalid video_path calls must never call remote /mcp");

    // A 5 MB + 1 byte clip rejected on spot_video_sfx is still allowed on generate_video_audio (<= 95 MB).
    const okFoleyOver5 = await server.handle(
      request(9, "tools/call", { name: "generate_video_audio", arguments: { video_path: over5Mb } }),
    );
    assert.equal(okFoleyOver5.result.isError, undefined);
    assert.equal(sfx.uploads.length, 1);
    assert.equal(sfx.uploads[0].contentLength, String(5 * 1024 * 1024 + 1));
    assert.equal(sfx.mcpCalls.at(-1).params.arguments.upload_token, "vtok_1_mp4");
    assert.equal(Object.hasOwn(sfx.mcpCalls.at(-1).params.arguments, "video_path"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await sfx.close();
  }
});

test("video_path handles HTTP 4xx/5xx, malformed responses, and network upload failures cleanly", async () => {
  const dir = await makeTempDir();
  const clipPath = join(dir, "clip.mp4");
  await writeFile(clipPath, Buffer.from("MP4_BYTES_" + "x".repeat(200)));

  let uploadOutcome = { status: 400, body: { error: "invalid_video_container", message: "Could not read MP4 metadata." } };
  const sfx = await startMockSfxmint({
    onVideoUpload: () => uploadOutcome,
  });

  try {
    const server = createMcpServer({ origin: sfx.origin, apiKey: SFXMINT_KEY });

    // 1. 400 structured error
    const err400 = await server.handle(
      request(1, "tools/call", { name: "generate_video_audio", arguments: { video_path: clipPath } }),
    );
    assert.equal(err400.result.isError, true);
    const body400 = parseToolJson(err400);
    assert.equal(body400.error, "invalid_video_container");
    assert.equal(body400.status, 400);
    assert.equal(body400.message, "Could not read MP4 metadata.");

    // 2. 500 plain-text server error
    uploadOutcome = { status: 500, contentType: "text/plain", body: "internal failure" };
    const err500 = await server.handle(
      request(2, "tools/call", { name: "spot_video_sfx", arguments: { video_path: clipPath } }),
    );
    assert.equal(err500.result.isError, true);
    const body500 = parseToolJson(err500);
    assert.equal(body500.error, "video_upload_failed");
    assert.equal(body500.status, 500);

    // 3. 200 missing upload_token
    uploadOutcome = { status: 200, body: { duration_s: 3 } };
    const missingTok = await server.handle(
      request(3, "tools/call", { name: "generate_video_audio", arguments: { video_path: clipPath } }),
    );
    assert.equal(missingTok.result.isError, true);
    assert.equal(parseToolJson(missingTok).error, "video_upload_failed");
    assert.match(parseToolJson(missingTok).message, /upload_token/);

    assert.equal(sfx.mcpCalls.length, 0, "failed uploads must never forward to remote /mcp");

    // 4. Network error (server closed)
    const deadOrigin = sfx.origin;
    await sfx.close();
    const offlineServer = createMcpServer({ origin: deadOrigin, apiKey: SFXMINT_KEY });
    const netErr = await offlineServer.handle(
      request(4, "tools/call", { name: "spot_video_sfx", arguments: { video_path: clipPath } }),
    );
    assert.equal(netErr.result.isError, true);
    assert.equal(parseToolJson(netErr).error, "video_upload_failed");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await sfx.close().catch(() => {});
  }
});

test("R1 regressions: env isolation, spot_video_sfx frames/null skip, annotations, fast-fail origin, postBinary check", async () => {
  const { UPLOAD_TO_ROBLOX_TOOL } = await import("../src/local-tools.mjs");
  const { createFetcher } = await import("../src/api.mjs");
  const { uploadRobloxDir } = await import("../src/roblox.mjs");

  // 1. UPLOAD_TO_ROBLOX_TOOL carries explicit MCP annotations
  assert.deepEqual(UPLOAD_TO_ROBLOX_TOOL.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  });

  // 2. createMcpServer({ env: {} }) never falls back to host process.env.SFXMINT_API_KEY
  const prevKey = process.env.SFXMINT_API_KEY;
  process.env.SFXMINT_API_KEY = "sk_host_secret_must_not_leak";
  const dir = await makeTempDir();
  const clipPath = join(dir, "clip.mp4");
  await writeFile(clipPath, Buffer.alloc(64, 0x11));
  const sfx = await startMockSfxmint();
  try {
    const isolated = createMcpServer({ origin: sfx.origin, env: {} });
    const res = await isolated.handle(
      request(1, "tools/call", { name: "spot_video_sfx", arguments: { video_path: clipPath } }),
    );
    assert.equal(res.result.isError, true);
    assert.equal(parseToolJson(res).error, "api_key_required");
    assert.equal(sfx.uploads.length, 0);

    // 3. spot_video_sfx skips upload when frames or video_data_url is supplied, and treats video_path: null as absent
    const keyed = createMcpServer({ origin: sfx.origin, apiKey: SFXMINT_KEY });
    const withFrames = await keyed.handle(
      request(2, "tools/call", {
        name: "spot_video_sfx",
        arguments: {
          frames: [{ time_s: 0, image_data_url: "data:image/jpeg;base64,/9j/" }],
          duration_s: 3,
          video_path: clipPath,
        },
      }),
    );
    assert.equal(withFrames.result.isError, undefined);
    assert.equal(sfx.uploads.length, 0, "must not waste R2 upload when frames are already provided");
    assert.equal(Object.hasOwn(sfx.mcpCalls[0].params.arguments, "video_path"), false);

    const withNull = await keyed.handle(
      request(3, "tools/call", {
        name: "spot_video_sfx",
        arguments: {
          frames: [{ time_s: 0, image_data_url: "data:image/jpeg;base64,/9j/" }],
          duration_s: 3,
          video_path: null,
        },
      }),
    );
    assert.equal(withNull.result.isError, undefined);
    assert.equal(Object.hasOwn(sfx.mcpCalls[1].params.arguments, "video_path"), false);

    // 4. uploadRobloxDir fails fast on untrusted origin even on an empty directory
    const emptyDir = await makeTempDir();
    try {
      await assert.rejects(
        () => uploadRobloxDir({ dir: emptyDir, creator: { userId: "1" }, apiKey: "k", origin: "https://evil.example" }),
        /untrusted Roblox API origin/i,
      );
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }

    // 5. postBinary rejects non-Uint8Array/Buffer payloads without valid byteLength
    const fetcher = createFetcher({ origin: sfx.origin, apiKey: SFXMINT_KEY });
    await assert.rejects(
      () => fetcher.postBinary(new URL("/api/v1/tools/video-upload", sfx.origin), new Blob(["abc"]), { contentType: "video/mp4" }),
      TypeError,
    );
  } finally {
    if (prevKey === undefined) delete process.env.SFXMINT_API_KEY;
    else process.env.SFXMINT_API_KEY = prevKey;
    await rm(dir, { recursive: true, force: true });
    await sfx.close().catch(() => {});
  }
});
