// The library tools of https://sfxmint.com/mcp (worker/routes/mcp.ts, TOOLS), the ones `sfxmint mcp`
// always lists: same names and input schemas, which scripts/test-pkg-mcp.mjs holds to the Worker. Each
// description says only what its tool does and names no other tool, as directories require (98eb9324);
// the remote server's own descriptions point from one tool to another, so they are not used here.

// The library tools only read (a listening page is written, nothing of the user's): clients can run them without a confirmation prompt.
export const LIBRARY_TOOLS = [
  {
    "name": "search_sounds",
    "description": "Free-text search over the SFXMint library of free CC0 sound effects, by a description of the sound such as 'door slam', 'soft UI confirmation chime' or 'coin pickup'. Hard constraints (duration, loop, format, excluded words) apply to every result. results hold sounds whose text has every word of the query; when there are none, closest lists the nearest sounds that meet every hard constraint, best first, each with missing_terms. library_fit says how well the library covers the request (full, close, weak, none). Returns direct, hotlinkable MP3 and WAV URLs and verified OGG (Vorbis) URLs where available, no attribution required, plus acoustics measured from the WAV (onset_ms, peak_ms, audible_ms, attack_ms, tail_ms, centroid_hz, peak_dbfs, rms_dbfs), character labels like 'bright · punchy · tight', loop/file-QC status, and score/match as ranking evidence only (role = known role default, exact = all words hit, partial = some words hit, semantic = nearest by meaning). Free downloads are WAV or MP3 alike, counted by sound, not format.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string",
          "description": "Use concise English search terms for the source or event, action and essential audible traits from the user's request or project context: 'door slam', 'soft UI confirmation chime', 'coin pickup'. A single clear source such as 'thunder' is valid; do not pad it. Translate other languages while preserving meaning. Avoid full generation prompts, app backstory, synonym lists and invented materials or environments: full matches must cover every query word. Put duration, loop and format requirements in their separate fields. If no full match exists, inspect closest and missing_terms; simplify only optional wording, never silently drop a required trait."
        },
        "category": {
          "type": "string",
          "description": "Optional category slug: ui, retro-game, transition, impact, ambience, water, fire-electric, footsteps, door, mechanical, paper-fabric, glass, animal, crowd, cartoon, magic-scifi, horror, feedback, instrument, office, human, vehicle, household"
        },
        "limit": {
          "type": "number",
          "description": "Max results (default 10, max 50)"
        },
        "max_duration_ms": {
          "type": "number",
          "description": "Hard maximum length of the sound in milliseconds: a file may run longer with near-silence after the sound (audible_ms is the sound, duration_ms the file; checks say which was met)."
        },
        "loop": {
          "type": "boolean",
          "description": "Require (true) or exclude (false) a candidate marked with prepared loop metadata; seam evidence is returned separately."
        },
        "format": {
          "type": "string",
          "enum": [
            "wav",
            "mp3",
            "ogg"
          ],
          "description": "Delivery format (ogg = Ogg Vorbis, only sounds published before 2026-10-14 have it); loop=true defaults to WAV when omitted."
        },
        "for": {
          "type": "string",
          "description": "Optional target engine or app (e.g. 'godot', 'unity', 'roblox', 'remotion', 'web', 'minecraft', 'video') to include a starting mix level in native engine units per sound."
        }
      },
      "required": [
        "query"
      ]
    }
  },
  {
    "name": "search_music",
    "description": "Searches the SFXMint public library of free CC0 1.0 instrumental background music for games and videos by query, collection, audience, mood, BPM range, and seamless loop availability. Returns direct 48 kHz Loop WAV, Full WAV, and MP3 download URLs with BPM, musical key, duration, loop length, and loudness metadata, no attribution required. Free downloads are WAV or MP3 alike, counted by track, not format.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string",
          "description": "Optional concise English keywords for genre, mood, instrument, or scene, e.g. '8-bit boss battle', 'chill lofi lobby', 'upbeat corporate tech', 'horror drone'."
        },
        "collection": {
          "type": "string",
          "enum": [
            "8-bit-chiptune",
            "boss-battle",
            "horror-dark",
            "game-menu-lobby",
            "fantasy-rpg",
            "cozy-casual",
            "scifi-cyberpunk",
            "action-racing",
            "victory-stingers",
            "upbeat-corporate",
            "calm-ambient",
            "cinematic-tension",
            "lofi-vlog",
            "sad-emotional",
            "funny-meme",
            "phonk-trap-shorts",
            "christmas-holiday"
          ],
          "description": "Optional curated music collection slug."
        },
        "audience": {
          "type": "string",
          "enum": [
            "game",
            "video"
          ],
          "description": "Optional audience filter: game (looping gameplay/menu/boss/RPG tracks) or video (corporate/calm/cinematic/vlog/shorts tracks)."
        },
        "mood": {
          "type": "string",
          "description": "Optional mood filter such as 'upbeat', 'calm', 'dark', 'epic', 'chill', 'tense', 'cozy', 'sad'."
        },
        "bpm_min": {
          "type": "number",
          "description": "Optional minimum tempo in BPM."
        },
        "bpm_max": {
          "type": "number",
          "description": "Optional maximum tempo in BPM."
        },
        "loop_only": {
          "type": "boolean",
          "description": "When true, return only tracks with a verified seamless Loop WAV."
        },
        "limit": {
          "type": "number",
          "description": "Max results (default 10, max 50)."
        }
      }
    }
  },
  {
    "name": "batch_search_sounds",
    "description": "Searches 2–25 sound effect and background music events in one batch call (2–8 events without an API key; up to 25 with a valid API key) over the SFXMint free CC0 libraries, returning per-event matches, closest candidates, missing terms, a coverage summary, listening-page event drafts, and gap prompt drafts for custom SFX. Each event specifies a unique key, concise English query, optional kind ('sfx' or 'music'), and optional category, collection, audience, mood, duration, loop, format, and limit filters. Weighted against call limits by batch size. Free downloads are WAV or MP3 alike, counted by sound or track, not format.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "events": {
          "type": "array",
          "minItems": 2,
          "maxItems": 25,
          "description": "2–25 sound or music events to search in a single batch (2–8 without an API key; up to 25 with a valid API key).",
          "items": {
            "type": "object",
            "properties": {
              "key": {
                "type": "string",
                "description": "Unique non-empty event identifier (1–60 chars, e.g. 'jump', 'coin_pickup', 'boss_bgm')."
              },
              "query": {
                "type": "string",
                "description": "Concise English search terms for this event, e.g. 'coin pickup', 'sword slash', 'boss battle'."
              },
              "kind": {
                "type": "string",
                "enum": [
                  "sfx",
                  "music"
                ],
                "description": "Asset kind to search: 'sfx' (default) for sound effects or 'music' for free CC0 background music."
              },
              "category": {
                "type": "string",
                "description": "Optional SFX category slug (when kind is 'sfx'): ui, retro-game, transition, impact, ambience, water, fire-electric, footsteps, door, mechanical, paper-fabric, glass, animal, crowd, cartoon, magic-scifi, horror, feedback, instrument, office, human, vehicle, household"
              },
              "collection": {
                "type": "string",
                "enum": [
                  "8-bit-chiptune",
                  "boss-battle",
                  "horror-dark",
                  "game-menu-lobby",
                  "fantasy-rpg",
                  "cozy-casual",
                  "scifi-cyberpunk",
                  "action-racing",
                  "victory-stingers",
                  "upbeat-corporate",
                  "calm-ambient",
                  "cinematic-tension",
                  "lofi-vlog",
                  "sad-emotional",
                  "funny-meme",
                  "phonk-trap-shorts",
                  "christmas-holiday"
                ],
                "description": "Optional curated music collection slug (when kind is 'music')."
              },
              "audience": {
                "type": "string",
                "enum": [
                  "game",
                  "video"
                ],
                "description": "Optional music audience filter (when kind is 'music'): 'game' or 'video'."
              },
              "mood": {
                "type": "string",
                "description": "Optional music mood filter (when kind is 'music'), e.g. 'upbeat', 'calm', 'dark', 'epic', 'chill'."
              },
              "max_duration_ms": {
                "type": "number",
                "description": "Optional hard maximum sound length in milliseconds (when kind is 'sfx')."
              },
              "loop": {
                "type": "boolean",
                "description": "Optional loop filter: for 'sfx' require (true) or exclude (false) prepared loop metadata; for 'music' require a verified seamless Loop WAV when true."
              },
              "format": {
                "type": "string",
                "enum": [
                  "wav",
                  "mp3",
                  "ogg"
                ],
                "description": "Optional SFX delivery format (when kind is 'sfx')."
              },
              "limit": {
                "type": "number",
                "minimum": 1,
                "maximum": 5,
                "description": "Max candidates per event (1–5, default 3)."
              }
            },
            "required": [
              "key",
              "query"
            ]
          }
        }
      },
      "required": [
        "events"
      ]
    }
  },
  {
    "name": "get_role_sound",
    "description": "Returns a sound for a named event or interaction in an app or game — a button click, purchase success, error beep, level-up, dialogue blip, notification. The role is plain words: role ids (click, success, purchase-success, dialogue-blip, notification…) and common aliases (button click, ka-ching, jump scare, text blip…) are accepted. Returns a qualified candidate for that role when one satisfies the requested constraints, with MP3 and WAV URLs, 2-3 alternates and the family page for browsing more. Free downloads are WAV or MP3 alike, counted by sound, not format. Optional style: crisp (short, bright, dry), soft (darker, gentler), spacious (reverb, longer tail), balanced (default: most typical). Unknown roles return not_found with the full role list; GET https://sfxmint.com/api/v1/roles lists roles with aliases.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "role": {
          "type": "string",
          "description": "Role id or alias, e.g. 'click', 'button click', 'purchase-success', 'ka-ching', 'error beep', 'level-up', 'dialogue blip', 'notification'"
        },
        "style": {
          "type": "string",
          "enum": [
            "balanced",
            "crisp",
            "soft",
            "spacious"
          ],
          "description": "Optional. balanced (default) = the family's most typical take; crisp = short, bright, dry; soft = darker, gentler; spacious = reverb, longer tail"
        },
        "max_duration_ms": {
          "type": "number",
          "description": "Hard maximum length of the sound in milliseconds: a file may run longer with near-silence after the sound (audible_ms is the sound, duration_ms the file; checks say which was met)."
        },
        "loop": {
          "type": "boolean",
          "description": "Require prepared loop metadata; seam evidence is returned separately."
        },
        "format": {
          "type": "string",
          "enum": [
            "wav",
            "mp3",
            "ogg"
          ],
          "description": "Delivery format the candidate must have (ogg = Ogg Vorbis, only sounds published before 2026-10-14 have it); default MP3 and WAV URLs."
        }
      },
      "required": [
        "role"
      ]
    }
  },
  {
    "name": "get_sound",
    "description": "Returns full metadata for one sound by slug, including download URLs, per-format SHA-256 and byte counts, description and acoustics measured from the WAV (silence before the sound, where it peaks, audible length, attack, tail, brightness, levels, character labels).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "slug": {
          "type": "string",
          "description": "Sound slug, e.g. 'impact-punch-01'"
        },
        "for": {
          "type": "string",
          "description": "Optional target engine or app (e.g. 'godot', 'unity', 'roblox', 'remotion', 'web', 'minecraft', 'video') to return mix in that engine's native volume/gain units."
        }
      },
      "required": [
        "slug"
      ]
    }
  },
  {
    "name": "get_sound_set",
    "description": "Returns a coherent set of sounds for an app or game in one call — one sound per role, with format metadata, hashes and stable download URLs. Sets include UI styles, game and app scenarios (fantasy-rpg covers spells, combat, loot, quests and level-up), acoustic-drum-kit, animal-calls (15 isolated calls), and dungeon-traps (6 isolated mechanisms). With an API key the answer also has credits: new_sounds (not kept yet) and credits_left on the account.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": {
          "type": "string",
          "enum": [
            "wav",
            "mp3",
            "ogg"
          ],
          "description": "File format for selection and checks (default WAV; WAV and MP3 download free alike; OGG only among sounds published before 2026-10-14). Legacy urls remains MP3; download_urls follows this format."
        },
        "set": {
          "type": "string",
          "enum": [
            "ui-crisp",
            "ui-soft",
            "ui-spacious",
            "retro-game",
            "chat-app",
            "saas-app",
            "checkout",
            "learning",
            "puzzle-game",
            "platformer",
            "horror-game",
            "fantasy-rpg",
            "video-editing",
            "smart-device",
            "wellness",
            "ai-coding-tool",
            "acoustic-drum-kit",
            "animal-calls",
            "dungeon-traps",
            "podcast",
            "stream-alerts",
            "presentation",
            "sci-fi-game",
            "card-game",
            "tower-defense",
            "survival-crafting",
            "fps-shooter",
            "medieval-combat",
            "racing-game",
            "fighting-game",
            "roblox-game",
            "youtube-shorts",
            "stealth-game",
            "zombie-survival",
            "cozy-farming",
            "sports-game",
            "boss-fight",
            "roblox-emotes"
          ],
          "description": "Set id (default ui-crisp). Includes acoustic-drum-kit, animal-calls and dungeon-traps alongside the UI and scenario sets listed in the enum."
        }
      }
    }
  },
  {
    "name": "create_listen_page",
    "description": "Makes a listening page on SFXMint for audio chosen for several events of one app or game: candidates grouped by event, about three each, the recommended one picked first. Accepts static CC0 SFX slugs, free CC0 BGM refs (bgm:<track_id>), and with an API key the account's own delivered AI takes (order:<order_id>, expanding up to 3 done takes, or 1-based order:<order_id>:<take>). The person opens the page's link, plays each sound, picks one per event, can leave a note on each and presses Done. The page works for 24 hours; with an API key, only that key's account reads the picks back.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "title": {
          "type": "string",
          "description": "The project in a few words, shown on the page, e.g. 'Platformer: forest level'"
        },
        "events": {
          "type": "array",
          "description": "One entry per event",
          "items": {
            "type": "object",
            "properties": {
              "event": {
                "type": "string",
                "description": "The event, e.g. 'jump', 'coin pickup', 'menu click'"
              },
              "label": {
                "type": "string",
                "description": "Optional: how the page names it"
              },
              "sounds": {
                "type": "array",
                "items": {
                  "type": "string"
                },
                "description": "1–5 candidate refs: SFX slug, bgm:<track_id> (free BGM), or with an API key order:<order_id> / 1-based order:<order_id>:<take> (account-owned delivered AI take)"
              },
              "recommended": {
                "type": "string",
                "description": "Optional: your pick among sounds (the first when left out)"
              }
            },
            "required": [
              "event",
              "sounds"
            ]
          }
        }
      },
      "required": [
        "events"
      ]
    },
    "readOnly": false
  },
  {
    "name": "get_picks",
    "description": "Reads back the picks of a listening page: for each event the audio ref(s) the person chose (including selected_items for multiple kept variations), notes (plus events_with_notes summary), browser DSP tweaks (pitch_semitones, trim_start_s/trim_end_s, gain_db, optional seamless loop, and optional on-demand +3 anti-repetition variations), download URLs (plus one-shot project_zip_url bundling WAVs, variations, and sounds.json when covered), file metadata (sha256, bytes, duration_ms, license, suggested_gain_db, trimmed URLs), sounds_manifest, Done status, and what downloading each costs today.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string",
          "description": "The page's code from create_listen_page"
        }
      },
      "required": [
        "code"
      ]
    }
  },
  {
    "name": "check_connect",
    "description": "Reads a connect request from a download refused without a key (its connect_id): api_key once the user pressed Connect on the link, made on their free account and handed over once; while they have not, status pending with the link and code again. The key goes in the project's .env as SFXMINT_API_KEY and in the header Authorization: Bearer <api_key>.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "connect_id": {
          "type": "string",
          "description": "connect_id from the refused download"
        }
      },
      "required": [
        "connect_id"
      ]
    },
    "readOnly": false
  },
  {
    "name": "get_account",
    "description": "Checks whether this connection carries a valid SFXMint API key and returns remaining AI-made sounds, library download allowances, and recent listening pages or generation orders from the last 24 hours. Read-only and uncharged; without a key it returns keys_url and buy_url.",
    "inputSchema": {
      "type": "object",
      "properties": {}
    }
  },
  {
    "name": "submit_feedback",
    "readOnly": false,
    "description": "Sends user-approved product feedback, a feature request, a bug report, or a support question to the SFXMint team and returns a reference id. Works with or without an API key, subject to daily rate limits, and records the user's message with optional category, friction tags, usage frequency, error context, and reply email.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "message": {
          "type": "string",
          "description": "The user's feedback, feature request, bug details, or support question (3–1500 characters)."
        },
        "category": {
          "type": "string",
          "enum": [
            "feedback",
            "feature_request",
            "bug_report",
            "support"
          ],
          "description": "Optional type: 'feedback' (default), 'feature_request', 'bug_report', or 'support'."
        },
        "reply_email": {
          "type": "string",
          "description": "Optional email address if the user wants a direct reply (especially for support or bug reports; keyed accounts also link their account email automatically)."
        },
        "frictions": {
          "type": "array",
          "maxItems": 2,
          "items": {
            "type": "string",
            "enum": [
              "quality",
              "search",
              "pricing",
              "workflow",
              "features",
              "good"
            ]
          },
          "description": "Optional tags (up to 2) capturing what felt awkward or missing: quality, search, pricing, workflow, features, or good."
        },
        "frequency": {
          "type": "string",
          "enum": [
            "weekly",
            "monthly",
            "project",
            "one_off"
          ],
          "description": "Optional usage cadence: 'weekly', 'monthly', 'project' (every few months), or 'one_off' (just this project)."
        },
        "from": {
          "type": "string",
          "enum": [
            "user",
            "agent"
          ],
          "description": "Who authored the note: 'user' (default, user's own words) or 'agent' (technical error context approved by the user)."
        },
        "context": {
          "type": "string",
          "description": "Optional brief technical context for bug_report or support (e.g. failing action, status code, or client name, up to 400 characters)."
        }
      },
      "required": [
        "message"
      ]
    }
  }
].map(({ readOnly = true, ...tool }) => ({ ...tool, annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false } }));

