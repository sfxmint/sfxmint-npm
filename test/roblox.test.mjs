import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractAssetId,
  parseCreator,
  parseRobloxOrigin,
  readRobloxMap,
  renderSoundConfigLuau,
  scanAudioFiles,
  uploadRobloxDir,
  uploadSingleAudio,
} from "../src/roblox.mjs";

const execFileAsync = promisify(execFile);
const PKG_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

async function makeTempDir() {
  return mkdtemp(join(tmpdir(), "sfxmint-roblox-"));
}

test("parseCreator validates userId / groupId and rejects ambiguous or non-numeric input", () => {
  assert.deepEqual(parseCreator({ userId: "12345" }), { userId: "12345" });
  assert.deepEqual(parseCreator({ groupId: "98765" }), { groupId: "98765" });
  assert.throws(() => parseCreator({}), /Missing Roblox creator/);
  assert.throws(() => parseCreator({ userId: "1", groupId: "2" }), /not both/);
  assert.throws(() => parseCreator({ userId: "abc" }), /digits only/);
  assert.throws(() => parseCreator({ groupId: "12a" }), /digits only/);
});

test("parseRobloxOrigin allows only https://apis.roblox.com or loopback hosts", () => {
  assert.equal(parseRobloxOrigin().origin, "https://apis.roblox.com");
  assert.equal(parseRobloxOrigin("https://apis.roblox.com").origin, "https://apis.roblox.com");
  assert.equal(parseRobloxOrigin("http://127.0.0.1:4321").origin, "http://127.0.0.1:4321");
  assert.equal(parseRobloxOrigin("http://localhost:8080").origin, "http://localhost:8080");
  assert.throws(() => parseRobloxOrigin("http://apis.roblox.com"), /untrusted/);
  assert.throws(() => parseRobloxOrigin("https://evil.example.com"), /untrusted/);
  assert.throws(() => parseRobloxOrigin("https://apis.roblox.com.evil.com"), /untrusted/);
  assert.throws(() => parseRobloxOrigin("https://user:pass@apis.roblox.com"), /credentials/);
});

test("uploadSingleAudio rejects redirects and aborts hung fetches at timeoutMs", async () => {
  const item = {
    key: "click",
    file: "click.mp3",
    mime: "audio/mpeg",
    bytes: Buffer.from("BYTES"),
    sha256: "0".repeat(64),
    displayName: "click",
    description: "test",
  };

  // Redirect must be refused so x-api-key is never forwarded.
  await assert.rejects(
    () =>
      uploadSingleAudio({
        apiKey: "rbx_key",
        creator: { userId: "1" },
        item,
        fetchImpl: async (_url, opts) => {
          assert.equal(opts.redirect, "manual");
          return new Response(null, { status: 302, headers: { location: "https://evil.example.com" } });
        },
      }),
    /Refusing HTTP 302 redirect/,
  );

  // Hung fetch must be aborted when timeoutMs expires.
  let aborted = false;
  await assert.rejects(
    () =>
      uploadSingleAudio({
        apiKey: "rbx_key",
        creator: { userId: "1" },
        item,
        timeoutMs: 30,
        fetchImpl: (_url, opts) =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () => {
              aborted = true;
              reject(opts.signal.reason);
            });
          }),
      }),
    /timed out/,
  );
  assert.equal(aborted, true, "AbortSignal must fire on timeout");
});

test("extractAssetId reads assetId field or parses assets/<id> path", () => {
  assert.equal(extractAssetId({ response: { path: "assets/2205400862" } }), "2205400862");
  assert.equal(extractAssetId({ response: { assetId: "998877" } }), "998877");
  assert.equal(extractAssetId({ response: {} }), null);
});

