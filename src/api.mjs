// SFXMint JSON API client. Node 20+, no dependencies. The library never needs a key; when
// SFXMINT_API_KEY is set, API and MCP calls carry it so they show in that account's usage (a
// revoked key is refused). File downloads never carry it.
//
// Three lookup branches, same shape out: { role, sound } where `sound` always carries
// `format_metadata` so the caller can verify bytes. These are branches, not a sequence —
// see https://sfxmint.com/api/docs
//
// `/api/v1/roles/{role}` does not return format_metadata, so the role branch makes a second
// hop to `/api/v1/sounds/{slug}`. That keeps integrity checks identical across all branches
// instead of leaving one of them unverified.

import { readFileSync } from "node:fs";

export const DEFAULT_ORIGIN = "https://sfxmint.com";
export const FORMATS = ["mp3", "wav", "ogg"];
export const STYLES = ["balanced", "crisp", "soft", "spacious"];
export const CLI_VERSION_HEADER = "X-SFXMint-Cli-Version";
export const CLI_LATEST_HEADER = "X-SFXMint-Cli-Latest";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ?? null };
}

/** True when `latest` is strictly newer than `current` (ignores invalid strings and prereleases of the same version). */
export function isNewerSemver(latest, current) {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;
  return a.prerelease === null && b.prerelease !== null;
}

function readPackageVersion() {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof version === "string" && version.trim() ? version.trim() : null;
  } catch {
    return null;
  }
}

export const CLI_VERSION = readPackageVersion();

const SFXMINT_FILE_HOST = /(^|\.)sfxmint\.com$|^localhost$|^127\.0\.0\.1$|^\[::1\]$/;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isTrustedOrigin(url, trustedOrigin) {
  if (trustedOrigin) return url.origin === trustedOrigin;
  return SFXMINT_FILE_HOST.test(url.hostname);
}

function isSfxmintRequest(url, trustedOrigin) {
  if (!isTrustedOrigin(url, trustedOrigin)) return false;
  return (
    url.pathname.startsWith("/api/") ||
    url.pathname === "/mcp" ||
    url.pathname.startsWith("/dl/")
  );
}

/** Tells SFXMint the request came through this CLI. Changes nothing in the response. */
const VIA = "cli";

// Maintainer self-tests must not land in the `cli` channel they are meant to measure.
// SFXMINT_INTERNAL=1 marks a request as internal on both axes the site classifies on.
const INTERNAL_VIA = "internal";
const INTERNAL_UA = "Mozilla/5.0 (Macintosh) sfxmint-internal/1.0";

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export function parseOrigin(value) {
  const origin = new URL(value ?? DEFAULT_ORIGIN);
  if (origin.protocol !== "https:" && !LOCAL_HOSTS.includes(origin.hostname)) {
    throw new Error("HTTPS is required outside localhost");
  }
  return origin;
}

function apiUrl(origin, path, params = {}, via = VIA) {
  const url = new URL(path, origin);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  url.searchParams.set("via", via);
  return url;
}

