import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_VERSION, CLI_VERSION_HEADER, createFetcher, parseOrigin, resolveRoles, resolveSet, resolveSearch } from "../src/api.mjs";
import { downloadAll, webBase } from "../src/download.mjs";
import { startServer, makeSound, sha256 } from "./helpers.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "sfxmint-test-"));

test("webBase maps a public/ directory to a web path", () => {
  assert.equal(webBase("/app/public/sounds"), "/sounds");
  assert.equal(webBase("/app/public/assets/sfx"), "/assets/sfx");
  assert.equal(webBase("/app/static/sfx"), "");
});

test("role lookup makes a second hop for verifiable metadata and tags via=cli", async () => {
  const coin = makeSound("coin-01");
  const server = await startServer({
    "/api/v1/roles/coin": { role: "coin", label: "Coin", slug: "coin-01" },
    "/api/v1/sounds/coin-01": (u) => server.rewrite(coin.sound),
    "/dl/coin-01.mp3": coin.body,
  });
  const origin = parseOrigin(server.origin);
  const fetcher = createFetcher();
  const { selections } = await resolveRoles(origin, fetcher, ["coin"]);

  assert.equal(selections.length, 1);
  assert.equal(selections[0].sound.slug, "coin-01");
  assert.ok(selections[0].sound.format_metadata, "second hop supplies format_metadata");
  for (const req of server.requests) {
    assert.equal(req.search.get("via"), "cli", `${req.path} carries via=cli`);
  }
  await server.close();
});

test("internal mode keeps self-tests out of the cli channel", async () => {
  const coin = makeSound("coin-01");
  const server = await startServer({
    "/api/v1/roles/coin": { role: "coin", slug: "coin-01" },
    "/api/v1/sounds/coin-01": () => server.rewrite(coin.sound),
  });
  const fetcher = createFetcher({ internal: true });
  await resolveRoles(parseOrigin(server.origin), fetcher, ["coin"]);
  assert.ok(server.requests.every((r) => r.search.get("via") === "internal"));
  await server.close();
});

test("an API key goes to API calls and SFXMint's own files (their daily allowance), and no key means no header", async () => {
  const coin = makeSound("coin-01");
  const server = await startServer({
    "/api/v1/roles/coin": { role: "coin", slug: "coin-01" },
    "/api/v1/sounds/coin-01": () => server.rewrite(coin.sound),
    "/dl/coin-01.mp3": coin.body,
  });
  const origin = parseOrigin(server.origin);
  const keyed = createFetcher({ apiKey: "sfx_live_" + "a".repeat(40) });
  await resolveRoles(origin, keyed, ["coin"]);
  await keyed.get(new URL("/dl/coin-01.mp3", origin));
  for (const req of server.requests) {
    const want = req.path.startsWith("/api/") || req.path.startsWith("/dl/") ? `Bearer sfx_live_${"a".repeat(40)}` : null;
    assert.equal(req.authorization, want, `${req.path} authorization`);
    assert.equal(req.cliVersion, CLI_VERSION, `${req.path} carries X-SFXMint-Cli-Version`);
  }
  server.requests.length = 0;
  await resolveRoles(origin, createFetcher({ apiKey: "" }), ["coin"]);
  assert.ok(server.requests.every((r) => r.authorization === null), "keyless as before");
  assert.ok(server.requests.every((r) => r.cliVersion === CLI_VERSION), "keyless API calls still carry CLI version");
  await server.close();
});

