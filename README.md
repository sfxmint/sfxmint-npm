# sfxmint

Put free CC0 sound effects into a web app or game by naming the event, not by hunting through a library — and with an API key, let coding agents generate custom SFX packs, voice/narration, looping ambience, instrumental BGM, and video foley over MCP.

```bash
npx sfxmint add coin jump hit
```

```
  3 files → public/sounds/ (66 KB)

  coin.mp3               2.0s   Double-Chime 8-Bit Coin Pickup 13
  jump.mp3               1.0s   Smooth 8-Bit Video Game Jump 01
  hit.mp3                1.0s   Cracking Punch Impact 25
```

Searching needs no API key or account; downloads take a free account's key in `SFXMINT_API_KEY` (make one at https://sfxmint.com/dashboard/keys, no card). Every file is [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/): commercial use, no attribution, no strings.

## Then play them

```js
import { createSoundboard } from "sfxmint";
import manifest from "./public/sounds/sounds.json";

const sfx = createSoundboard(manifest, { preload: ["coin"] });

button.onclick = () => sfx.play("coin");
```

That's the whole API surface you need. `sfx.setMuted()` toggles and remembers the preference; `sfx.stop()` cuts everything off.

## Why not just `new Audio(url)`

Finding sound files is the easy part. These three are what actually break:

- **Browsers block audio until the first user gesture.** A cue triggered on mount silently rejects, and on iOS an `HTMLAudioElement` stays locked unless that exact element was started inside a gesture — so cloning one for overlapping playback fails on phones. This package runs on Web Audio and resumes a single context on the first gesture, which covers every later cue.
- **Repeated cues cut each other off.** `audio.currentTime = 0` restarts the one element you have, so a fast second click truncates the first. Each `play()` here gets its own source node and they overlap.
- **A mute toggle has to survive a reload.** Persisted to `localStorage`, wrapped so private mode doesn't throw.

Safe to import during SSR — every method is inert until it runs in a browser.

## CLI

```bash
npx sfxmint add coin jump hit         # one file per role
npx sfxmint add --set platformer      # a whole kit; takes SFXMINT_API_KEY (see sfxmint.com/pricing for packs)
npx sfxmint search "glass break"      # free text when no role fits
npx sfxmint list roles                # browse (or: list sets)
npx sfxmint tools                     # list all live MCP + local tools (token-saving dynamic CLI)
npx sfxmint help batch_search_sounds  # inspect live parameter schema for one tool
npx sfxmint guide                     # print live server workflow instructions
npx sfxmint call search_sounds '{"q":"coin","limit":3}'  # call any live MCP or local tool (compact output; --raw for full)
npx sfxmint mcp                       # the library as a local MCP server (stdio)
npx sfxmint roblox-upload assets/sfx --user <USER_ID>  # upload local SFX to Roblox Open Cloud → SoundConfig.luau
```

**Token-saving Dynamic CLI (`tools` / `help` / `guide` / `call`)**: Coding agents that prefer Bash over keeping an MCP server permanently attached can discover and invoke every live remote tool (and local `upload_to_roblox` / local `video_path` upload) on demand with zero idle context overhead. `sfxmint call` accepts inline JSON, `--kebab-case` flags (mapped to `snake_case`), or stdin (`-`), compacts noisy visual arrays (`acoustics.envelope` / `bands`) by default while preserving acoustics metrics, download URLs, SHA-256 hashes, `/listen` guidance, and 429/402 links, and always stays in sync with future server updates.

| Option | |
|---|---|
| `--out <dir>` | where files land (default `public/sounds`) |
| `--format <fmt>` | `mp3` (default), `wav` (lossless, no MP3 delay at the start, clean loops) or `ogg` (older sounds only); every format downloads free within the daily allowance |
| `--style <style>` | `balanced` (default), `crisp`, `soft`, `spacious` — re-ranks a role's family by measured acoustics |
| `--force` | replace an existing file that has different content |
| `--json` | machine-readable output |
| `--raw` | print full uncompacted MCP JSON (for `sfxmint call`) |

Roles are named by what they are for — `click`, `purchase-success`, `error`, `coin`, `jump`, `explosion`, `dialogue-blip`, `notification` — and aliases work, so `button-click` or `tap` finds `click`. Around 200 of them; `sfxmint list roles` prints the current set.

Running `add` again keeps what is already there, so you can collect cues as you build.

## What gets written

```
public/sounds/
  coin.mp3
  sounds.json     ← role → file, plus source URL, checksum, duration, license
  SOUNDS.md       ← the same list as a table, each sound linked to its page
  LICENSE.txt
```

Every download is checked against the byte count and SHA-256 the API reports; a mismatch is an error, not a warning. Nothing overwrites an existing file with different content unless you pass `--force`.

