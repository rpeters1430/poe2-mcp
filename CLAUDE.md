# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

An MCP server that exposes Path of Exile 2 character/game data to MCP-compatible
AI clients (Claude Code, Codex CLI, Antigravity) as read-only tools, plus exactly
one narrow write path (`emit_advisory`) for the AI to surface a message back to
the player. Read **PROTOCOL.md** before changing anything under `src/tools/`,
`src/advisory/`, or `src/types.ts` — it documents the "advisory-only" boundary
this project deliberately does not cross (no synthetic input, no game-process
memory access, nothing that automates gameplay or risks a ToS action). Any
change that could blur that line is a deliberate decision to flag to the user,
not something to make silently.

## Commands

```sh
npm run build               # tsc -p tsconfig.json -> dist/
npm run dev                 # tsx src/index.ts (stdio server, run from TS, no build step)
npm run auth                # tsx src/auth.ts  (one-time interactive GGG OAuth/PKCE flow)
npm start                   # node dist/index.js (run the built stdio server)
npm run serve               # tsx src/serve.ts (LAN-reachable HTTP: MCP + web dashboard + WS + REST, no build step)
npm run start:serve         # node dist/serve.js (built equivalent of `serve`)
npm run watch-clipboard     # tsx src/clipboard-watcher.ts (Windows-only Ctrl+C watcher, run natively, never in Docker)
npm run start:watch-clipboard  # node dist/clipboard-watcher.js
npm test                    # node --import tsx --test src/adapters/*.test.ts src/build/*.test.ts src/tools/*.test.ts
```

Tests are colocated as `src/**/*.test.ts` next to the module they cover (e.g.
`src/build/mod-parser.test.ts`), using node's built-in `node:test`/`node:assert`
rather than a new dependency, and are excluded from `tsc`'s `include` so they
never land in `dist/`. Coverage covers the pure functions under `src/build/`
(mod/property/item-text parsing, defenses/offense aggregation, comparison, PoB
decode/parse), filesystem-backed active-build lifecycle tests
(`active-build.test.ts`, using a temp config/builds dir), mocked-network
trade-search tests (`trade.test.ts`, stubbing `globalThis.fetch`), and the
`src/tools/handlers.ts` helpers (`handlers.test.ts`) — the client-log tailer,
`src/web/`, and the GGG API/OAuth adapters still have no tests. To run a
single test file directly: `node --import tsx --test src/build/mod-parser.test.ts`.
There is no lint config in this repo currently; CI (`.github/workflows/ci.yml`)
runs build/test/audit/pack on Node 20/22/24. There's also no `--watch` script;
use `npm run dev` (or `npm run serve`) for iteration.

`index.ts` (stdio) and `serve.ts` (HTTP) are two separate entrypoints/binaries
over the *same* tool surface — both call `registerTools` from
`src/tools/register.ts` against a per-connection `McpServer`. Don't add
tool-registration logic to one and not the other; add it to `register.ts`/
`handlers.ts` and both entrypoints pick it up.

To sanity-check the server standalone against stdio (it just waits for an MCP
client to connect and prints the resolved `Client.txt` path to stderr):

```sh
POE2_GGG_CLIENT_ID=... POE2_CONTACT_EMAIL=... npm run dev
```

Required env for anything touching the GGG API: `POE2_GGG_CLIENT_ID`,
`POE2_CONTACT_EMAIL` (GGG requires a contact string in the User-Agent). See
`.env.example` for the full list including optional overrides
(`POE2_CLIENT_LOG_PATH`, `POE2_REDIRECT_PORT`, `POE2_MCP_CONFIG_DIR`).

## Architecture

Two independent, never-merged data sources feed the read-only tools, each
tagged with its own `source` field in every response so the AI can tell
"account sheet as of N seconds ago" from "log event 2 seconds ago":

