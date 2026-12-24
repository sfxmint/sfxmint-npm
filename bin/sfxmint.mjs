#!/usr/bin/env node
// SFXMint CLI — put free CC0 sound effects into a project by role name.
// Node 20+, no dependencies, no API key. https://sfxmint.com

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";
import {
  DEFAULT_ORIGIN,
  FORMATS,
  STYLES,
  createFetcher,
  parseOrigin,
  resolveRoles,
  resolveSearch,
  resolveSet,
} from "../src/api.mjs";
import { downloadAll, MANIFEST_FILE } from "../src/download.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(
  await readFile(join(here, "..", "package.json"), "utf8"),
);

const FLAGS_WITH_VALUE = new Set([
  "out",
  "format",
  "style",
  "set",
  "origin",
  "limit",
  "pick",
  "category",
  "max-duration-ms",
  "loop",
  "user",
  "group",
  "luau",
  "map",
  "roblox-origin",
]);

function parseArgs(argv) {
  const flags = new Map();
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s);
    if (inline !== undefined) {
      flags.set(name, inline);
    } else if (FLAGS_WITH_VALUE.has(name)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`--${name} needs a value`);
      }
      flags.set(name, value);
    } else {
      flags.set(name, true);
    }
  }
  return { flags, positional };
}

const HELP = `sfxmint ${version} — free CC0 sound effects for apps and games

  npx sfxmint add coin jump hit          one file per role, into public/sounds
  npx sfxmint add --set platformer       a whole kit; takes SFXMINT_API_KEY
  npx sfxmint search "glass break"       free text when no role fits
  npx sfxmint list roles                 browse roles (or: list sets)
  npx sfxmint tools                      list all live MCP + local tools (token-saving CLI)
  npx sfxmint help <tool>                show live parameter schema for one tool
  npx sfxmint guide                      print live server workflow instructions
  npx sfxmint call <tool> '<json>'       call any live MCP or local tool (compact output; --raw for full)
  npx sfxmint mcp                        the same library as a local MCP server (stdio)
  npx sfxmint roblox-upload assets/sfx   upload local audio to Roblox Open Cloud → SoundConfig.luau

Options
  --out <dir>          where files land            (default: public/sounds)
  --format <fmt>       ${FORMATS.join(" | ")}                 (default: mp3)
                       mp3 and wav are free alike within the daily downloads; ogg is free, older sounds only
  --style <style>      ${STYLES.join(" | ")}
                       re-ranks a role's family by measured acoustics
  --force              replace an existing file with different content
  --json               machine-readable output
  --raw                print full uncompacted MCP JSON (for: sfxmint call)
  --origin <url>       API origin                 (default: ${DEFAULT_ORIGIN})

Search only
  --limit <n>          candidates to request      (default: 3)
  --pick <n>           which candidate to take    (default: 1)
  --max-duration-ms <n>  hard limit, applied before ranking
  --loop <true|false>  require loop-prepared audio
  --category <name>    narrow to a known family

MCP
  sfxmint mcp          stdio server for Claude Code, Cursor, Cline and other agents:
                       search_sounds, get_role_sound, get_sound, get_sound_set (search with no key).

Roblox Open Cloud upload
  sfxmint roblox-upload [dir] --user <userId> | --group <groupId>
                       uploads local .mp3/.ogg/.wav/.flac files straight to apis.roblox.com using
                       ROBLOX_OPEN_CLOUD_KEY (stays local, never sent to sfxmint.com), skips files
                       already uploaded (by SHA-256), and writes SoundConfig.luau.
  --user <id>          Roblox user ID (or ROBLOX_USER_ID)
  --group <id>         Roblox group ID (or ROBLOX_GROUP_ID)
  --luau <path>        where SoundConfig.luau lands (default: <dir>/SoundConfig.luau; --no-luau skips)
  --map <path>         SHA-256 dedupe map           (default: <dir>/roblox-assets.json)
  --dry-run            show what would upload without spending Roblox upload slots

Everything is CC0 1.0: commercial use, no attribution.
Searching needs no key or signup (20 lookups a day). Downloads take SFXMINT_API_KEY, a free
account's key (https://sfxmint.com/dashboard/keys): 100 lookups and 3 downloads a day, as on the
website. A key with download credits (one a sound in every format, never expiring) goes past the limits.
File checks confirm bytes, not suitability — preview each cue in context.
Docs: https://sfxmint.com/api/docs
`;