test("cross-origin requests (including /api/*, /mcp, /dl/*) and cross-origin 302 redirects never receive Authorization or X-SFXMint-Cli-Version", async () => {
  const seen = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers ?? {} });
    return new Response("ok", { status: 200 });
  };
  try {
    const fetcher = createFetcher({ apiKey: "sfx_live_" + "c".repeat(40), version: "0.3.2" });
    await fetcher.get(new URL("https://cdn.example.invalid/dl/coin-01.mp3"));
    await fetcher.get(new URL("https://cdn.example.invalid/audio/coin-01.mp3"));
    await fetcher.get(new URL("https://evil.invalid/api/v1/roles/coin"));
    await fetcher.post(new URL("https://evil.invalid/mcp"), { jsonrpc: "2.0", id: 1, method: "ping" }).catch(() => {});
    await fetcher.get(new URL("https://sfxmint.com/dl/coin-01.mp3"));
    for (let i = 0; i < 4; i++) {
      assert.equal(seen[i].headers.Authorization, undefined, `${seen[i].url} must not receive Authorization`);
      assert.equal(seen[i].headers[CLI_VERSION_HEADER], undefined, `${seen[i].url} must not receive ${CLI_VERSION_HEADER}`);
    }
    assert.equal(seen[4].headers.Authorization, `Bearer sfx_live_${"c".repeat(40)}`);
    assert.equal(seen[4].headers[CLI_VERSION_HEADER], "0.3.2");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Real two-server HTTP 302/307/308 redirect tests: GET cross-origin strips headers; POST cross-origin is refused.
  const coin = makeSound("coin-01");
  const serverB = await startServer({
    "/dl/coin-01.mp3": coin.body,
    "/mcp": { jsonrpc: "2.0", id: 1, result: { leaked: true } },
  });
  const serverA = await startServer({
    "/dl/redirect-cross.mp3": { status: 302, headers: { location: `${serverB.origin}/dl/coin-01.mp3` } },
    "/dl/redirect-same.mp3": { status: 302, headers: { location: "/dl/coin-01.mp3" } },
    "/dl/coin-01.mp3": coin.body,
    "/mcp": (url) => ({
      status: Number(url.searchParams.get("code") || 307),
      headers: { location: `${serverB.origin}/mcp` },
    }),
  });
  try {
    const key = "sfx_live_" + "d".repeat(40);
    const fetcher = createFetcher({ apiKey: key, version: "0.3.2", origin: serverA.origin });
    const crossBytes = Buffer.from(await (await fetcher.get(new URL("/dl/redirect-cross.mp3", serverA.origin))).arrayBuffer());
    assert.deepEqual(crossBytes, coin.body);
    assert.equal(serverA.requests[0].authorization, `Bearer ${key}`);
    assert.equal(serverA.requests[0].cliVersion, "0.3.2");
    assert.equal(serverB.requests[0].authorization, null, "cross-origin 302 strips Authorization");
    assert.equal(serverB.requests[0].cliVersion, null, "cross-origin 302 strips X-SFXMint-Cli-Version");

    // Cross-origin 307/308 on POST /mcp must be refused so JSON-RPC bodies never reach another origin.
    serverB.requests.length = 0;
    for (const code of [307, 308]) {
      await assert.rejects(
        fetcher.post(new URL(`/mcp?code=${code}`, serverA.origin), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "generate_sound", arguments: { prompt: "secret prompt" } } }),
        /Refusing cross-origin redirect for POST \/mcp/,
      );
    }
    assert.equal(serverB.requests.length, 0, "cross-origin 307/308 never forwards POST body to server B");

    // Same-origin 302 preserves both headers.
    serverA.requests.length = 0;
    const sameBytes = Buffer.from(await (await fetcher.get(new URL("/dl/redirect-same.mp3", serverA.origin))).arrayBuffer());
    assert.deepEqual(sameBytes, coin.body);
    assert.equal(serverA.requests.length, 2);
    assert.ok(serverA.requests.every((r) => r.authorization === `Bearer ${key}` && r.cliVersion === "0.3.2"));
  } finally {
    await serverA.close();
    await serverB.close();
  }

  // HTTPS-to-HTTP protocol downgrade redirect is refused before hitting the downgrade target.
  const downgradeTargets = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const href = String(url);
    downgradeTargets.push(href);
    if (href === "https://sfxmint.com/dl/coin-01.mp3") {
      return new Response(null, { status: 302, headers: { location: "http://cdn.example.invalid/coin-01.mp3" } });
    }
    return new Response("unexpected", { status: 200 });
  };
  try {
    const fetcher = createFetcher({ apiKey: "sfx_live_" + "e".repeat(40), version: "0.3.2" });
    await assert.rejects(
      fetcher.get(new URL("https://sfxmint.com/dl/coin-01.mp3")),
      /Refusing HTTPS-to-HTTP redirect/,
    );
    assert.deepEqual(downgradeTargets, ["https://sfxmint.com/dl/coin-01.mp3"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("downloads verified bytes and writes a manifest", async () => {
  const coin = makeSound("coin-01");
  const server = await startServer({
    "/api/v1/sounds/coin-01": () => server.rewrite(coin.sound),
    "/dl/coin-01.mp3": coin.body,
  });
  const origin = parseOrigin(server.origin);
  const fetcher = createFetcher();
  const out = await tmp();
  const sound = server.rewrite(coin.sound);

  const { manifest, written } = await downloadAll(
    origin, fetcher, [{ role: "coin", sound }],
    { format: "mp3", out, version: "9.9.9" },
  );

  assert.deepEqual(written, ["coin.mp3"]);
  assert.equal(manifest.generated_by, "sfxmint@9.9.9");
  assert.equal(manifest.license, "CC0-1.0");
  assert.equal(manifest.files.coin.sha256, sha256(coin.body));
  assert.equal(sha256(await readFile(join(out, "coin.mp3"))), sha256(coin.body));
  assert.match(await readFile(join(out, "LICENSE.txt"), "utf8"), /CC0 1\.0/);
  const md = await readFile(join(out, "SOUNDS.md"), "utf8");
  assert.match(md, /\| coin \| coin\.mp3 \| \[/, "a row per role, the sound linked to its page");
  assert.ok(md.includes(`(${sound.page_url})`), "links the sound's page");
  await server.close();
});

test("keeps the Missing section an agent wrote in SOUNDS.md", async () => {
  const coin = makeSound("coin-01");
  const server = await startServer({
    "/api/v1/sounds/coin-01": () => server.rewrite(coin.sound),
    "/dl/coin-01.mp3": coin.body,
  });
  const out = await tmp();
  await mkdir(out, { recursive: true });
  const missing = "## Missing\n\n- Boss roar: https://sfxmint.com/s/0123456789";
  await writeFile(join(out, "SOUNDS.md"), `# Sound effects\n\nold table\n\n${missing}\n\n## Notes\n\nnot ours\n`);
  await downloadAll(parseOrigin(server.origin), createFetcher(), [{ role: "coin", sound: server.rewrite(coin.sound) }], { format: "mp3", out });
  const md = await readFile(join(out, "SOUNDS.md"), "utf8");
  assert.match(md, /\| coin \| coin\.mp3 \|/, "the table is written again");
  assert.ok(md.trimEnd().endsWith(missing), "the Missing section stays, at the end");
  assert.ok(!md.includes("old table"), "the rest is the CLI's own");
  await server.close();
});

test("rejects a checksum mismatch rather than writing the file", async () => {
  const coin = makeSound("coin-01");
  const server = await startServer({
    "/dl/coin-01.mp3": Buffer.from("different bytes entirely"),
  });
  const origin = parseOrigin(server.origin);
  const out = await tmp();
  await assert.rejects(
    downloadAll(origin, createFetcher(), [{ role: "coin", sound: server.rewrite(coin.sound) }], {
      format: "mp3", out,
    }),
    /size mismatch|checksum mismatch/,
  );
  await assert.rejects(readFile(join(out, "coin.mp3")), { code: "ENOENT" });
  await server.close();
});

test("refuses an unmet hard condition", async () => {
  const origin = parseOrigin("https://example.com");
  const fetcher = createFetcher();
  const base = makeSound("x-01").sound;

  await assert.rejects(
    downloadAll(origin, fetcher, [
      { role: "x", sound: { ...base, checks: [{ name: "max_duration", hard: true, state: "unmet" }] } },
    ], { format: "mp3", out: await tmp() }),
    /required condition is not confirmed.*max_duration/,
  );
});

test("refuses a file whose format has no checksum evidence", async () => {
  const sound = makeSound("x-01").sound;
  delete sound.format_metadata.mp3.sha256;
  await assert.rejects(
    downloadAll(parseOrigin("https://example.com"), createFetcher(),
      [{ role: "x", sound }], { format: "mp3", out: await tmp() }),
    /missing file evidence/,
  );
});

test("refuses a file served from an unexpected origin", async () => {
  const sound = makeSound("x-01").sound;
  sound.mp3_url = "https://elsewhere.invalid/dl/x-01.mp3";
  await assert.rejects(
    downloadAll(parseOrigin("https://example.com"), createFetcher(),
      [{ role: "x", sound }], { format: "mp3", out: await tmp() }),
    /unexpected file origin/,
  );
});

test("accepts underscored set role keys (needs_input, add_to_cart)", async () => {
  const cue = makeSound("ui-alert-11");
  const server = await startServer({
    "/api/v1/sets/kit": () => server.rewrite({
      id: "kit", missing_roles: ["done"],
      sounds: { needs_input: cue.sound, add_to_cart: cue.sound },
    }),
    "/dl/ui-alert-11.mp3": cue.body,
  });
  const origin = parseOrigin(server.origin);
  const fetcher = createFetcher();
  const { selections, missingRoles } = await resolveSet(origin, fetcher, "kit");

  assert.deepEqual(missingRoles, ["done"], "an incomplete set reports the gap, not an error");
  const { manifest } = await downloadAll(origin, fetcher, selections, {
    format: "mp3", out: await tmp(),
  });
  assert.deepEqual(Object.keys(manifest.files).sort(), ["add_to_cart", "needs_input"]);
  await server.close();
});

test("will not overwrite different content without --force", async () => {
  const coin = makeSound("coin-01");
  const server = await startServer({ "/dl/coin-01.mp3": coin.body });
  const origin = parseOrigin(server.origin);
  const fetcher = createFetcher();
  const out = await tmp();
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "coin.mp3"), Buffer.from("someone else's file"));
  const selection = [{ role: "coin", sound: server.rewrite(coin.sound) }];

  await assert.rejects(
    downloadAll(origin, fetcher, selection, { format: "mp3", out }),
    /already exists with different content/,
  );
  const forced = await downloadAll(origin, fetcher, selection, { format: "mp3", out, force: true });
  assert.deepEqual(forced.written, ["coin.mp3"]);
  await server.close();
});

test("a second add keeps earlier roles in the manifest", async () => {
  const coin = makeSound("coin-01");
  const jump = makeSound("jump-01");
  const server = await startServer({
    "/dl/coin-01.mp3": coin.body,
    "/dl/jump-01.mp3": jump.body,
  });
  const origin = parseOrigin(server.origin);
  const fetcher = createFetcher();
  const out = await tmp();

  await downloadAll(origin, fetcher, [{ role: "coin", sound: server.rewrite(coin.sound) }], { format: "mp3", out });
  const { manifest } = await downloadAll(origin, fetcher, [{ role: "jump", sound: server.rewrite(jump.sound) }], { format: "mp3", out });

  assert.deepEqual(Object.keys(manifest.files).sort(), ["coin", "jump"]);
  await server.close();
});

test("search reports a gap instead of substituting a near match", async () => {
  const server = await startServer({
    "/api/v1/search": { candidates: [], near_matches: [{ slug: "close-but-no" }] },
  });
  await assert.rejects(
    resolveSearch(parseOrigin(server.origin), createFetcher(), "glass break", {}),
    /No candidate meets the stated conditions.*near matches were not substituted/s,
  );
  await server.close();
});

test("a role with no file that passes its checks is reported, and the other roles still resolve", async () => {
  const coin = makeSound("coin-01");
  // The live API answers 200 with an error and near matches, e.g. a loop not yet verified seamless.
  const unverified = { error: "unverified_sound", near_matches: [{ role: "rain-loop", slug: "ambience-rain-01" }] };
  const server = await startServer({
    "/api/v1/roles/rain-loop": unverified,
    "/api/v1/roles/coin": { role: "coin", slug: "coin-01" },
    "/api/v1/sounds/coin-01": () => server.rewrite(coin.sound),
  });
  const { selections, missingRoles } = await resolveRoles(parseOrigin(server.origin), createFetcher(), ["rain-loop", "coin"]);

  assert.deepEqual(selections.map((s) => s.role), ["coin"]);
  assert.deepEqual(missingRoles, ["rain-loop"], "the gap is reported, not a crash");
  assert.ok(!server.requests.some((r) => r.path === "/api/v1/sounds/undefined"), "no lookup of an undefined slug");
  await server.close();
});

test("when no named role has a file, it is an error that names them", async () => {
  const server = await startServer({
    "/api/v1/roles/rain-loop": { error: "unverified_sound", near_matches: [] },
  });
  await assert.rejects(
    resolveRoles(parseOrigin(server.origin), createFetcher(), ["rain-loop"]),
    /No file passes its checks yet for: rain-loop\. Near matches were not substituted/,
  );
  await server.close();
});

test("an unknown role points at the index instead of failing opaquely", async () => {
  const server = await startServer({
    "/api/v1/roles/nope": { status: 404, body: { error: "not_found", message: "unknown role" } },
  });
  await assert.rejects(
    resolveRoles(parseOrigin(server.origin), createFetcher(), ["nope"]),
    /Unknown role "nope".*sfxmint search/s,
  );
  await server.close();
});

test("past a limit with files in hand: they are written and it says what is left", async () => {
  const coin = makeSound("coin-01");
  const message = "Daily keyless download limit reached: 5 sounds a day per network.";
  const server = await startServer({ "/dl/coin-01.mp3": coin.body, "/dl/jump-01.mp3": { status: 429, body: { error: "download_limit", message } } });
  const out = await mkdtemp(join(tmpdir(), "sfx-partial-"));
  const selections = [
    { role: "coin", sound: server.rewrite(coin.sound) },
    { role: "jump", sound: server.rewrite(makeSound("jump-01").sound) },
    { role: "hit", sound: server.rewrite(makeSound("hit-01").sound) },
  ];
  const { written, stopped } = await downloadAll(parseOrigin(server.origin), createFetcher(), selections, { format: "mp3", out });
  assert.deepEqual(written, ["coin.mp3"]);
  assert.deepEqual(stopped, { message, left: ["jump", "hit"] });
  assert.ok((await readFile(join(out, "coin.mp3"))).length > 0);
  await server.close();
});

test("past the lookups' limit partway through named roles: the ones found go on, and it says what is left", async () => {
  const coin = makeSound("coin-01");
  const message = "Daily limit reached: SFXMint allows 20 lookups and tool calls a day per network.";
  const server = await startServer({
    "/api/v1/roles/coin": { slug: "coin-01", label: "Coin" },
    "/api/v1/sounds/coin-01": coin.sound,
    "/api/v1/roles/jump": { status: 429, body: { error: "call_limit", message } },
  });
  const { selections, stopped } = await resolveRoles(parseOrigin(server.origin), createFetcher(), ["coin", "jump", "hit"]);
  assert.deepEqual(selections.map((s) => s.role), ["coin"]);
  assert.deepEqual(stopped, { message, left: ["jump", "hit"] });
  await server.close();

  // With nothing found yet, the limit's own words are the error.
  const full = await startServer({ "/api/v1/roles/coin": { status: 429, body: { error: "call_limit", message } } });
  await assert.rejects(resolveRoles(parseOrigin(full.origin), createFetcher(), ["coin"]), (err) => err.status === 429 && err.message.includes(message));
  await full.close();
});

test("requires HTTPS outside localhost", () => {
  assert.throws(() => parseOrigin("http://example.com"), /HTTPS is required/);
  assert.doesNotThrow(() => parseOrigin("http://localhost:8787"));
});

test("past the day's download allowance: nothing is written and the server's words are shown; a signed address is never kept", async () => {
  const coin = makeSound("coin-01");
  const message = "Daily keyless download limit reached: 20 sounds a day per network.";
  const server = await startServer({ "/dl/coin-01.mp3": { status: 429, body: { error: "download_limit", message } } });
  const out = await mkdtemp(join(tmpdir(), "sfx-limit-"));
  await assert.rejects(
    downloadAll(parseOrigin(server.origin), createFetcher(), [{ role: "coin", sound: server.rewrite(coin.sound) }], { format: "mp3", out }),
    (err) => err.status === 429 && err.message.includes(message),
  );
  await assert.rejects(readFile(join(out, "coin.mp3")), { code: "ENOENT" });
  await server.close();

  const signedServer = await startServer({ "/dl/coin-01.mp3": coin.body });
  const sound = signedServer.rewrite(coin.sound);
  sound.mp3_url += "?g=abc.123.sig";
  const kept = await mkdtemp(join(tmpdir(), "sfx-signed-"));
  const { manifest } = await downloadAll(parseOrigin(signedServer.origin), createFetcher(), [{ role: "coin", sound }], { format: "mp3", out: kept });
  assert.equal(manifest.files.coin.source_url, `${signedServer.origin}/dl/coin-01.mp3`);
  assert.doesNotMatch(await readFile(join(kept, "SOUNDS.md"), "utf8"), /g=/);
  await signedServer.close();
});