- **`src/adapters/ggg-api.ts`** — GGG's official developer API
  (`GET /character/poe2`, `GET /character/poe2/<name>`). Account-sheet data:
  level, class, XP, equipment, skill gems, passives (allocated node hashes +
  jewel data, not resolved to names). Network-dependent, rate-limited, no
  live combat stats (GGG doesn't expose HP/mana/position over this API, full
  stop — that's not a gap this project can close from this side). The
  character-detail endpoint returns everything (equipment/skills/passives) in
  one call, so `fetchCharacterState`/`fetchInventorySnapshot`/`fetchPassiveTree`
  all go through a shared `fetchRawCharacter` with a ~10s in-memory TTL cache
  rather than each hitting the API independently.
  Auth is handled by **`src/adapters/ggg-oauth.ts`**: PKCE public-client OAuth
  against GGG, tokens cached at `~/.config/poe2-mcp-server/tokens.json`
  (mode `0600`, refreshed automatically, never written into the repo).
  `npm run auth` (→ `src/auth.ts`) drives the one-time interactive consent flow.

- **`src/adapters/active-character.ts`** — resolves which character
  `get_passive_tree`/`get_defenses`/`get_offense_stats`/`compare_item` default
  to when `characterName` is omitted: an explicit `set_active_character` call
  (state file at `configDir()/active-character.json`) always wins; otherwise a
  best-effort inference pass over recent `death`/`level_up` log events, clearly
  labeled `"inferred_from_log"` rather than presented as certain. Same
  override-then-autodetect shape as `config.ts`'s log-path resolution.

- **`src/adapters/client-log.ts`** — tails the local `Client.txt` on a ~1s
  poll and regex-parses lines into typed `GameEvent`s (`area_entered`,
  `level_up`, `death`, `trade_whisper`, `instance_created`, plus
  `raw_unmatched` as a catch-all so an unrecognized line is surfaced with its
  original text rather than silently dropped). These regexes are based on
  community knowledge of the log format, not a GGG spec, and can drift between
  patches/locales — if an event isn't firing, find the real line in the user's
  `Client.txt` and adjust the pattern in `PATTERNS`. `ClientLogTailer` keeps an
  in-memory ring buffer (500 events) and is constructed once in `src/index.ts`
  and threaded into `registerTools`.

- **`src/adapters/memory-adapter.ts`** — an intentionally unimplemented stub
  (`UnimplementedMemoryAdapter`) for reading live process state (HP/ES/mana,
  position). Do not implement this without the user explicitly asking — it
  requires reverse-engineered memory offsets and is the one part of this
  project that risks an actual ToS action on the user's account. The file's
  own comments explain the tradeoffs; treat "implement the memory adapter" as
  a request to re-read and discuss those tradeoffs first, not a green light.

**`src/config.ts`** resolves the `Client.txt` path (env override first, then
platform-specific candidate paths for Steam/Standalone/Epic installs) and
holds the config dir / token store path / GGG API base URLs / User-Agent
builder. All of it is env-driven with sensible fallbacks — check here first
when adding a new env var.

**`src/tools/register.ts`** is the single place all MCP tools are registered
on the `McpServer` (via `@modelcontextprotocol/sdk`), wiring each read-only
tool to its adapter and the one write tool (`emit_advisory`) to
**`src/advisory/dispatch.ts`**. Every tool result is plain JSON text
(`jsonResult`/`errorResult` helpers) — there are no MCP resources or
subscriptions in this server, by design (see PROTOCOL.md "Interaction model"
for why: pull-only, nothing fires without the AI asking for it). Shared
resolution logic used by multiple tool handlers (active character/build
lookup, etc.) lives in **`src/tools/handlers.ts`** as plain exported
functions (`activeBuildContext`, `resolveCharacterName`, ...) so it's
unit-testable without spinning up an `McpServer` — `register.ts` imports it
as `import * as handlers from "./handlers.js"`. Put new pure resolution/
formatting logic there, not inline in a `registerTool` callback, if it's
worth a test. **`src/instructions.ts`** holds `SERVER_INSTRUCTIONS`, the
system-prompt-style text handed to connecting AI clients at MCP
initialization (which tool to call for which kind of user request, e.g.
"trade link" → `create_trade_search`, Ctrl+C workflow →
`compare_item`/`get_latest_clipboard_item`) — both `index.ts` and `serve.ts`
pass it into their `McpServer` constructor; update it when tool behavior or
the recommended calling convention changes, since it's the AI's only
built-in guidance beyond each tool's own `description`.

**`src/advisory/dispatch.ts`** fulfills `emit_advisory` actions. Every branch
is a side channel to the *player*, never the game process: append to a local
log file, write an OS desktop notification (`notify-send`/`osascript`/
`msg.exe` per platform), speak via OS TTS, or write a JSON file
(`~/.local/state/poe2-mcp-server/overlay-latest.json`) that a *separate*
overlay UI (not part of this repo) could render. If you add a new
`AdvisoryActionType`, it must fit this same constraint — no path that reaches
the game process.

**`src/types.ts`** is the canonical source of the wire schema in both
directions (server→AI state snapshots, AI→server `AdvisoryAction`). Keep it
and `PROTOCOL.md`'s schema examples in sync when changing shapes.

**`src/build/`** turns raw GGG API data into gear-derived build data —
deliberately *not* a full character sheet, since GGG's API has no base
life/mana-per-level, no passive-tree stat effects (only allocated node
hashes), and no skill/support gem data. Every computed type carries a
`"gear_only"`/`"computed"` source marker and a `note` field saying what's
missing, same transparency pattern as the two adapters above:
  - `mod-parser.ts` — regex-table affix parser (`+45 to maximum Life` →
    `{ stat: "maximum_life", value: 45 }`), same "always keep the raw text,
    unmatched isn't dropped" philosophy as `client-log.ts`. Extend `PATTERNS`
    here for a new affix, not by special-casing callers.
  - `item-properties.ts` — reads GGG's `properties`/`additionalProperties`
    item fields (base Armour/Evasion/ES/damage-range/crit/APS numbers,
    distinct from affix text).
  - `defenses.ts` / `offense.ts` — pure functions aggregating an
    `InventorySnapshot`'s equipped items into `DefenseStats`/`OffenseStats`.
    `get_offense_stats` is explicitly not a DPS number — no skill/support gem
    scaling exists yet (that's PoB2-bridge or game-data-layer territory,
    both deferred).
  - `item-text.ts` — parses the standard PoE clipboard item format (Ctrl+C
    in-game, or copied from a trade site) into the same shape as
    `InventoryItem`.
  - `compare.ts` — diffs a parsed pasted item against whatever's currently
    equipped in the matching slot (inferred from base type, or passed
    explicitly), both per-affix and via a hypothetical `computeDefenses` swap.

**`src/adapters/tree-data.ts`** resolves the raw allocated passive node hashes
`get_passive_tree` returns (from either `ggg-api.ts` or a PoB2/poe.ninja
build) to names/stats, by fetching GGG's own official PoE2 tree export
(`github.com/grindinggear/poe2-skilltree-export`'s `data.json`) and caching
it to `configDir()/tree-data-cache.json` for 24h (patch-versioned data, not
per-request). The schema was verified against a live fetch of the real
`data.json` (~5MB, 5153 nodes as of writing): `nodes` is keyed by node id as
a string, matching the same id space as GGG's `passives.hashes` and PoB2's
`<Spec nodes="...">` (no translation needed), and a node's real fields are
`name` (display name -- the inner `id` field is a machine slug, not the
display name), `isKeystone`/`isNotable`/`isMastery` (booleans, present only
on nodes of that type), `stats` (raw description lines), and `ascendancyId`
(a slug like `"Ranger3"` -- base class + ascendancy slot number, NOT the
ascendancy's flavor name like "Deadeye"; there's no slot-to-flavor-name
mapping in this dataset yet). `resolveNodeNames` still tries a couple of
alternate key spellings per field (PoE1's older `dn`/`ks`/`not`/`m`
abbreviations) in case a future patch changes the schema, never throws, and
always returns one entry per input hash (with `name: null` for anything
unresolved) so the raw id is never lost — same "best-effort, verify against
reality, fix in place" pattern as `client-log.ts`'s `PATTERNS` or `pob.ts`'s
candidate process names.

**Path of Building 2 import** (`src/adapters/pob.ts`, `src/build/pob-decode.ts`,
`src/build/pob-parser.ts`) is an alternative build-data source to the GGG API
tools above — relevant right now because GGG's OAuth application registration
is closed to new applicants, blocking every `ggg-api.ts`-backed tool for
anyone without an existing client ID. `import_pob_build` parses a build the
player exports from PoB2 (a share code: URL-safe base64 wrapping Deflate-
compressed XML, `pob-decode.ts` tries both raw and zlib-wrapped since the
source didn't confirm which) or a saved `.xml` file, into the same
`InventoryItem` shape via its own `parsePobItemText` (in `pob-parser.ts`) --
**not** `item-text.ts`'s `parseItemText`. PoB2's internal item text turned
out (verified against a real exported build) to be a different, delimiter-
free format: `Rarity:`, 1 name line (Normal/Magic) or 2 (Rare/Unique), then
loose `Key: Value` lines ending in `Implicits: N`, then bare mod lines --
initially assumed from source-reading to match the clipboard format, which
was wrong; corrected once tested against real data. `item-text.ts`'s
`parseItemText` remains correct for its own use case (compare_item's pasted
clipboard/trade-site text) -- the game's actual copy-paste format, confirmed
separately. Skills/passive-tree parsing (real attribute names: `nameSpec`/
`skillId`/`level`/`quality`/`enabled` on `<Gem>`, `classId`/`ascendClassId`
lowercase-d on `<Spec>`, root element `<PathOfBuilding2>` not
`<PathOfBuilding>`) matched what source-reading predicted and needed no
correction. Beyond equipment, a parsed build also carries skills and
passive-tree node hashes, plus — the key advantage over
`get_defenses`/`get_offense_stats` — PoB's own already-computed `PlayerStat`
values (real DPS/EHP/etc from full skill+support+tree simulation, not a
gear-only approximation). There's no
live IPC into a running PoB2 window (same reasoning as `memory-adapter.ts`
for PoE2 itself), so `is_pob_running` (process-name check) and
`list_recent_pob_builds` (most-recently-modified `.xml` in the Builds folder)
are best-effort convenience checks, not confirmed-current data — pasting a
fresh export via `import_pob_build` is the reliable path. The XML schema was
verified against PoB2's own Lua source and cross-checked against an
independent third-party parser; if `is_pob_running`/`list_recent_pob_builds`
don't find a real install, the candidate process-name list (`pob.ts`) or
builds-path list (`config.ts`'s `candidatePobBuildsPaths`) need adjusting,
same "verify against reality" pattern as everywhere else in this project.

**poe.ninja fallback** (`src/adapters/poe-ninja.ts`, `src/adapters/active-build.ts`)
is a third build-data source, alongside the GGG API and PoB2 import above,
for the common case of neither being available (no GGG OAuth client ID, no
PoB2 export handy): `set_account_name` + `import_poe_ninja_character` (or a
pasted `poe.ninja/poe2/profile/.../character/...` URL) fetch a character's
public poe.ninja profile, which — when it has a `pathOfBuildingExport` field
— gets decoded through the *same* `resolvePobXml`/`parsePobXml` pipeline as
`import_pob_build`, so a poe.ninja import produces an identical
`PobBuildSnapshot`. `active-build.ts` centralizes the "what build backs the
gear/defense tools right now" question with a three-step cascade
(`resolveActiveBuild`): an explicitly saved/imported build
(`configDir()/active-build.json`) first, then the most-recently-modified
local PoB2 `.xml`, then a poe.ninja lookup if `POE2_ACCOUNT_NAME` is set —
same override-then-autodetect shape as `active-character.ts` and
`config.ts`'s log-path resolution. `src/tools/register.ts`'s GGG-API-backed
tools (`list_characters`, `get_character_state`, `get_inventory`,
`get_passive_tree`, `get_defenses`, `get_offense_stats`, `compare_item`) each
catch a GGG API failure and fall back through poe.ninja then the active
build via `pobBuildToInventorySnapshot`/`pobBuildToPassiveTree`/
`pobBuildToCharacterState`, so all three data sources answer the same tool
surface rather than needing separate tools per source.

## Campaign leveling (target build)

A **target build** (`src/adapters/target-build.ts`, stored at
`configDir()/target-build.json`) is the guide the player is leveling toward,
deliberately separate from the active build (the character as it is now) and
never auto-selected or refreshed -- only `set_target_build`/
`clear_target_build` change it. `pob-parser.ts`'s `parsePobLevelingPlan`
reads *every* `<Spec>`/`<SkillSet>`/`<ItemSet>` (not just the active one,
which `parsePobXml` still returns unchanged) into three independent
checkpoint lists, each with a `minLevel` inferred from its `title`
attribute by `src/build/campaign.ts`'s `inferCheckpointLevel`.
`campaign.ts` also holds the pure logic `audit_campaign_progress` uses:
`CAMPAIGN_STAGES` (PoE2 1.0's six acts, -10% elemental resistance each,
-60% at area level 65 -- community-sourced, fix in place if a patch moves
it), `selectCheckpoint` (by level, with an explicit `method` field so a
fallback is never presented as a confident match), and the gem/gear/
resistance diffs. Passive ordering is `tree-data.ts`'s
`planPassiveAllocationFromNodes`: a BFS from the current allocation that
only steps into the target spec's own nodes (so it follows the guide's
path), never walks the export's skill-less root node (which links every
class start), and seeds a fresh character from the `classStartIndex` node
bordering the build. `auditCampaignProgressHandler` (handlers.ts) gets the
character level from the latest `Client.txt` level-up (name-filtered only
when the active build came from poe.ninja -- a PoB import's
`identity.characterName` is its class name) or the active build, and the
act from the latest `instance_created` area level. Every section degrades on
its own and records why in `dataGaps`.

A target can also hold a GGG **Build Planner `.build` file**
(`src/build/build-file.ts`, JSON, format v1 "Experimental", schema verified
against a real poe.ninja export): passives are the tree export's node `id`
slugs (`"spells18"`), resolved to numeric ids via `tree-data.ts`'s
`loadSlugToNodeId` (quest-reward flags like `QuestFlagRewardPassive...`
aren't nodes and land in `nonTreePassives`); gems are BaseItemTypes paths,
with GGG's own `Gem/`-vs-`Gems/` inconsistency folded by `normalizeGemId`.
Internal gem names differ from in-game ones, so `diffGems` matches by
`gemId` whenever every gem on both sides has one (`PobGem.gemId` is parsed
from PoB's `<Gem gemId>`), falling back to names and reporting `matchedBy`.
`level_interval` (bare number = "from this level on") drives the audit's
due/upcoming/expired split when present (`hasLevelIntervals`); a .build
without ranges is treated as a full snapshot. `.build` files have no item
stats, so gear diffs still come from the PoB and the .build only adds
per-slot `guideHints`. File reads go through `pob.ts`'s
`validateBuildFileInDir`/`readBuildFileInDir` (same no-escape/no-symlink
guard as PoB files) rooted at `config.ts`'s `resolveBuildPlannerDir`
(`POE2_BUILD_PLANNER_PATH`).

## Trade Search & Upgrade Tools (No GGG Client ID Required)

`src/adapters/trade.ts` interacts directly with GGG's official Path of Exile 2 trade site (`www.pathofexile.com/trade2`):
- **`create_trade_search`**: Use when the player asks for a trade link, search, or item recommendation (e.g., "give me a trade link for boots with movement speed and life", "find a crossbow under 30 chaos", "search trade for a helmet").
  - Requires **NO GGG Client ID**, **NO OAuth tokens**, and **NO active character**.
  - Maps friendly stat names (`life`, `cold_res`, `fire_res`, `lightning_res`, `chaos_res`, `movement_speed`, `attack_speed`, `cast_speed`, `armour`, `evasion`, `energy_shield`, `strength`, etc.) to official GGG pseudo filter IDs.
  - Returns both `searchUrl` (short official trade link) and `directUrl` (direct browser query link pre-loaded with filters that works even if live API is rate-limited), plus candidate listings with prices.
  - **Always output the clickable searchUrl / directUrl in your response** so the player can open it with one click.
- **`find_trade_upgrades`**: Use when upgrading a specific equipped slot (`slot: "Helm"`, `slot: "Boots"`, etc.) based on stats currently on the character.
  - Also requires no GGG developer API client ID; if character OAuth is missing, it falls back to a clean zero-baseline inventory.

## In-Game Item Evaluation (Ctrl+C Workflow)

- When playing Path of Exile 2, the player copies items in-game with **Ctrl+C**.
- The Windows clipboard watcher stores the item and broadcasts it to the server.
- Call **`compare_item`** (with NO arguments) or **`get_latest_clipboard_item`** to analyze the drop against equipped gear.
  - Dual-ring slots: automatically evaluates both Ring 1 and Ring 2, displays stat deltas, and recommends which ring to replace.
- Use **`emit_advisory`** with `type: "tts_callout"` to speak recommendations through desktop audio so the player hears advice without alt-tabbing.

## Remote/LAN mode, web dashboard, and the clipboard watcher

`src/index.ts` (stdio) is the only entrypoint described above; there is a
second one, **`src/serve.ts`**, for the "game + server on a desktop, AI CLI
on a laptop over LAN/Wi-Fi/Tailscale" setup documented in README.md. It's a
plain `node:http` server (no Express) that on the same port multiplexes:
  - `/mcp` — Streamable HTTP MCP transport (`StreamableHTTPServerTransport`
    from the SDK), one `McpServer`/transport pair per `mcp-session-id`,
    tracked in an in-memory `Map`.
  - `/` and other static paths — serves `web/public/` (the dashboard's
    static HTML/JS/CSS), via `serveStatic`, which normalizes and
    prefix-checks the resolved path against `PUBLIC_DIR` before reading —
    keep that check if you touch `serveStatic`, it's the path-traversal
    guard.
  - `/api/*` — REST endpoints, handled by **`src/web/api.ts`**
    (`handleApi`), e.g. `POST /api/clipboard-item`, `POST /api/trade/search`,
    `GET /api/status`.
  - `/ws` (via the HTTP server's `upgrade` event) — a WebSocket link handled
    by **`src/web/ws.ts`** (`handleUpgrade`/`broadcastLogEvent`), pushing
    live `ClientLogTailer` events (area changes, deaths) and `emit_advisory`
    actions (so a connected clipboard watcher can play `tts_callout`s) to
    the dashboard and any other connected client in real time.

  `/mcp` and `/api/*` are gated by **`src/web/auth.ts`**'s `checkWebToken` —
  if `POE2_WEB_TOKEN` is set, it's required (as an `X-POE2-Token` header or
  `?token=` query param); `serve.ts` logs a loud warning on startup if it's
  unset, since anything on the LAN can otherwise reach these endpoints.
  Static files and the WS upgrade are intentionally on the same origin/port
  as `/mcp`/`/api` — there's no separate frontend server.

  `docker-compose.yml` / `Dockerfile` package `serve.ts` for the "run this on
  the gaming desktop, reachable from a laptop" deployment; env vars for host
  paths (`POE2_CONFIG_DIR_HOST`, `POE2_CLIENT_LOG_DIR_HOST`,
  `POE2_POB_BUILDS_DIR_HOST`) get bind-mounted in. The clipboard watcher
  below is explicitly excluded from the container (see next paragraph).

**`src/clipboard-watcher.ts`** is a standalone script, run natively on the
Windows gaming desktop only (checks `os.platform() !== "win32"` and exits
otherwise) — **never inside Docker**, since a container can't see the host's
Windows clipboard. It spawns a persistent STA-mode PowerShell child process
that polls `[System.Windows.Forms.Clipboard]` every 200ms (chosen for near-
zero CPU/no game-frame impact) and, on a line starting `Item Class:`,
base64-encodes the item text back over the child's stdout. The parent
process POSTs that text to `${POE2_SERVE_URL}/api/clipboard-item` on the
`serve.ts` instance (so `npm run serve`/Docker must already be running) and
also opens a WebSocket to `/ws` so that a `tts_callout` advisory triggered by
the AI gets spoken locally via `System.Speech.Synthesis` — this is the "AI
talks back to you while you play" leg of the loop, separate from
`src/advisory/dispatch.ts`'s own OS-notification/TTS paths, which run
wherever the *MCP server process* lives rather than wherever the *player*
is. `POST /api/clipboard-item` lands in **`src/adapters/clipboard-store.ts`**
(`saveLatestClipboardItem`), which parses the item via `item-text.ts`'s
`parseItemText` and persists it both in-memory and to
`configDir()/latest-clipboard-item.json` — `get_latest_clipboard_item`/
`compare_item` read from there when no item is passed explicitly.

## Adding a new tool

1. Add/extend the wire type in `src/types.ts` if it returns a new shape.
2. Implement the data access in the appropriate adapter (or a new one under
   `src/adapters/`) — keep GGG-API-backed and log-backed logic separate, don't
   merge them into one call.
3. Register it in `src/tools/register.ts` with a zod `inputSchema` and a
   `readOnlyHint`/`openWorldHint` annotation reflecting reality.
4. Update the tool table in `README.md` and, if it changes the protocol
   surface, `PROTOCOL.md`.