test("scanAudioFiles assigns unique keys when 3+ files normalize identically", async () => {
  const dir = await makeTempDir();
  try {
    await writeFile(join(dir, "a!.wav"), Buffer.from("1"));
    await writeFile(join(dir, "a@.wav"), Buffer.from("2"));
    await writeFile(join(dir, "a#.wav"), Buffer.from("3"));
    const files = await scanAudioFiles(dir);
    assert.equal(files.length, 3);
    const keys = files.map((f) => f.key);
    assert.equal(new Set(keys).size, 3, `keys must be unique, got: ${keys.join(", ")}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("uploadRobloxDir uploads audio via multipart fileContent, polls operation, deduplicates same-batch duplicates, and skips unchanged on re-run", async () => {
  const dir = await makeTempDir();
  try {
    await writeFile(join(dir, "coin.mp3"), Buffer.from("FAKE_MP3_COIN_BYTES"));
    await writeFile(join(dir, "dup_coin.mp3"), Buffer.from("FAKE_MP3_COIN_BYTES"));
    await writeFile(join(dir, "hit.wav"), Buffer.from("FAKE_WAV_HIT_BYTES"));
    await writeFile(join(dir, "notes.txt"), "ignored non-audio");
    await writeFile(
      join(dir, "sounds.json"),
      JSON.stringify({
        files: {
          coin: { file: "coin.mp3", title: "Bright Coin Pickup", license: "CC0-1.0", page_url: "https://sfxmint.com/sounds/coin-01" },
        },
      }),
    );

    const calls = [];
    let nextId = 1000;
    const pollCounts = new Map();

    const fetchImpl = async (url, opts) => {
      const href = String(url);
      calls.push({ method: opts.method, href });
      assert.equal(opts.headers["x-api-key"], "rbx_secret_test");
      assert.equal(opts.redirect, "manual");

      if (opts.method === "POST" && href.endsWith("/assets/v1/assets")) {
        assert.ok(opts.body instanceof FormData, "upload body must be FormData");
        const meta = JSON.parse(opts.body.get("request"));
        const filePart = opts.body.get("fileContent");
        assert.equal(meta.assetType, "Audio");
        assert.deepEqual(meta.creationContext, { creator: { userId: "424242" } });
        assert.ok(filePart && typeof filePart.arrayBuffer === "function");
        if (filePart.name === "coin.mp3") {
          assert.equal(meta.displayName, "Bright Coin Pickup");
          assert.equal(filePart.type, "audio/mpeg");
        } else {
          assert.equal(filePart.type, "audio/wav");
        }
        const opId = `op-${++nextId}`;
        pollCounts.set(opId, 0);
        return new Response(JSON.stringify({ path: `operations/${opId}`, done: false }), { status: 200 });
      }

      if (opts.method === "GET" && href.includes("/assets/v1/operations/")) {
        const opId = href.split("/").pop();
        const n = (pollCounts.get(opId) ?? 0) + 1;
        pollCounts.set(opId, n);
        if (n === 1) {
          return new Response(JSON.stringify({ path: `operations/${opId}`, done: false }), { status: 200 });
        }
        const assetId = opId.replace("op-", "900");
        return new Response(
          JSON.stringify({
            path: `operations/${opId}`,
            done: true,
            response: { "@type": "type.googleapis.com/roblox.open_cloud.assets.v1.Asset", path: `assets/${assetId}`, revisionId: "1" },
          }),
          { status: 200 },
        );
      }

      throw new Error(`Unexpected fetch: ${opts.method} ${href}`);
    };

    const first = await uploadRobloxDir({
      dir,
      creator: { userId: "424242" },
      apiKey: "rbx_secret_test",
      fetchImpl,
      pollIntervalMs: 1,
      sleep: async () => {},
    });

    assert.equal(first.failed, null);
    // coin.mp3 + hit.wav uploaded (2 POSTs); coin_copy.mp3 reused coin.mp3's SHA-256 within the same batch!
    const postCount = calls.filter((c) => c.method === "POST").length;
    assert.equal(postCount, 2, "duplicate bytes in the same initial batch must only POST once");
    assert.equal(first.uploaded.length, 2);
    assert.equal(first.skipped.length, 1);
    assert.equal(first.assets.coin.soundId, "rbxassetid://9001001");
    assert.equal(first.assets.dup_coin.soundId, "rbxassetid://9001001");
    assert.equal(first.assets.hit.soundId, "rbxassetid://9001002");

    const luau = await readFile(join(dir, "SoundConfig.luau"), "utf8");
    assert.match(luau, /coin = \{ id = "rbxassetid:\/\/9001001", file = "coin\.mp3"/);
    assert.match(luau, /dup_coin = \{ id = "rbxassetid:\/\/9001001", file = "dup_coin\.mp3"/);
    assert.match(luau, /hit = \{ id = "rbxassetid:\/\/9001002", file = "hit\.wav"/);

    // Re-running with identical files should make ZERO HTTP requests.
    const callsBefore = calls.length;
    const second = await uploadRobloxDir({
      dir,
      creator: { userId: "424242" },
      apiKey: "rbx_secret_test",
      fetchImpl,
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(calls.length, callsBefore, "unchanged files must not trigger any Open Cloud upload");
    assert.equal(second.uploaded.length, 0);
    assert.equal(second.skipped.length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("uploadRobloxDir saves pending operation before polling and resumes polling on retry without re-POSTing", async () => {
  const dir = await makeTempDir();
  try {
    await writeFile(join(dir, "boom.mp3"), Buffer.from("BOOM_BYTES"));

    let posts = 0;
    let polls = 0;
    const fetchFailOnPoll = async (url, opts) => {
      if (opts.method === "POST") {
        posts += 1;
        return new Response(JSON.stringify({ path: "operations/op-resume-1", done: false }), { status: 200 });
      }
      polls += 1;
      return new Response("gateway timeout", { status: 504 });
    };

    const run1 = await uploadRobloxDir({
      dir,
      creator: { userId: "111" },
      apiKey: "rbx_key",
      fetchImpl: fetchFailOnPoll,
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(posts, 1);
    assert.equal(polls, 1);
    assert.ok(run1.failed, "first run should fail on 504 poll");

    // Pending operation must be persisted in map.
    const mapAfter1 = await readRobloxMap(join(dir, "roblox-assets.json"));
    const pendingEntries = Object.values(mapAfter1.creators["user:111"].pending);
    assert.equal(pendingEntries.length, 1);
    assert.equal(pendingEntries[0].operationPath, "operations/op-resume-1");

    // Retry must resume polling GET without issuing a second POST.
    const fetchResumeOk = async (url, opts) => {
      if (opts.method === "POST") {
        posts += 1;
        throw new Error("must not POST again when resuming pending operation");
      }
      assert.ok(String(url).endsWith("/assets/v1/operations/op-resume-1"));
      polls += 1;
      return new Response(
        JSON.stringify({ path: "operations/op-resume-1", done: true, response: { path: "assets/888999" } }),
        { status: 200 },
      );
    };

    const run2 = await uploadRobloxDir({
      dir,
      creator: { userId: "111" },
      apiKey: "rbx_key",
      fetchImpl: fetchResumeOk,
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(run2.failed, null);
    assert.equal(posts, 1, "still only 1 POST across both runs");
    assert.equal(run2.resumed.length, 1);
    assert.equal(run2.uploaded.length, 0);
    assert.equal(run2.assets.boom.assetId, "888999");
    assert.deepEqual(run2.pending, {});

    // Now test interrupted --force: POST succeeds (new op), poll fails; normal retry must resume new op instead of returning old 888999!
    let forcePosts = 0;
    const run3 = await uploadRobloxDir({
      dir,
      creator: { userId: "111" },
      apiKey: "rbx_key",
      force: true,
      fetchImpl: async (_url, opts) => {
        if (opts.method === "POST") {
          forcePosts += 1;
          return new Response(JSON.stringify({ path: "operations/op-force-2", done: false }), { status: 200 });
        }
        return new Response("timeout", { status: 504 });
      },
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(forcePosts, 1);
    assert.ok(run3.failed);

    const run4 = await uploadRobloxDir({
      dir,
      creator: { userId: "111" },
      apiKey: "rbx_key",
      fetchImpl: async (url, opts) => {
        assert.equal(opts.method, "GET", "normal retry after interrupted --force must resume GET without POST");
        assert.ok(String(url).endsWith("/assets/v1/operations/op-force-2"));
        return new Response(JSON.stringify({ path: "operations/op-force-2", done: true, response: { path: "assets/999000" } }), { status: 200 });
      },
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(run4.failed, null);
    assert.equal(run4.resumed.length, 1);
    assert.equal(run4.assets.boom.assetId, "999000");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("uploadRobloxDir preserves other creators' records and keeps untouched entries on partial --force failure", async () => {
  const dir = await makeTempDir();
  try {
    await writeFile(join(dir, "a_ok.mp3"), Buffer.from("BYTES_A"));
    await writeFile(join(dir, "b_two.mp3"), Buffer.from("BYTES_B"));

    let id = 100;
    const okFetch = async () => new Response(JSON.stringify({ done: true, response: { path: `assets/${++id}` } }), { status: 200 });

    // Upload for user:1
    await uploadRobloxDir({ dir, creator: { userId: "1" }, apiKey: "k", fetchImpl: okFetch, pollIntervalMs: 1, sleep: async () => {} });
    // Upload for group:2
    await uploadRobloxDir({ dir, creator: { groupId: "2" }, apiKey: "k", fetchImpl: okFetch, pollIntervalMs: 1, sleep: async () => {} });

    // Switching back to user:1 should reuse user:1's cached IDs with 0 HTTP calls.
    let called = 0;
    const back = await uploadRobloxDir({
      dir,
      creator: { userId: "1" },
      apiKey: "k",
      fetchImpl: async () => { called++; throw new Error("should not call"); },
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(called, 0);
    assert.equal(back.assets.a_ok.assetId, "101");
    assert.equal(back.assets.b_two.assetId, "102");

    // Partial --force on user:1: a_ok gets new ID 999, b_two fails with 429 -> b_two must keep old ID 102!
    let forceAttempt = 0;
    const partialForce = await uploadRobloxDir({
      dir,
      creator: { userId: "1" },
      apiKey: "k",
      force: true,
      fetchImpl: async () => {
        forceAttempt += 1;
        if (forceAttempt === 1) return new Response(JSON.stringify({ done: true, response: { path: "assets/999" } }), { status: 200 });
        return new Response(JSON.stringify({ message: "quota exceeded" }), { status: 429 });
      },
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    assert.ok(partialForce.failed && partialForce.failed.file === "b_two.mp3");
    assert.equal(partialForce.assets.a_ok.assetId, "999");
    assert.equal(partialForce.assets.b_two.assetId, "102", "untouched entry must keep its previous ID on partial --force");

    // group:2 must remain intact in the map file.
    const saved = await readRobloxMap(join(dir, "roblox-assets.json"));
    assert.equal(saved.creators["group:2"].assets.a_ok.assetId, "103");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("uploadRobloxDir rejects colliding output paths and concurrent lock", async () => {
  const dir = await makeTempDir();
  try {
    const audioPath = join(dir, "jump.mp3");
    await writeFile(audioPath, Buffer.from("JUMP"));

    // --map === --luau rejected
    await assert.rejects(
      () => uploadRobloxDir({ dir, creator: { userId: "1" }, mapPath: join(dir, "same.out"), luauPath: join(dir, "same.out"), dryRun: true }),
      /cannot point to the same file/,
    );
    // --luau colliding with input audio rejected (direct & via symlink)
    await assert.rejects(
      () => uploadRobloxDir({ dir, creator: { userId: "1" }, luauPath: audioPath, dryRun: true }),
      /collides with input audio/,
    );
    const linkDir = await makeTempDir();
    try {
      const aliasDir = join(linkDir, "alias");
      await symlink(dir, aliasDir);
      await assert.rejects(
        () => uploadRobloxDir({ dir, creator: { userId: "1" }, luauPath: join(aliasDir, "jump.mp3"), dryRun: true }),
        /collides with input audio/,
      );
      // --luau colliding with reserved lockfile rejected
      await assert.rejects(
        () => uploadRobloxDir({ dir, creator: { userId: "1" }, luauPath: join(dir, "roblox-assets.json.lock"), dryRun: true }),
        /reserved lock file/,
      );
      // --map or --luau colliding with sounds.json rejected
      await assert.rejects(
        () => uploadRobloxDir({ dir, creator: { userId: "1" }, mapPath: join(dir, "sounds.json"), dryRun: true }),
        /sounds\.json/,
      );
      await assert.rejects(
        () => uploadRobloxDir({ dir, creator: { userId: "1" }, luauPath: join(dir, "sounds.json"), dryRun: true }),
        /sounds\.json/,
      );
    } finally {
      await rm(linkDir, { recursive: true, force: true });
    }
    // Dry-run deduplicates identical new files in the same batch (counts 1 new upload, 1 skipped)
    await writeFile(join(dir, "jump_dup.mp3"), Buffer.from("JUMP"));
    const dry = await uploadRobloxDir({ dir, creator: { userId: "1" }, dryRun: true });
    assert.equal(dry.uploaded.length, 1, "dry-run must count duplicate new files as 1 upload slot");
    assert.equal(dry.skipped.length, 1);
    // Existing lock file blocks concurrent non-dry-run upload
    const lockPath = join(dir, "roblox-assets.json.lock");
    await writeFile(lockPath, '{"pid":99999}\n');
    await assert.rejects(
      () => uploadRobloxDir({ dir, creator: { userId: "1" }, apiKey: "k" }),
      /lock file exists/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("renderSoundConfigLuau quotes Luau keywords and non-identifier keys safely", () => {
  const out = renderSoundConfigLuau({
    click: { soundId: "rbxassetid://1", file: "click.mp3" },
    "level-up": { soundId: "rbxassetid://2", file: "level-up.mp3" },
    end: { soundId: "rbxassetid://3", file: "end.mp3" },
    "8bit_jump": { soundId: "rbxassetid://4", file: "8bit_jump.wav" },
  });
  assert.match(out, /\tclick = \{ id = "rbxassetid:\/\/1"/);
  assert.match(out, /\t\["level-up"\] = \{ id = "rbxassetid:\/\/2"/);
  assert.match(out, /\t\["end"\] = \{ id = "rbxassetid:\/\/3"/);
  assert.match(out, /\t\["8bit_jump"\] = \{ id = "rbxassetid:\/\/4"/);
});

test("CLI roblox-upload --dry-run --json works without key and rejects missing option values before flags", async () => {
  const dir = await makeTempDir();
  try {
    await writeFile(join(dir, "jump.mp3"), Buffer.from("FAKE_JUMP_DATA"));
    const { stdout } = await execFileAsync(
      process.execPath,
      [join(PKG_ROOT, "bin/sfxmint.mjs"), "roblox-upload", dir, "--user", "12345", "--dry-run", "--json"],
      { env: { ...process.env, ROBLOX_OPEN_CLOUD_KEY: "" } },
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.dry_run, true);
    assert.equal(parsed.uploaded.length, 1);
    assert.equal(parsed.uploaded[0].file, "jump.mp3");
    assert.equal(parsed.skipped.length, 0);
    await assert.rejects(() => readFile(join(dir, "roblox-assets.json")), { code: "ENOENT" });

    // Missing value for --map followed by --dry-run must error instead of swallowing --dry-run.
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [join(PKG_ROOT, "bin/sfxmint.mjs"), "roblox-upload", dir, "--user", "12345", "--map", "--dry-run"],
          { env: { ...process.env, ROBLOX_OPEN_CLOUD_KEY: "should_not_be_used" } },
        ),
      /--map needs a value/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