export const LIBRARY_TOOL_NAMES = new Set(LIBRARY_TOOLS.map((tool) => tool.name));

// The tools https://sfxmint.com/mcp adds for an API key (generation, kits), listed in these words in place of the
// server's: the same rule, and no prices, which change with the site. Their input schemas come from the server's
// live list. Newer remote tools without an entry here are passed through as returned by the server so older CLI
// installs keep working; scripts/test-pkg-mcp.mjs still requires an entry here for every tool /mcp currently offers.
export const ACCOUNT_DESCRIPTIONS = {
  generate_sound:
    "Makes a new sound effect from a description for games, apps or videos, for the API key's account, when the library has nothing suitable: up to four AI-generated takes (2–3 variations work well for repeated actions like footsteps, hits, shots, pickups, UI clicks and motion pops) as production-ready WAV (16-bit stereo, 44.1 kHz or, with sample_rate 48000, 48 kHz; leading silence trimmed with a 2 ms fade-in and loudness leveled to about -14 LUFS / -1 dBTP by default, controllable via trim_silence and normalize, returning measured onset_ms and lufs; signed links valid 60 minutes) with SHA-256, an MP3 through the same link with ?format=mp3, and an OGG link (ogg_url). Takes are paid with the account's credits, and a take that fails is given back; without enough it answers credits_needed with buy_url, and the user decides whether to buy. Made sounds are not CC0: the user may use them in their own projects, not redistribute them as sound files. When the takes are not ready within about 25 seconds, it returns the order id with status generating.",
  generate_sound_pack:
    "Makes a coordinated batch of 2–8 custom sound effects in parallel for games, apps or videos, keyed by event name with an optional shared style_hint and 1–3 variations per event. Applies default production-ready WAV post-processing (leading silence trimmed with a 2 ms fade-in and loudness leveled to about -14 LUFS / -1 dBTP, controllable via trim_silence and normalize), returning per-key signed download links (WAV, MP3 via ?format=mp3, OGG via ogg_url), measured onset_ms and lufs, and a drop-in sounds.json manifest. Takes are paid with the account's AI-made sounds in one atomic reservation, and failed takes are refunded per event; without enough credits it returns credits_needed with buy_url. Made sounds are not CC0: usable commercially in the user's own projects, not redistributed as standalone sound files. Events still running after about 25 seconds return pending_orders with their order ids.",
  generate_voice:
    "Makes speech, narration, video voiceovers, app spoken prompts, game announcer callouts, NPC dialogue, and short vocal barks from text in 70+ languages (up to 800 characters), using a built-in voice preset (fast WAV with trimmed leading silence and -14 LUFS / -1 dBTP leveling, plus MP3 and OGG copies), reference_order_id to lock and reuse the voice from one of this account's own previous voice orders (leveled WAV output, 0 extra lock fee), or a natural-language voice_description to design a brand-new custom voice (leveled WAV with MP3 and OGG copies — design once, then reuse via reference_order_id). Supports optional emotion cues, language selection, and 1–3 variations per call. Paid with the account's AI-made sounds, with failed takes refunded; without enough credits it returns credits_needed with buy_url. Made audio is not CC0: usable commercially in the user's own projects, not redistributed as standalone files. Pending takes return an order id with status generating.",
  generate_voice_pack:
    "Makes a coordinated batch of 2–15 keyed voice lines in parallel (up to 800 characters per line) for narration, video timelines, app spoken prompts, or game character dialogue, returning per-line signed download links, a cumulative timeline in milliseconds with configurable gap_ms, and a drop-in voices.json manifest. Supports built-in presets (default narrator), reference_order_id to lock a consistent character voice across every line from one of this account's own previous voice orders (leveled WAV output, 0 extra lock fee), or custom natural-language voice_description (for multi-line custom characters, design one seed line first and reuse it via reference_order_id). Billed strictly per line (1–3 variations per line) with failed takes refunded per line; without enough credits it returns credits_needed with buy_url. Made audio is not CC0: usable commercially in the user's own projects, not redistributed as standalone files. Lines still running after about 25 seconds return pending_orders with their order ids.",
  get_generation:
    "Returns the status and kind of one of this account's sound-effect, voice, ambience or music generations by its order id, with fresh download links for its finished takes and loop_url when a loop was made.",
  search_my_sounds:
    "Searches and pages through this account's own private library of previously generated sounds, voices, ambience and music (newest first), returning matching order ids, prompts, kinds, voice_mode (for voice lock reuse), fresh 60-minute signed download links, SHA-256, and listen_ref values. Read-only and free.",
  layer_sounds:
    "Combines 2–4 WAV audio clips (public library slugs or this account's own delivered takes) into a single deterministic mix with per-layer timing offset, gain, pitch shift, and tail trim, aligning sample rates (44.1 or 48 kHz) and channels with -16 LUFS loudness normalization and -1 dBFS peak protection. Optional variations (1–4) also render a micro-perturbed pool from the mixed sound. Uses zero AI-made sounds; public library slugs follow the account's standard library download allowance and credits, while this account's own delivered takes incur no extra charge. Returns 60-minute signed WAV and MP3 links, acoustic measurements, and listening-page references.",
  derive_variations:
    "Creates 2–4 distinct, anti-repetition audio variations from a single WAV clip (a public library slug or one of this account's own delivered takes) using deterministic micro-shifts in pitch, spectral tone, attack contour, and relative gain, leveled to -16 LUFS with -1 dBFS peak protection. Designed for frequent repeated game or video actions such as footsteps, impacts, pickups, and UI clicks. Uses zero AI-made sounds; public library slugs follow the account's standard library download allowance and credits, while this account's own delivered takes incur no extra charge. Returns 60-minute signed WAV and MP3 links, acoustic measurements, engine randomizer files, and listening-page references.",
  export_video_timeline:
    "Five-bus cinema audio mixer and frame-accurate NLE timeline exporter producing DaVinci Resolve FCPXML v1.10, Adobe Premiere Pro XMEML v5, Remotion JSON with TSX snippets, a 48 kHz stereo master WAV, and optional aligned five-bus stem WAVs (bgm, ambience, movement, action, impact_ui) for clips up to 20 seconds. Accepts public library slugs, bgm:<track_id> music beds, and this account's own delivered takes (up to 16 unique sources), with mix presets (shorts_cinema, dark_fantasy, scifi_action, clean_ui, dry_raw), per-cue high-pass filtering, pitch shifting, seven-tap early-reflection room reverb with dry sub-bass, automatic impact-triggered music sidechain ducking, narration ducking windows, measured peak alignment, and -14 LUFS cinema or -16 LUFS raw leveling with -1 dBFS true-peak protection. Uses zero AI-made sounds; cloud mixing and iterative re-mixing carry zero extra mixing fee for accounts with any credit pack or subscription (up to 20 renders per hour; new unkept library assets follow standard download allowances and credits), while timeline-only export (render_stem: false) runs up to 300 seconds with zero download quota spent. Returns 60-minute signed WAV and MP3 links, placement timing metadata, and listening-page references.",
  generate_ambience:
    "Makes a continuous environmental sound bed such as rain, waves, a forest or a room tone: 5–30 second AI-generated stereo WAV takes with seamless loop output, MP3 and OGG copies, paid with the account's AI-made sounds; failed takes are refunded. Not CC0: usable in the user's own projects, commercially, not redistributed as standalone files. Pending takes return an order id with status generating.",
  generate_music:
    "Makes instrumental background music (BGM) for games, trailers and videos: 48 kHz AI-generated stereo WAV tracks. When loop is true (default), url, ?format=mp3 and ogg_url deliver the seamless repeating loop directly (with loop_url kept as an alias, original_url pointing to the full ~30-second track, and loop_cut reporting bpm, bars, start_s, seconds, lufs and seam metrics), paid with the account's AI-made sounds; failed takes are refunded. Instrumental only; intelligible vocals and lyrics are unsupported. Not CC0: usable in the user's own projects, commercially, not redistributed as standalone files. Pending takes return an order id with status generating.",
  spot_video_sfx:
    "Analyzes a gameplay or motion video clip (up to 120 seconds) to detect multi-layer sound events (ambience, movement, action, impact_ui) and matches each cue to free CC0 WAV files from the SFXMint library with trigger timestamps. Accepts an uploaded clip token (clips up to 5 MB), inline video data URL (up to 5 MB), or timestamped storyboard frames (up to 95 MB). Paid with the account's AI-made sounds; failed runs are refunded.",
  generate_video_audio:
    "Makes a frame-synced stereo WAV foley and ambience soundtrack directly from an uploaded video clip (up to 180 seconds and 95 MB), with optional stylistic guidance and speech preservation. Requires an upload token from the video upload endpoint and the account's AI-made sounds; failed runs are refunded. Not CC0: usable in the user's own projects, commercially, not redistributed as standalone files. Pending jobs return a job id with status running.",
  get_video_audio:
    "Returns the status and WAV download URL for a synchronized video soundtrack job on this account by its job id.",
  change_sound:
    "Changes one finished take of a generation this account made, as it is, from what is off in words (any language) or a named action. Returns three versions as CC0 WAV files: a light, medium and strong change, or for a loop three seams. Free: no generation is used and no plan is needed. When the words ask for a different sound rather than a change to this one, it answers no_action with a description for a new generation.",
  studio_list_link:
    "Returns one short link to SFXMint Studio for a list of sounds the library lacks (up to 30 short descriptions), with a line for the user: the page lists them ready to make one by one with a free account, each heard before a credit is spent. Nothing is made or charged here and no API key is needed.",
  start_game_kit:
    "Starts a Game kit from a description of a game or of one scene: SFXMint plans the sounds it needs, to be made as CC0 takes, in the same project the user sees on the website. Planning and listing are free; each sound made uses one generation from a plan on the account, and without one nothing is made. Returns kit_id and kit_url; planning takes about 15 seconds.",
  add_kit_sounds:
    "Adds a list of sounds to a kit — an app's or a game's events, with names and optional moments and lengths — or a ready set's events with its library sounds already in use. Names, keys, order and lengths stay as given; SFXMint writes how each sounds. Without kit_id it starts a new kit for the list. Free: no generation is used.",
  fill_kit_from_library:
    "Fills a kit's sounds from the free CC0 library: each sound without a take is searched by its name and length, and a full match becomes its take in use, free. Returns what matched, the nearest library sounds for the others, and the sounds left to make.",
  find_kit_sound_candidates:
    "Returns up to five free library sounds for one kit sound, found by its name or by other words, each with its length, character and a listening URL. Changes nothing in the kit.",
  use_library_sound:
    "Adds a library sound (by slug) as a take of a kit sound, free. It becomes the take in use when the sound has none; otherwise it waits beside the other takes to be compared.",
  get_game_kit:
    "Returns a Game kit's state: its scenes; its sounds with event key, when each plays, status, the takes made (short-lived file links, SHA-256, length) and the take in use; how its sounds are paid for (the account's generations of the day, or the plan it needs); and next_step. Works with the API key that started the kit.",
  list_kit_sounds:
    "Lists the sounds of a planned Game kit's scenes, free: the scenes given are kept (all by default) and the others are switched off. Listing takes about 15 seconds, after which the kit's state shows the sounds.",
  make_kit_sounds:
    "Makes sounds in a Game kit: each sound gets up to four CC0 takes and counts as one generation from the account's plan, shared with its other generations; nothing is charged. Without one it answers payment_required with buy_url, and once the day's generations are used, plans_url, the page where plans are chosen.",
  pick_kit_take:
    "Sets which of a sound's takes the kit uses; the first take is used until one is picked.",
  change_kit_take:
    "Changes a kit sound's take as it is, free, from what is off in words (any language) or a named action. Three versions come back as new takes of the sound, with file links: a light, medium and strong change, or for a steady loop three seamless loops of 12-14 s. The take in use stays as it was. No generation is used and no plan is needed. When the words ask for a different sound rather than a change to this one, it answers no_action with a description, which can be made at kit_url.",
  export_game_kit:
    "Returns what goes into the project: every included sound's event key and take in use (file link valid 60 minutes, SHA-256), the sounds not ready yet, and zip_url for one ZIP, downloaded with the same Authorization header, holding the files in the chosen format, sounds.json (event key → file) and a README.",
};