function formatSize(bytes) {
  return bytes < 1024 * 1024
    ? `${Math.round(bytes / 1024)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function listing(origin, fetcher, what) {
  const path = what === "sets" ? "/api/v1/sets" : "/api/v1/roles";
  const url = new URL(path, origin);
  url.searchParams.set("via", fetcher.via);
  const rows = await fetcher.json(url);
  return rows.map((row) =>
    what === "sets"
      ? { id: row.id, name: row.name, use_for: row.use_for, roles: row.roles }
      : { role: row.role, label: row.label, audiences: row.audiences },
  );
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

let noticedLatestCli = null;
function recordLatestCli(v) {
  if (v) noticedLatestCli = v;
}
function flushUpdateNotice() {
  if (
    !noticedLatestCli ||
    !version ||
    process.env.SFXMINT_INTERNAL === "1" ||
    process.env.SFXMINT_NO_UPDATE_NOTIFIER === "1"
  ) {
    return;
  }
  process.stderr.write(
    `\n  Update available: sfxmint ${version} -> ${noticedLatestCli} (run: npm i -g sfxmint@latest or npx -y sfxmint@latest ...)\n`,
  );
  noticedLatestCli = null;
}

async function main() {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] === "call") {
    const {
      executeDynamicCall,
      fetchLiveTools,
      formatCallOutput,
      formatToolHelp,
      parseCallArgv,
    } = await import("../src/dynamic-cli.mjs");
    const needsStdin = rawArgv.includes("-") || rawArgv.includes("--stdin");
    const stdinText = needsStdin ? await readStdinText() : "";
    const parsed = parseCallArgv(rawArgv.slice(1), { stdinText });
    const callOrigin = parseOrigin(parsed.control.origin);
    if (parsed.control.help) {
      if (!parsed.toolName) {
        process.stdout.write(HELP);
        return;
      }
      const tools = await fetchLiveTools({
        origin: callOrigin,
        internal: process.env.SFXMINT_INTERNAL === "1",
        version,
        onLatestVersion: recordLatestCli,
      });
      const match = tools.find((t) => t.name === parsed.toolName);
      if (!match) {
        throw new Error(`Unknown tool "${parsed.toolName}". Run: sfxmint tools`);
      }
      process.stdout.write(
        parsed.control.json ? `${JSON.stringify(match, null, 2)}\n` : formatToolHelp(match),
      );
      flushUpdateNotice();
      return;
    }
    const { result, isError, paramHint, latestCliVersion } = await executeDynamicCall({
      toolName: parsed.toolName,
      args: parsed.args,
      origin: callOrigin,
      robloxOrigin: parsed.control.robloxOrigin,
      internal: process.env.SFXMINT_INTERNAL === "1",
      version,
    });
    recordLatestCli(latestCliVersion);
    process.stdout.write(formatCallOutput(result, { raw: parsed.control.raw }));
    if (isError) {
      if (paramHint) process.stderr.write(`\n  ${paramHint.replace(/\n/g, "\n  ")}\n`);
      process.exitCode = 1;
    }
    flushUpdateNotice();
    return;
  }

  const { flags, positional } = parseArgs(rawArgv);

  if (positional[0] === "help" && positional[1]) {
    const { fetchLiveTools, formatToolHelp } = await import("../src/dynamic-cli.mjs");
    const helpOrigin = parseOrigin(flags.get("origin"));
    const tools = await fetchLiveTools({
      origin: helpOrigin,
      internal: process.env.SFXMINT_INTERNAL === "1",
      version,
      onLatestVersion: recordLatestCli,
    });
    const name = positional[1];
    const match = tools.find((t) => t.name === name);
    if (!match) {
      const close = tools.filter((t) => t.name.includes(name) || name.includes(t.name)).map((t) => t.name);
      throw new Error(
        `Unknown tool "${name}".${close.length ? ` Did you mean: ${close.join(", ")}?` : ""} Run: sfxmint tools`,
      );
    }
    process.stdout.write(
      flags.has("json")
        ? `${JSON.stringify({ name: match.name, description: match.description, inputSchema: match.inputSchema }, null, 2)}\n`
        : formatToolHelp(match),
    );
    flushUpdateNotice();
    return;
  }

  if (flags.has("help") || flags.has("h") || positional[0] === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (flags.has("version") || flags.has("v")) {
    process.stdout.write(`${version}\n`);
    return;
  }

  const command = positional[0];
  if (!command) {
    process.stdout.write(HELP);
    return;
  }

  const origin = parseOrigin(flags.get("origin"));

  if (command === "tools") {
    const { fetchLiveTools, formatToolsList, shortDescription } = await import("../src/dynamic-cli.mjs");
    const tools = await fetchLiveTools({
      origin,
      internal: process.env.SFXMINT_INTERNAL === "1",
      version,
      onLatestVersion: recordLatestCli,
    });
    if (flags.has("json")) {
      process.stdout.write(
        `${JSON.stringify(
          {
            tools: tools.map((t) => ({
              name: t.name,
              description: shortDescription(t.description),
              required: Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : [],
              local: Boolean(t._local),
            })),
          },
          null,
          2,
        )}\n`,
      );
      flushUpdateNotice();
      return;
    }
    process.stdout.write(formatToolsList(tools));
    flushUpdateNotice();
    return;
  }

  if (command === "guide") {
    const { fetchLiveGuide } = await import("../src/dynamic-cli.mjs");
    const guide = await fetchLiveGuide({
      origin,
      internal: process.env.SFXMINT_INTERNAL === "1",
      version,
      onLatestVersion: recordLatestCli,
    });
    if (flags.has("json")) {
      process.stdout.write(`${JSON.stringify(guide, null, 2)}\n`);
      flushUpdateNotice();
      return;
    }
    process.stdout.write(`${guide.instructions}\n`);
    flushUpdateNotice();
    return;
  }

  if (command === "mcp") {
    // stdout carries JSON-RPC only from here on.
    const { createMcpServer, serveStdio } = await import("../src/mcp.mjs");
    await serveStdio(
      createMcpServer({
        origin,
        robloxOrigin: flags.get("roblox-origin"),
        internal: process.env.SFXMINT_INTERNAL === "1",
        version,
      }),
    );
    return;
  }

  if (command === "roblox-upload") {
    const { parseCreator, parseRobloxOrigin, uploadRobloxDir } = await import("../src/roblox.mjs");
    const asJson = flags.has("json");
    const dir = positional[1] ?? flags.get("out") ?? "assets/sfx";
    const creator = parseCreator({
      userId: flags.get("user") ?? process.env.ROBLOX_USER_ID,
      groupId: flags.get("group") ?? process.env.ROBLOX_GROUP_ID,
    });
    const robloxOrigin = parseRobloxOrigin(flags.get("roblox-origin"));
    const luauPath = flags.has("no-luau") ? false : flags.get("luau");
    const res = await uploadRobloxDir({
      dir,
      creator,
      apiKey: process.env.ROBLOX_OPEN_CLOUD_KEY?.trim(),
      mapPath: flags.get("map"),
      luauPath,
      origin: robloxOrigin,
      dryRun: flags.has("dry-run"),
      force: flags.has("force"),
    });
    if (asJson) {
      process.stdout.write(
        JSON.stringify(
          {
            dir: res.dir,
            creator: res.creator,
            dry_run: res.dryRun,
            map: res.mapPath,
            luau: res.luauPath,
            uploaded: res.uploaded,
            resumed: res.resumed,
            skipped: res.skipped,
            ...(res.failed ? { failed: res.failed } : {}),
          },
          null,
          2,
        ) + "\n",
      );
      if (res.failed) process.exitCode = 1;
      return;
    }
    const where = relative(process.cwd(), res.dir) || ".";
    const verb = res.dryRun ? "would upload" : "uploaded";
    const resumePart = res.resumed.length ? `, ${res.resumed.length} ${res.dryRun ? "would resume" : "resumed"}` : "";
    process.stdout.write(
      `\n  ${res.uploaded.length} ${verb}${resumePart}, ${res.skipped.length} unchanged (skipped) from ${where}/\n\n`,
    );
    for (const u of res.uploaded) {
      const id = u.soundId ?? `(${formatSize(u.bytes ?? 0)})`;
      process.stdout.write(`  + ${u.file.padEnd(24)} ${u.key.padEnd(18)} ${id}\n`);
    }
    for (const r of res.resumed) {
      process.stdout.write(`  ~ ${r.file.padEnd(24)} ${r.key.padEnd(18)} ${r.soundId ?? r.operationPath}\n`);
    }
    for (const s of res.skipped) {
      process.stdout.write(`  = ${s.file.padEnd(24)} ${s.key.padEnd(18)} ${s.soundId ?? `(same as ${s.duplicateOf})`}\n`);
    }
    if (!res.dryRun && (res.uploaded.length > 0 || res.resumed.length > 0 || res.skipped.length > 0)) {
      process.stdout.write(`\n  Map:  ${relative(process.cwd(), res.mapPath)}\n`);
      if (res.luauPath) {
        process.stdout.write(`  Luau: ${relative(process.cwd(), res.luauPath)}\n`);
      }
    }
    if (res.failed) {
      process.stderr.write(`\n  Stopped on ${res.failed.file}: ${res.failed.message}\n`);
      if (res.uploaded.length + res.resumed.length > 0) {
        process.stderr.write(`  Saved ${res.uploaded.length + res.resumed.length} completed upload(s) to ${relative(process.cwd(), res.mapPath)}. Re-run to resume.\n`);
      }
      process.exitCode = 1;
    }
    process.stdout.write("\n");
    return;
  }

  // SFXMINT_INTERNAL=1 keeps maintainer self-tests out of the cli channel.
  const fetcher = createFetcher({ internal: process.env.SFXMINT_INTERNAL === "1", version, origin });
  const asJson = flags.has("json");

  if (command === "list") {
    const what = positional[1] === "sets" ? "sets" : "roles";
    const rows = await listing(origin, fetcher, what);
    if (asJson) {
      process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
      return;
    }
    for (const row of rows) {
      process.stdout.write(
        what === "sets"
          ? `${row.id.padEnd(16)} ${row.name} — ${row.roles.length} roles\n`
          : `${row.role.padEnd(24)} ${row.label ?? ""}\n`,
      );
    }
    process.stdout.write(`\n${rows.length} ${what}.\n`);
    return;
  }

  if (command !== "add" && command !== "search") {
    throw new Error(`Unknown command "${command}". Run sfxmint --help`);
  }

  const format = flags.get("format") ?? "mp3";
  if (!FORMATS.includes(format)) {
    throw new Error(`--format must be one of: ${FORMATS.join(", ")}`);
  }
  const out = flags.get("out") ?? "public/sounds";

  let resolved;
  if (command === "search") {
    const query = positional.slice(1).join(" ").trim();
    if (!query) throw new Error('Nothing to search for. Try: sfxmint search "glass break"');
    const limit = Number(flags.get("limit") ?? 3);
    resolved = await resolveSearch(origin, fetcher, query, {
      format,
      limit,
      pick: Number(flags.get("pick") ?? 1),
      category: flags.get("category"),
      maxDurationMs: flags.get("max-duration-ms"),
      loop: flags.has("loop") ? flags.get("loop") !== "false" : undefined,
    });
  } else if (flags.has("set")) {
    resolved = await resolveSet(origin, fetcher, flags.get("set"), { format });
  } else {
    const roles = positional.slice(1);
    if (!roles.length) {
      throw new Error(
        "Name at least one role, e.g. sfxmint add coin jump — or use --set <id>.\n" +
          "Browse roles with: sfxmint list roles",
      );
    }
    resolved = await resolveRoles(origin, fetcher, roles, { style: flags.get("style") });
  }

  const { manifest, written, outDir, stopped: stoppedFiles } = await downloadAll(
    origin,
    fetcher,
    resolved.selections,
    { format, out, force: flags.has("force"), version },
  );
  // Stopped at a limit while looking the roles up, while fetching their files, or both.
  const stopped = stoppedFiles || resolved.stopped
    ? { message: (stoppedFiles ?? resolved.stopped).message, left: [...(stoppedFiles?.left ?? []), ...(resolved.stopped?.left ?? [])] }
    : null;

  const entries = written.map((file) => manifest.files[file.split(".")[0]]);
  const totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);

  const missing = resolved.missingRoles ?? [];

  if (asJson) {
    process.stdout.write(
      JSON.stringify(
        {
          out: outDir,
          format,
          files: entries,
          missing_roles: missing,
          ...(stopped ? { stopped_at_limit: stopped } : {}),
          requests: fetcher.state.requests,
        },
        null,
        2,
      ) + "\n",
    );
    if (stopped) process.exitCode = 1;
    return;
  }

  const where = relative(process.cwd(), outDir) || ".";
  process.stdout.write(
    `\n  ${written.length} file${written.length === 1 ? "" : "s"} → ${where}/ (${formatSize(totalBytes)})\n\n`,
  );
  for (const entry of entries) {
    const seconds = entry.duration_ms ? `${(entry.duration_ms / 1000).toFixed(1)}s` : "";
    process.stdout.write(
      `  ${entry.file.padEnd(22)} ${String(seconds).padEnd(6)} ${entry.title ?? entry.slug}\n`,
    );
  }
  process.stdout.write(
    `\n  Manifest: ${where}/${MANIFEST_FILE}   License: CC0 1.0 (no attribution)\n`,
  );
  if (missing.length) {
    process.stdout.write(
      flags.has("set")
        ? `  Not in this set: ${missing.join(", ")} — those events have no file yet.\n`
        : `  Skipped ${missing.join(", ")}: no file passes its checks yet.\n`,
    );
  }
  if (stopped) {
    process.stderr.write(`\n  Stopped at the limit. Not downloaded: ${stopped.left.join(", ")}\n  ${stopped.message}\n`);
    process.exitCode = 1;
  }
  process.stdout.write(`
  import { createSoundboard } from "sfxmint";
  import manifest from "./${where}/${MANIFEST_FILE}";

  const sfx = createSoundboard(manifest, { preload: ["${entries[0]?.file.split(".")[0] ?? "click"}"] });
  button.onclick = () => sfx.play("${entries[0]?.file.split(".")[0] ?? "click"}");

`);
}

main().catch((err) => {
  process.stderr.write(`\n  ${err.message}\n\n`);
  process.exitCode = 1;
});