export function createFetcher({
  timeoutMs = 30000,
  internal = false,
  apiKey = process.env.SFXMINT_API_KEY,
  version = CLI_VERSION,
  origin,
} = {}) {
  const via = internal ? INTERNAL_VIA : VIA;
  const userAgent = internal ? INTERNAL_UA : undefined;
  const key = typeof apiKey === "string" && apiKey.trim() ? apiKey.trim() : null;
  const cliVersion = typeof version === "string" && version.trim() ? version.trim() : null;
  const trustedOrigin = origin ? parseOrigin(String(origin)).origin : null;
  const state = { requests: 0, latestCliVersion: null };
  async function send(
    url,
    { method = "GET", body, contentType, rawBody = false, allowRedirect = true, timeout = timeoutMs } = {},
  ) {
    state.requests++;
    const initial = url instanceof URL ? url : new URL(String(url));
    const signal = AbortSignal.timeout(timeout);
    let currentUrl = initial;
    let currentMethod = method;
    let currentBody = body;
    let res;
    for (let hop = 0; ; hop++) {
      const headers = {};
      if (userAgent) headers["User-Agent"] = userAgent;
      // Only send auth and CLI version to trusted SFXMint targets, and never forward them after a cross-origin redirect.
      const sameOrigin = hop === 0 || currentUrl.origin === initial.origin;
      const sfxmintTarget = sameOrigin && isSfxmintRequest(currentUrl, trustedOrigin);
      if (cliVersion && sfxmintTarget) {
        headers[CLI_VERSION_HEADER] = cliVersion;
      }
      if (key && sfxmintTarget) {
        headers.Authorization = `Bearer ${key}`;
      }
      if (rawBody && currentBody !== undefined) {
        if (!Number.isInteger(currentBody?.byteLength) || currentBody.byteLength < 0) {
          throw new TypeError("Binary upload body must be a Buffer or Uint8Array with a known byteLength.");
        }
        headers["Content-Type"] = contentType ?? "application/octet-stream";
        headers["Content-Length"] = String(currentBody.byteLength);
        headers.Accept = "application/json";
      } else if (currentBody !== undefined) {
        headers["Content-Type"] = "application/json";
        headers.Accept = "application/json, text/event-stream";
      }
      res = await fetch(currentUrl, {
        method: currentMethod,
        body: currentBody === undefined ? undefined : rawBody ? currentBody : JSON.stringify(currentBody),
        signal,
        headers,
        redirect: "manual",
      });
      if (!REDIRECT_STATUSES.has(res.status)) break;
      if (!allowRedirect) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Refusing HTTP ${res.status} redirect for ${currentMethod} ${initial.pathname}`);
      }
      const location = res.headers.get("location");
      if (!location) break;
      if (hop >= MAX_REDIRECTS) {
        throw new Error(`Too many redirects for ${initial.pathname}`);
      }
      // Drain redirect response body if present before following next hop.
      await res.body?.cancel().catch(() => {});
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") {
        throw new Error(`Refusing redirect to unsupported protocol ${nextUrl.protocol}`);
      }
      if (currentUrl.protocol === "https:" && nextUrl.protocol !== "https:") {
        throw new Error("Refusing HTTPS-to-HTTP redirect");
      }
      if (nextUrl.protocol !== "https:" && !LOCAL_HOSTS.includes(nextUrl.hostname)) {
        throw new Error("HTTPS is required outside localhost");
      }
      if (nextUrl.origin !== currentUrl.origin && (currentBody !== undefined || currentMethod !== "GET")) {
        throw new Error(`Refusing cross-origin redirect for ${currentMethod} ${initial.pathname}`);
      }
      currentUrl = nextUrl;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
        currentMethod = "GET";
        currentBody = undefined;
      }
    }
    if (cliVersion && isSfxmintRequest(currentUrl, trustedOrigin)) {
      const advertised = res.headers?.get?.(CLI_LATEST_HEADER)?.trim();
      if (advertised && isNewerSemver(advertised, cliVersion)) {
        state.latestCliVersion = advertised;
      }
    }
    if (!res.ok) {
      const reply = await res.json().catch(() => null);
      // A JSON-RPC refusal (429 call_limit, rate_limited) keeps its message: it says what the user can do.
      const rpc = reply?.jsonrpc && reply.error && typeof reply.error === "object" ? reply.error : null;
      const detail = rpc?.message || reply?.message || reply?.error;
      const err = new Error(
        `HTTP ${res.status} ${currentUrl.pathname}${detail ? `: ${detail}` : ""}`,
      );
      err.status = res.status;
      if (reply && typeof reply === "object") err.body = reply;
      if (rpc) err.remote = rpc;
      throw err;
    }
    return res;
  }
  const get = (url) => send(url);
  /** A JSON-RPC message to the MCP endpoint, answered with JSON. */
  const post = async (url, body, { timeoutMs: timeout } = {}) =>
    (await send(url, { method: "POST", body, timeout })).json();
  /** A raw binary upload to an SFXMint API route, answered with JSON. */
  const postBinary = async (url, bytes, { contentType, timeoutMs: timeout } = {}) =>
    (await send(url, { method: "POST", body: bytes, contentType, rawBody: true, allowRedirect: false, timeout })).json();
  return { get, post, postBinary, json: async (url) => (await get(url)).json(), state, via, hasKey: key !== null };
}

/** What a limit's answer says to do, without the status line in front of it. */
export const limitWords = (err) => err.message.replace(/^HTTP \d+ \S+: /, "");

/** Full metadata for one slug, including per-format sha256 and byte counts. */
async function fetchSound(origin, fetcher, slug) {
  return fetcher.json(
    apiUrl(origin, `/api/v1/sounds/${encodeURIComponent(slug)}`, {}, fetcher.via),
  );
}

/**
 * Role branch. `roles` are ids or aliases: button-click, click, coin, jump, purchase-success…
 * Unknown role → 404 with a pointer to the index, surfaced as a readable error.
 */
export async function resolveRoles(origin, fetcher, roles, { style } = {}) {
  if (style && !STYLES.includes(style)) {
    throw new Error(`--style must be one of: ${STYLES.join(", ")}`);
  }
  const selections = [];
  const missingRoles = [];
  let stopped = null;
  for (const [index, role] of roles.entries()) {
    let head;
    try {
      head = await fetcher.json(
        apiUrl(origin, `/api/v1/roles/${encodeURIComponent(role)}`, { style }, fetcher.via),
      );
    } catch (err) {
      // Past the lookups' limit with sounds in hand: go on with those and say what is left.
      if (err.status === 429 && selections.length) {
        stopped = { message: limitWords(err), left: roles.slice(index) };
        break;
      }
      if (err.status === 404) {
        throw new Error(
          `Unknown role "${role}". Browse ${new URL("/api/v1/roles", origin).href} ` +
            `or use: sfxmint search "${role}"`,
        );
      }
      throw err;
    }
    // A known role whose default fails its own checks (a loop not yet verified seamless)
    // answers with an error and near matches, no slug. Report it like a set's missing role.
    if (!head.slug) {
      missingRoles.push(role);
      continue;
    }
    let sound;
    try {
      sound = await fetchSound(origin, fetcher, head.slug);
    } catch (err) {
      if (err.status !== 429 || !selections.length) throw err;
      stopped = { message: limitWords(err), left: roles.slice(index) };
      break;
    }
    selections.push({ role, sound: { ...sound, label: head.label } });
  }
  if (!selections.length) {
    throw new Error(
      `No file passes its checks yet for: ${missingRoles.join(", ")}. Near matches were not substituted.`,
    );
  }
  return { selections, missingRoles, stopped };
}

/** Set branch: a coherent kit for one product, as role → sound. */
export async function resolveSet(origin, fetcher, setId, { format } = {}) {
  let set;
  try {
    set = await fetcher.json(
      apiUrl(origin, `/api/v1/sets/${encodeURIComponent(setId)}`, { format }, fetcher.via),
    );
  } catch (err) {
    if (err.status === 404) {
      throw new Error(
        `Unknown set "${setId}". Browse ${new URL("/api/v1/sets", origin).href}`,
      );
    }
    throw err;
  }
  const selections = Object.entries(set.sounds ?? {}).map(([role, sound]) => ({
    role,
    sound,
  }));
  if (!selections.length) {
    throw new Error(
      `Set "${setId}" has no deliverable sounds` +
        (set.missing_roles?.length ? ` (missing: ${set.missing_roles.join(", ")})` : ""),
    );
  }
  // A set can be short a role. Deliver what exists and report the gap loudly rather than
  // failing the whole kit — but never quietly, or the project ships a silent event.
  return { selections, missingRoles: set.missing_roles ?? [] };
}

/**
 * Search branch: free text that matches no role. Hard conditions apply before the limit,
 * and near matches are never promoted into candidates — a gap is reported as a gap.
 */
export async function resolveSearch(
  origin,
  fetcher,
  query,
  { format, limit = 3, maxDurationMs, loop, category, pick = 1 } = {},
) {
  if (!Number.isInteger(pick) || pick < 1 || pick > limit) {
    throw new Error(`--pick must be an integer between 1 and ${limit}`);
  }
  const result = await fetcher.json(
    apiUrl(
      origin,
      "/api/v1/search",
      {
        q: query,
        response: "structured",
        limit,
        format,
        category,
        max_duration_ms: maxDurationMs,
        loop: loop === undefined ? undefined : String(loop),
      },
      fetcher.via,
    ),
  );
  const candidate = result.candidates?.[pick - 1];
  if (!candidate) {
    const near = result.near_matches?.length ?? 0;
    throw new Error(
      `No candidate meets the stated conditions for "${query}"` +
        (near ? ` (${near} near matches were not substituted).` : ".") +
        " Relax a condition or try a different description.",
    );
  }
  // Structured candidates carry checks but not always full format_metadata; resolve the slug.
  const sound = await fetchSound(origin, fetcher, candidate.slug);
  return {
    selections: [
      {
        role: candidate.slug,
        sound: {
          ...sound,
          checks: candidate.checks,
          unverified_requirements: candidate.unverified_requirements,
        },
      },
    ],
    requestId: result.request_id ?? null,
  };
}