## MCP server for coding agents

```bash
npx -y sfxmint mcp
```

The same library as a local [MCP](https://modelcontextprotocol.io) server over stdio, so Claude Code, Cursor, Cline or any other MCP client can pick cues while it writes your code. Ten library tools plus a local-only Roblox upload tool; searching needs no key, downloads take a free account's key:

| Tool | For |
|---|---|
| `get_role_sound` | one named event: `click`, `coin`, `purchase-success`, `error`… |
| `get_sound_set` | a whole kit for one product, one sound per role |
| `search_sounds` | a description, hard limits (duration, loop, format), or a gap |
| `batch_search_sounds` | search 2–25 SFX and BGM cues in one call, with ready-to-use listen-page and gap drafts |
| `get_sound` | exact file metadata for one slug: URLs, SHA-256, measured acoustics |
| `search_music` | search the free CC0 instrumental BGM library by mood, genre, BPM or loop |
| `get_music_track` | exact file metadata for one free CC0 BGM track: full & loop WAV/MP3 URLs, SHA-256, BPM |
| `create_listen_page` | a page for you to hear candidates (free SFX, free BGM `bgm:<id>`, or your AI orders `order:<id>[:take]`), pick one each and leave notes |
| `get_picks` | what you picked on that page, with what each download costs today (with your key) |
| `check_connect` | after a keyless download was refused with a link and code and you pressed Connect on it: the API key it made on your account |
| `get_account` | read-only check for remaining library downloads and AI-made sounds on the current key |
| `upload_to_roblox` | local-only tool: upload local audio files/directories directly to Roblox Open Cloud (`ROBLOX_OPEN_CLOUD_KEY` read strictly from env) and generate `SoundConfig.luau` |

Remote tools forward to `https://sfxmint.com/mcp`; `upload_to_roblox` and local `video_path` auto-upload for video audio tools run locally in Node 20+.

**Claude Code**

```bash
claude mcp add sfxmint -- npx -y sfxmint mcp
```

**Cursor** (`~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project), **Cline** (MCP Servers → Configure MCP Servers), **Claude Desktop**, **Windsurf** and other clients take the same block:

```json
{
  "mcpServers": {
    "sfxmint": {
      "command": "npx",
      "args": ["-y", "sfxmint", "mcp"]
    }
  }
}
```

On Windows, if the client cannot start `npx` directly, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "sfxmint", "mcp"]`.

With `"env": { "SFXMINT_API_KEY": "sfx_live_…" }` in that block, every call carries the key and `tools/list` also exposes the account's AI generation and video audio tools. Without a key, only the free library tools are listed. Clients that connect to remote servers can skip the local process and add `https://sfxmint.com/mcp` directly.

## Honest limits

- **The library is AI-generated** or procedurally synthesized, then loudness-normalized and QC'd. Foley purists will hear it. Nothing is scraped or re-hosted from other libraries.
- **The free CC0 library covers sound effects, ambience, and curated instrumental BGM (`search_music`).** Custom SFX packs, voice/narration/dialogue, custom ambience/BGM, and synchronized video foley are available as paid AI generation tools with `SFXMINT_API_KEY` (or on the website at `/studio`, `/voice`, and `/music`). Sung vocals/lyrics are unsupported for music.
- **A file check is not a listening check.** The checksum proves you got the bytes the API described. Whether a cue suits your scene is something only a listen in context can tell.
- **Use has an allowance.** Without a key: 20 lookups and tool calls a day per network, and no downloads. Set `SFXMINT_API_KEY` to a free account's key for 100 calls and 3 different sound downloads a day, the website and the API together (a second format or a retry of one is not counted again); download credits on the account (one a sound, never expiring) go past the limits, one credit a sound in every format. Free downloads are WAV or MP3 alike, counted by sound, not format. Past a limit a file answers `429 download_limit` and a call `429 call_limit`; without a key, the download refusal carries a link and a short code (`/c/<code>`): sign in there and press Connect, and the agent picks up a key for your account (`check_connect`, or the refusal's `poll_url`) to keep in `.env`; the CLI keeps the files it already got, stops, and prints the limit message and what is left. Listening to an MP3 in a browser is never counted (a WAV fetched to listen is a download), and the manifest keeps each file's permanent address, never a signed one.
- **A set can be short a role, and a role can have no file that passes its checks yet.** Either way the CLI downloads the rest and tells you which event has no file yet, rather than failing the whole kit or leaving you to discover it in production.

## Roblox Studio upload (Open Cloud)

If you build in Roblox Studio / Rojo, `roblox-upload` uploads local `.mp3`, `.ogg`, `.wav` or `.flac` files directly from your machine to Roblox's Open Cloud Assets API, deduplicates by SHA-256 so you never burn monthly upload slots twice, and generates a typed `SoundConfig.luau` module with the real `rbxassetid://` IDs:

```bash
export ROBLOX_OPEN_CLOUD_KEY="…"   # Windows PowerShell: $env:ROBLOX_OPEN_CLOUD_KEY="…"
npx sfxmint roblox-upload assets/sfx --user 12345678 --luau src/shared/SoundConfig.luau
```

Use `--group <groupId>` for group-owned experiences, and `--dry-run` to preview what would upload before spending any quota. Your `ROBLOX_OPEN_CLOUD_KEY` goes only to `apis.roblox.com` and never touches `sfxmint.com`. Guide: https://sfxmint.com/guides/roblox-studio-sound-effects

## Also available

The same library as a remote [MCP server](https://github.com/sfxmint/sfxmint-mcp) (`https://sfxmint.com/mcp`, or OAuth 2.1 at `https://sfxmint.com/mcp/oauth`), or a plain [JSON API](https://sfxmint.com/api/docs) with [OpenAPI 3.1](https://sfxmint.com/api/openapi.json): search with no key, download with a free one.

**Zero-AI DSP & 5-Bus Cinema Mixer (0 AI sounds, with `SFXMINT_API_KEY` or OAuth):**

| Tool | For |
|---|---|
| `export_video_timeline` | 5-Bus Cinema Audio Mixer & NLE Timeline Exporter — render a broadcast-ready `-14 LUFS / -1 dBFS` stereo master WAV (and optional aligned 5-bus stems via `export_bus_stems`) plus DaVinci Resolve FCPXML, Premiere Pro XML, and Remotion JSON/TSX. Supports `bgm:<track_id>` with automatic `impact_ui` sidechain ducking, `mix_preset` (`shorts_cinema`, `dark_fantasy`, `scifi_action`, `clean_ui`, `dry_raw`), per-cue `hp_hz`/`pitch_semitones`/`reverb_wet`, and 0 extra mixing credits for paid pack/Pro accounts |
| `layer_sounds` | deterministically mix 2–4 library or owned WAVs with per-layer offset, gain, pitch, trim, and `-16 LUFS` leveling |
| `derive_variations` | derive 2–4 anti-repetition variations from one WAV at zero AI cost |

**When the library has no fit — or when a project needs voice, BGM, or video foley**, list missing cues in your project, or generate them. With `SFXMINT_API_KEY` set, the MCP server also exposes:

| Tool | For |
|---|---|
| `generate_sound` | custom SFX from a description (1–4 takes, auto-trimmed & leveled to -14 LUFS WAV + MP3/OGG) |
| `generate_sound_pack` | coordinated batch of 2–8 custom SFX in parallel with shared `style_hint` and `sounds.json` manifest |
| `generate_voice` | speech, narration, voiceovers, announcer callouts, and NPC dialogue up to 800 characters in 70+ languages (presets, custom `voice_description`, or character voice lock via `reference_order_id`) |
| `generate_voice_pack` | coordinated batch of 2–15 dialogue or narration lines in parallel with shared speaker/voice lock (`reference_order_id`), cumulative `timeline`, and `voice_manifest` |
| `generate_ambience` | 5–30s continuous environmental sound beds with seamless loop WAV |
| `generate_music` | ~30s instrumental background music (BGM) with seamless repeating loop WAV |
| `spot_video_sfx` | analyze a video clip (up to 120s; accepts a local `video_path` ≤5 MB in local MCP mode) to detect sound events, match CC0 library WAVs with `peak_ms` timestamps, and output `gap_pack_draft` |
| `generate_video_audio` | generate a frame-synced stereo WAV foley/ambience soundtrack from an uploaded video clip (accepts a local `video_path` ≤95 MB in local MCP mode) |
| `search_my_sounds` | browse and search your own previously generated sounds, voices, ambience, and BGM with fresh download URLs |
| `get_generation` / `get_video_audio` | poll pending generation or video audio jobs for fresh download links |

`POST https://sfxmint.com/api/v1/orders` does SFX/ambience/music generation over HTTP, and [AI Studio](https://sfxmint.com/studio), [Voice](https://sfxmint.com/voice), and [Music](https://sfxmint.com/music) cover the browser workflow. Making audio uses the AI-made sounds in the account's pack or subscription, counted apart from library downloads; a take that fails costs nothing. Made audio is not CC0: use it commercially in your own projects, but don't redistribute it as standalone audio files. The `add` and `search` commands never generate; `search` needs no key, `add` downloads with `SFXMINT_API_KEY`, and both send the key only when it is set, so their calls show in your usage.

## License

This package: MIT. The sound files it downloads: CC0 1.0.
