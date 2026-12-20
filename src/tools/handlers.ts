// Handler bodies shared between the MCP tool layer (register.ts) and the
// REST layer (../web/api.ts) for the subset of tools the web dashboard
// needs -- kept in one place so the GGG-API-then-active-build fallback
// logic can't drift between the two surfaces. See CLAUDE.md's "Adding a
// new tool" section and PROTOCOL.md for the underlying data-source rules;
// this file doesn't change any of that, it only relocates the existing
// per-tool bodies out of register.ts's inline callbacks.

import fs from "node:fs";
import type { ClientLogTailer } from "../adapters/client-log.js";
import {
  fetchCharacterState,
  fetchInventorySnapshot,
  fetchPassiveTree,
  listCharacterNames,
} from "../adapters/ggg-api.js";
import {
  getActiveCharacter,
  setActiveCharacter as pinActiveCharacter,
} from "../adapters/active-character.js";
import { computeDefenses } from "../build/defenses.js";
import { computeOffenseStats } from "../build/offense.js";
import { parseItemText } from "../build/item-text.js";
import { compareItem as compareItemCore, evaluateItemAgainstGuide } from "../build/compare.js";
import { guideFromPobBuild, importGuideFromUrl } from "../build/guide-import.js";
import { resolveAccountName, resolveBuildPlannerDir, resolvePobBuildsDir, saveAccountName } from "../config.js";
import { fetchNinjaCharacters, fetchNinjaAsPobBuild, parseNinjaProfileUrl } from "../adapters/poe-ninja.js";
import {
  resolveActiveBuildRecord,
  getActiveBuildStatus as fetchActiveBuildStatus,
  pobBuildToInventorySnapshot,
  pobBuildToPassiveTree,
  pobBuildToCharacterState,
  saveActiveBuild,
  refreshActiveBuild,
  updateActiveBuildProgress,
  type UpdateActiveBuildProgressOptions,
} from "../adapters/active-build.js";
import { parsePobLevelingPlan, parsePobXml } from "../build/pob-parser.js";
import { clearTargetBuild, loadTargetBuild, saveTargetBuild } from "../adapters/target-build.js";
import {
  campaignStageForAreaLevel,
  checkResistances,
  describeCheckpoint,
  diffGear,
  diffGems,
  isSupportGem,
  nextCampaignStage,
  normalizeName,
  selectCheckpoint,
} from "../build/campaign.js";
import { resolvePobXml } from "../build/pob-decode.js";
import {
  BUILD_PLANNER_FILE_KIND,
  readBuildFileInDir,
  readPobBuildFile,
  validateBuildFileInDir,
  validatePobBuildFile,
} from "../adapters/pob.js";
import { activeAtLevel, expiredByLevel, gemIdToDisplayName, normalizeGemId, parseBuildFile, upcomingWithin } from "../build/build-file.js";
import { getLatestClipboardItem } from "../adapters/clipboard-store.js";
import { createTradeSearch, findTradeUpgrades, type FindTradeUpgradesOptions } from "../adapters/trade.js";
import {
  findNearbyPassiveUpgrades,
  loadSlugToNodeId,
  planPassiveAllocation,
  resolveNodeNames,
  searchNodesByName,
} from "../adapters/tree-data.js";
import type {
  ActiveBuildRecord,
  BuildFileGem,
  BuildFileSkill,
  LevelInterval,
  PobGem,
  GameEventType,
  InventoryItem,
  InventorySnapshot,
  PobSkillGroup,
  TargetBuildRecord,
  TradeSearchOptions,
} from "../types.js";

export function activeBuildContext(record: ActiveBuildRecord) {
  const ageMs = Math.max(0, Date.now() - Date.parse(record.refreshedAt));
  return {
    origin: record.origin,
    pinned: record.pinned,
    refreshedAt: record.refreshedAt,
    ageMs,
    identity: record.identity,
  };
}

export async function resolveCharacterName(explicit: string | undefined, log: ClientLogTailer): Promise<string> {
  if (explicit && explicit.trim()) return explicit.trim();
  const active = await getActiveCharacter(log);
  if (active.name) return active.name;

  const build = await resolveActiveBuildRecord();
  if (build?.identity.characterName) {
    return build.identity.characterName;
  }
  if (build?.build.className) {
    return build.build.className;
  }

  throw new Error(active.message ?? "No active character set. Call set_active_character or pass characterName.");
}

export async function getCurrentCharacter(log: ClientLogTailer) {
  return getActiveCharacter(log);
}

export async function setActiveCharacter(characterName: string) {
  let names: string[];
  try {
    names = await listCharacterNames();
  } catch {
    const account = resolveAccountName();
    if (account) {
      const ninjaChars = await fetchNinjaCharacters(account);
      names = ninjaChars.map((c) => c.name);
    } else {
      names = [characterName];
    }
  }
  if (!names.includes(characterName)) {
    throw new Error(`"${characterName}" is not one of this account's characters: ${names.join(", ")}`);
  }
  return pinActiveCharacter(characterName);
}

export async function getCharacterState(characterName?: string) {
  if (characterName) {
    try {
      return await fetchCharacterState(characterName);
    } catch {}
  }

  // Check active build first
  const active = await resolveActiveBuildRecord();
  if (active) {
    if (!characterName || active.identity.characterName?.toLowerCase() === characterName.toLowerCase()) {
      const state = pobBuildToCharacterState(active.build, active.identity.characterName ?? characterName);
      if (active.identity.league) state.league = active.identity.league;
      return state;
    }
  }

  // Check poe.ninja for account
  const account = resolveAccountName();
  if (account) {
    try {
      const chars = await fetchNinjaCharacters(account);
      const found = characterName
        ? chars.find((c) => c.name.toLowerCase() === characterName.toLowerCase())
        : chars.find((c) => c.isCurrent) ?? chars[0];
      if (found) {
        const build = await fetchNinjaAsPobBuild(account, found.leagueUrl, found.name);
        const state = pobBuildToCharacterState(build, found.name);
        state.league = found.league;
        return state;
      }
    } catch {}
  }

  throw new Error(
    characterName
      ? `Could not find character "${characterName}" via GGG API, active build, or poe.ninja.`
      : "No active character found. Please import a build from PoB or poe.ninja, or configure an account."
  );
}

export async function getInventory(characterName: string | undefined, log: ClientLogTailer) {
  let primaryError: unknown;
  try {
    const name = await resolveCharacterName(characterName, log);
    return await fetchInventorySnapshot(name);
  } catch (err) {
    primaryError = err;
  }
  const active = await resolveActiveBuildRecord();
  if (active) {
    if (!characterName || active.identity.characterName?.toLowerCase() === characterName.toLowerCase()) {
      return {
        ...pobBuildToInventorySnapshot(active.build, active.identity.characterName ?? undefined),
        activeBuild: activeBuildContext(active),
      };
    }
  }
  throw primaryError;
}

export async function getDefenses(characterName: string | undefined, log: ClientLogTailer) {
  let primaryError: unknown;
  try {
    const name = await resolveCharacterName(characterName, log);
    return computeDefenses(await fetchInventorySnapshot(name));
  } catch (err) {
    primaryError = err;
  }
  const active = await resolveActiveBuildRecord();
  if (active) {
    if (!characterName || active.identity.characterName?.toLowerCase() === characterName.toLowerCase()) {
      const inventory = pobBuildToInventorySnapshot(active.build, active.identity.characterName ?? undefined);
      const computed = computeDefenses(inventory);
      return {
        ...computed,
        pobComputedStats: active.build.playerStats?.slice(0, 30),
        activeBuild: activeBuildContext(active),
        note:
          "Computed from active PoB / poe.ninja build. Includes PoB's simulated stats alongside gear-only aggregations.",
      };
    }
  }
  throw primaryError;
}

export async function getOffenseStats(characterName: string | undefined, log: ClientLogTailer) {
  let primaryError: unknown;
  try {
    const name = await resolveCharacterName(characterName, log);
    return computeOffenseStats(await fetchInventorySnapshot(name));
  } catch (err) {
    primaryError = err;
  }
  const active = await resolveActiveBuildRecord();
  if (active) {
    if (!characterName || active.identity.characterName?.toLowerCase() === characterName.toLowerCase()) {
      return {
        ...computeOffenseStats(pobBuildToInventorySnapshot(active.build, active.identity.characterName ?? undefined)),
        activeBuild: activeBuildContext(active),
      };
    }
  }
  throw primaryError;
}

export async function getPassiveTree(characterName: string | undefined, log: ClientLogTailer) {
  let primaryError: unknown;
  try {
    const name = await resolveCharacterName(characterName, log);
    return await fetchPassiveTree(name);
  } catch (err) {
    primaryError = err;
  }
  const active = await resolveActiveBuildRecord();
  if (active) {
    if (!characterName || active.identity.characterName?.toLowerCase() === characterName.toLowerCase()) {
      return {
        ...(await pobBuildToPassiveTree(active.build, active.identity.characterName ?? undefined)),
        activeBuild: activeBuildContext(active),
      };
    }
  }
  throw primaryError;
}

export async function findPassiveTreeUpgradesHandler(
  characterName: string | undefined,
  log: ClientLogTailer,
  options: { maxHops?: number; limit?: number; includeMasteries?: boolean }
) {
  const tree = await getPassiveTree(characterName, log);
  const result = await findNearbyPassiveUpgrades(tree.allocatedHashes, options);
  return {
    ...result,
    characterName: tree.characterName,
    allocatedCount: tree.allocatedHashes.length,
  };
}

export async function getSkillSetupHandler(characterName: string | undefined, log: ClientLogTailer) {
  const active = await resolveActiveBuildRecord();
  if (active && (!characterName || active.identity.characterName?.toLowerCase() === characterName.toLowerCase())) {
    return {
      source: active.build.source,
      fetchedAt: active.build.importedAt,
      characterName: active.identity.characterName ?? active.build.className ?? characterName ?? "Current Character",
      skillGroups: active.build.skills,
      activeBuild: activeBuildContext(active),
      note:
        "Each group is one linked skill setup, from a PoB2/poe.ninja export: 'mainActiveSkill' is the index " +
        "(into 'gems') of the active skill gem, and every other entry in that group's 'gems' is a support gem " +
        "attached to it. Not available for GGG-API-only characters with no active build imported.",
    };
  }

  // No PoB/poe.ninja build to fall back on -- GGG's API returns skill/support
  // gems as a flat item list with no confirmed support-to-skill link data for
  // PoE2, so this can only heuristically flag likely support gems by name
  // (GGG consistently suffixes support gem names with "Support"), not group
  // them by the skill they're attached to.
  const name = await resolveCharacterName(characterName, log);
  const inventory = await fetchInventorySnapshot(name);
  return {
    source: inventory.source,
    fetchedAt: inventory.fetchedAt,
    characterName: inventory.characterName,
    gems: inventory.skills.map((item) => ({
      name: item.name,
      baseType: item.baseType,
      likelySupport: /support/i.test(item.baseType) || /support/i.test(item.name),
      properties: item.properties,
    })),
    note:
      "GGG's official API returns skill/support gems as a flat list with no verified support-to-skill link data " +
      "for PoE2 -- 'likelySupport' is a name-based heuristic, not confirmed grouping. Import a build via " +
      "import_pob_build or import_poe_ninja_character for accurate per-skill support setups.",
  };
}

export async function importPobBuildHandler(codeOrFilePath: string, isFilePath = false) {
  let raw: string;
  let sourceFile: string | null = null;
  let sourceModifiedAt: string | null = null;
  if (isFilePath) {
    const buildsDir = resolvePobBuildsDir();
    if (!buildsDir) {
      throw new Error("Set POE2_POB_BUILDS_PATH before importing a local build file.");
    }
    sourceFile = validatePobBuildFile(codeOrFilePath, buildsDir);
    sourceModifiedAt = fs.statSync(sourceFile).mtime.toISOString();
    raw = readPobBuildFile(sourceFile, buildsDir);
  } else {
    raw = codeOrFilePath;
  }
  const xml = await resolvePobXml(raw);
  const parsed = parsePobXml(xml);
  const record = saveActiveBuild(parsed, {
    origin: isFilePath ? "explicit_file" : "explicit_code",
    pinned: true,
    sourcePath: sourceFile,
    sourceModifiedAt,
    identity: {
      characterName: parsed.className ? `${parsed.className}` : null,
    },
  });
  return {
    success: true,
    record,
    summary: {
      className: parsed.className,
      ascendClassName: parsed.ascendClassName,
      level: parsed.level,
      equipmentCount: parsed.equipment.length,
      skillsCount: parsed.skills.length,
      playerStatsCount: parsed.playerStats?.length ?? 0,
    },
  };
}

export async function importPoeNinjaCharacterHandler(options: {
  profileUrl?: string;
  accountName?: string;
  characterName?: string;
  league?: string;
}) {
  let acc = options.accountName ?? resolveAccountName();
  let l = options.league;
  let char = options.characterName;
  let identityLeague: string | undefined;
  let sourceUpdatedAt: string | undefined;

  if (options.profileUrl) {
    const parsed = parseNinjaProfileUrl(options.profileUrl);
    if (!parsed) {
      throw new Error(
        "Invalid poe.ninja URL format. Expected: https://poe.ninja/poe2/profile/<account>/<league>/character/<name>"
      );
    }
    acc = parsed.account;
    l = parsed.league;
    char = parsed.character;
  }

  if (!acc) {
    throw new Error("No account name provided. Pass accountName, a full poe.ninja profileUrl, or configure an account.");
  }

  if (!char || !l) {
    const chars = await fetchNinjaCharacters(acc);
    const match = char
      ? chars.find((c) => c.name.toLowerCase() === char!.toLowerCase())
      : chars.find((c) => c.isCurrent) ?? chars[0];
    if (!match) {
      throw new Error(
        `Character "${char ?? "current"}" not found on poe.ninja for account "${acc}". Available: ${chars
          .map((c) => c.name)
          .join(", ")}`
      );
    }
    char = match.name;
    l = match.leagueUrl;
    identityLeague = match.league;
    sourceUpdatedAt = match.updated;
  } else {
    // Both were already provided -- still prefer poe.ninja's own leagueUrl
    // slug over whatever the caller passed before fetching, since a display
    // name like "Rise of the Abyssal" does not reliably normalize to the
    // real slug ("roa"). Best-effort: an unreachable poe.ninja here just
    // means the caller-provided `l` is used as-is below.
    try {
      const match = (await fetchNinjaCharacters(acc)).find(
        (candidate) => candidate.name.toLowerCase() === char!.toLowerCase()
      );
      if (match) {
        l = match.leagueUrl;
        identityLeague = match.league;
        sourceUpdatedAt = match.updated;
      }
    } catch {}
  }

  const build = await fetchNinjaAsPobBuild(acc, l, char);
  const displayLeague = identityLeague ?? l;

  const record = saveActiveBuild(build, {
    origin: "poe_ninja",
    pinned: true,
    sourceUpdatedAt,
    identity: {
      accountName: acc,
      characterName: char,
      league: displayLeague,
      leagueUrl: l,
    },
  });

  pinActiveCharacter(char);

  return {
    success: true,
    record,
    summary: {
      account: acc,
      character: char,
      league: displayLeague,
      className: build.className,
      ascendClassName: build.ascendClassName,
      level: build.level,
      equipmentCount: build.equipment.length,
      skillsCount: build.skills.length,
      playerStatsCount: build.playerStats?.length ?? 0,
    },
  };
}

export async function setAccountNameHandler(accountName: string) {
  try {
    saveAccountName(accountName);
    const chars = await fetchNinjaCharacters(accountName);
    return {
      message: `Account name saved as "${accountName}". Verified on poe.ninja: found ${chars.length} characters.`,
      characters: chars,
    };
  } catch (err) {
    // Still saved -- poe.ninja may just be unreachable, or the account's
    // character tab may be private. Report the check's failure without
    // treating the save itself as failed.
    saveAccountName(accountName);
    return {
      message: `Account name saved as "${accountName}". Note: poe.ninja check returned: ${
        err instanceof Error ? err.message : String(err)
      }. Ensure your PoE profile character tab is set to public.`,
    };
  }
}

export interface FindTradeUpgradesHandlerOptions {
  slot: FindTradeUpgradesOptions["slot"];
  priorities: FindTradeUpgradesOptions["priorities"];
  minimumGain?: number;
  maxPrice: number;
  currency: string;
  maxRequiredLevel?: number;
  league?: string;
  characterName?: string;
  resultLimit?: number;
}

export async function findTradeUpgradesHandler(options: FindTradeUpgradesHandlerOptions, log: ClientLogTailer) {
  let inventory: InventorySnapshot;
  let resolvedLeague = options.league;
  let activeBuild: ActiveBuildRecord | null = null;
  try {
    const name = await resolveCharacterName(options.characterName, log);
    inventory = await fetchInventorySnapshot(name);
    if (!resolvedLeague) resolvedLeague = (await fetchCharacterState(name)).league ?? undefined;
  } catch (primaryError) {
    if (options.characterName) throw primaryError;
    const record = await resolveActiveBuildRecord();
    if (record) {
      activeBuild = record;
      inventory = pobBuildToInventorySnapshot(record.build, record.identity.characterName ?? undefined);
      resolvedLeague ??= record.identity.league ?? undefined;
    } else {
      // When GGG OAuth tokens and active build are both unavailable, fall back to a baseline
      // empty inventory so the trade search and official link generation can still proceed!
      inventory = {
        source: "pob_import",
        fetchedAt: new Date().toISOString(),
        characterName: "Player",
        equipment: [],
        skills: [],
      };
      resolvedLeague ??= "Standard";
    }
  }
  resolvedLeague ??= "Standard";
  const result = await findTradeUpgrades({
    inventory,
    league: resolvedLeague,
    slot: options.slot,
    priorities: options.priorities,
    minimumGain: options.minimumGain,
    maxPrice: options.maxPrice,
    currency: options.currency,
    maxRequiredLevel: options.maxRequiredLevel,
    resultLimit: options.resultLimit,
  });
  return activeBuild ? { ...result, activeBuild: activeBuildContext(activeBuild) } : result;
}

export async function refreshActiveBuildHandler() {
  const record = await refreshActiveBuild();
  return {
    success: true,
    record,
    status: await fetchActiveBuildStatus(),
  };
}

export async function getActiveBuildStatus() {
  return fetchActiveBuildStatus();
}

export async function updateActiveBuildProgressHandler(options: UpdateActiveBuildProgressOptions) {
  const record = updateActiveBuildProgress(options);
  const [addedNodes, removedNodes] = await Promise.all([
    options.addPassiveNodeIds?.length ? resolveNodeNames(options.addPassiveNodeIds) : null,
    options.removePassiveNodeIds?.length ? resolveNodeNames(options.removePassiveNodeIds) : null,
  ]);
  return {
    success: true,
    record,
    status: await fetchActiveBuildStatus(),
    applied: {
      level: options.level ?? null,
      className: options.className ?? null,
      ascendClassName: options.ascendClassName ?? null,
      addedNodes: addedNodes?.resolvedNodes ?? [],
      removedNodes: removedNodes?.resolvedNodes ?? [],
    },
  };
}

export async function searchPassiveTreeNodesHandler(query: string, limit?: number) {
  return searchNodesByName(query, limit);
}

export function getLatestClipboardItemTool() {
  const latest = getLatestClipboardItem();
  if (!latest) {
    return {
      available: false,
      message:
        "No item has been copied yet via Ctrl+C. Ensure the clipboard watcher is running on your gaming PC (npm run watch-clipboard) and copy an item in Path of Exile 2 using Ctrl+C.",
    };
  }
  const diffMs = Date.now() - new Date(latest.copiedAt).getTime();
  return {
    available: true,
    copiedAt: latest.copiedAt,
    secondsAgo: Math.max(0, Math.round(diffMs / 1000)),
    itemName: latest.parsed.name,
    baseType: latest.parsed.baseType,
    rarity: latest.parsed.rarity,
    itemText: latest.text,
    parsed: latest.parsed,
  };
}

export async function compareItem(
  itemText: string | undefined,
  slot: string | undefined,
  characterName: string | undefined,
  log: ClientLogTailer
) {
  let text = itemText?.trim();
  let clipboardInfo: { copiedAt: string; secondsAgo: number } | undefined;
  if (!text || text.toLowerCase() === "latest") {
    const latest = getLatestClipboardItem();
    if (!latest) {
      throw new Error(
        "No itemText was provided, and no item has been copied with Ctrl+C yet. " +
          "Copy an item in Path of Exile 2 using Ctrl+C (with 'npm run watch-clipboard' running on your gaming PC), " +
          "or pass itemText explicitly."
      );
    }
    text = latest.text;
    const diffMs = Date.now() - new Date(latest.copiedAt).getTime();
    clipboardInfo = {
      copiedAt: latest.copiedAt,
      secondsAgo: Math.max(0, Math.round(diffMs / 1000)),
    };
  }

  let inventory: InventorySnapshot;
  let activeBuildCtx: ReturnType<typeof activeBuildContext> | undefined;
  try {
    const name = await resolveCharacterName(characterName, log);
    inventory = await fetchInventorySnapshot(name);
  } catch (primaryError) {
    const active = await resolveActiveBuildRecord();
    if (!active) {
      throw new Error(
        "No inventory available from GGG API and no active PoB/poe.ninja build found. " +
          "Import a build using import_pob_build or configure an account with set_account_name."
      );
    }
    if (characterName && active.identity.characterName && active.identity.characterName.toLowerCase() !== characterName.toLowerCase()) {
      throw primaryError;
    }
    inventory = pobBuildToInventorySnapshot(active.build, active.identity.characterName ?? undefined);
    activeBuildCtx = activeBuildContext(active);
  }
  const parsedCandidate = parseItemText(text);
  const result = compareItemCore(inventory, parsedCandidate, slot);

  let guideVerdict = undefined;
  const target = loadTargetBuild();
  if (target) {
    const guide =
      target.guide ??
      (target.build ? guideFromPobBuild(target.build, target.label, target.sourceDescription) : null);
    if (guide) {
      guideVerdict = evaluateItemAgainstGuide(result, parsedCandidate, guide, target.label);
    }
  }

  return {
    ...result,
    ...(guideVerdict ? { guideVerdict } : {}),
    ...(clipboardInfo ? { clipboard: clipboardInfo } : {}),
    ...(activeBuildCtx ? { activeBuild: activeBuildCtx } : {}),
  };
}

export function getRecentEvents(
  log: ClientLogTailer,
  opts: { sinceIso?: string; limit?: number; types?: GameEventType[] }
) {
  return {
    source: "client_log" as const,
    queriedAt: new Date().toISOString(),
    logAvailable: log.getLogPath() !== null,
    events: log.getRecentEvents(opts),
  };
}

export function getCurrentArea(log: ClientLogTailer) {
  return log.getCurrentArea();
}

export function getSessionSummary(log: ClientLogTailer) {
  return log.getSessionSummary();
}

export async function getServerStatus(log: ClientLogTailer) {
  const uptimeSeconds = Math.floor(process.uptime());

  let activeCharacterName: string | null = null;
  let activeCharacterSource = "none";
  try {
    const charState = await getActiveCharacter(log);
    activeCharacterName = charState.name;
    activeCharacterSource = charState.source;
  } catch {}

  let buildStatus = null;
  try {
    buildStatus = await fetchActiveBuildStatus();
  } catch {}

  const logPath = log.getLogPath();
  const currentArea = log.getCurrentArea();
  const sessionSummary = log.getSessionSummary();

  const latestItem = getLatestClipboardItem();
  const clipboardStatus = latestItem
    ? {
        hasItem: true,
        copiedAt: latestItem.copiedAt,
        secondsAgo: Math.max(0, Math.round((Date.now() - new Date(latestItem.copiedAt).getTime()) / 1000)),
        name: latestItem.parsed.name,
        baseType: latestItem.parsed.baseType,
        rarity: latestItem.parsed.rarity,
        itemClass: latestItem.parsed.itemClass ?? null,
      }
    : {
        hasItem: false,
        copiedAt: null,
        secondsAgo: null,
        name: null,
        baseType: null,
        rarity: null,
        itemClass: null,
      };

  const accountName = resolveAccountName();

  return {
    status: "healthy",
    timestamp: new Date().toISOString(),
    version: "0.1.0",
    uptimeSeconds,
    account: {
      accountName: accountName ?? null,
    },
    activeCharacter: {
      name: activeCharacterName,
      source: activeCharacterSource,
    },
    activeBuild: buildStatus,
    gameLog: {
      tailing: logPath !== null,
      logConfigured: logPath !== null,
      currentArea: currentArea.area,
      enteredAreaAt: currentArea.enteredAt,
      session: {
        startedAt: sessionSummary.sessionStartedAt,
        areasVisited: sessionSummary.areasVisited,
        deaths: sessionSummary.deaths,
        levelUps: sessionSummary.levelUps,
      },
    },
    clipboard: clipboardStatus,
    endpoints: {
      mcpHttp: "/mcp",
      webDashboard: "/",
      webSocket: "/ws",
      restApi: {
        status: "/api/status",
        clipboard: "/api/clipboard-item",
        compare: "/api/compare-item",
        activeBuild: "/api/active-build-status",
        events: "/api/recent-events",
        tradeSearch: "/api/trade/search",
      },
    },
  };
}

export async function createTradeSearchHandler(options: TradeSearchOptions) {
  let resolvedLeague = options.league;
  if (!resolvedLeague) {
    const active = await resolveActiveBuildRecord();
    resolvedLeague = active?.identity.league ?? "Standard";
  }
  return createTradeSearch({ ...options, league: resolvedLeague });
}

// ---------------------------------------------------------------------------
// Target build + campaign audit (set_target_build / get_target_build /
// clear_target_build / audit_campaign_progress)
// ---------------------------------------------------------------------------

async function readPobInput(input: { code?: string; filePath?: string }) {
  if (input.filePath) {
    const buildsDir = resolvePobBuildsDir();
    if (!buildsDir) throw new Error("Set POE2_POB_BUILDS_PATH before loading a local build file.");
    const sourceFile = validatePobBuildFile(input.filePath, buildsDir);
    return { xml: await resolvePobXml(readPobBuildFile(sourceFile, buildsDir)), sourceDescription: `file:${sourceFile}` };
  }
  if (input.code) {
    const trimmed = input.code.trim();
    const isLink = /^https?:\/\//i.test(trimmed);
    return {
      xml: await resolvePobXml(trimmed),
      sourceDescription: isLink ? trimmed : `share code (${trimmed.length} chars)`,
    };
  }
  return null;
}

async function readBuildFileInput(input: { buildFile?: string; buildFilePath?: string }) {
  let text: string;
  let sourceDescription: string;
  if (input.buildFilePath) {
    const dir = resolveBuildPlannerDir();
    if (!dir) throw new Error("Set POE2_BUILD_PLANNER_PATH (the game's BuildPlanner folder) before loading a .build file by path.");
    const sourceFile = validateBuildFileInDir(input.buildFilePath, dir, BUILD_PLANNER_FILE_KIND);
    text = readBuildFileInDir(sourceFile, dir, BUILD_PLANNER_FILE_KIND);
    sourceDescription = `build-file:${sourceFile}`;
  } else if (input.buildFile) {
    text = input.buildFile;
    sourceDescription = ".build file (pasted)";
  } else {
    return null;
  }
  const slugToNodeId = await loadSlugToNodeId();
  if (!slugToNodeId) {
    throw new Error(
      "Couldn't load the passive tree dataset (offline, no cache), which is needed to read a .build file's passive ids. Try again once online."
    );
  }
  return { buildFile: parseBuildFile(text, slugToNodeId), sourceDescription };
}

function skillNames(groups: PobSkillGroup[]): string[] {
  return groups
    .filter((g) => g.enabled)
    .map((g) => g.gems.find((gem) => gem.enabled && gem.nameSpec && !isSupportGem(gem))?.nameSpec ?? g.label)
    .filter((n): n is string => Boolean(n));
}

/** gemId -> in-game display name, learned from any PoB data at hand (PoB exports carry both). */
function gemNameLookup(...sources: Array<PobSkillGroup[] | null | undefined>): (gemId: string) => string {
  const names = new Map<string, string>();
  for (const groups of sources) {
    for (const gem of (groups ?? []).flatMap((g) => g.gems)) {
      if (gem.gemId && gem.nameSpec) names.set(normalizeGemId(gem.gemId).toLowerCase(), gem.nameSpec);
    }
  }
  return (gemId) => names.get(normalizeGemId(gemId).toLowerCase()) ?? gemIdToDisplayName(gemId);
}

/** gemId -> gem level from PoB data, since .build files carry no gem levels. */
function gemLevelLookup(groups: PobSkillGroup[] | null | undefined): (gemId: string) => number | null {
  const levels = new Map<string, number>();
  for (const gem of (groups ?? []).flatMap((g) => g.gems)) {
    if (gem.gemId && gem.level !== null) levels.set(normalizeGemId(gem.gemId).toLowerCase(), gem.level);
  }
  return (gemId) => levels.get(normalizeGemId(gemId).toLowerCase()) ?? null;
}

/** .build skills -> the PobSkillGroup shape diffGems compares, with display names (and PoB gem levels) filled in where known. */
function buildFileSkillsToGroups(
  skills: BuildFileSkill[],
  nameOf: (gemId: string) => string,
  levelOf: (gemId: string) => number | null = () => null
): PobSkillGroup[] {
  const toGem = (g: BuildFileGem): PobGem => ({
    nameSpec: nameOf(g.gemId),
    skillId: null,
    gemId: g.gemId,
    level: levelOf(g.gemId),
    quality: null,
    enabled: true,
  });
  return skills.map((s) => ({ label: null, slot: null, enabled: true, mainActiveSkill: 1, gems: [toGem(s), ...s.supports.map(toGem)] }));
}

function formatInterval(e: LevelInterval): string | null {
  if (e.min === null && e.max === null) return null;
  if (e.max === null) return `${e.min}+`;
  return `${e.min ?? 1}-${e.max}`;
}

export function targetBuildSummary(record: TargetBuildRecord) {
  const { plan, build, buildFile } = record;
  const nameOf = gemNameLookup(build?.skills, ...(plan?.skillCheckpoints.map((c) => c.skills) ?? []));
  return {
    label: record.label,
    savedAt: record.savedAt,
    sourceDescription: record.sourceDescription,
    className: build?.className ?? null,
    ascendClassName: build?.ascendClassName ?? null,
    pobLevel: build?.level ?? null,
    pob: plan
      ? {
          treeCheckpoints: plan.treeCheckpoints.map((c) => ({
            ...describeCheckpoint(c),
            activeInPob: c.activeInPob,
            allocatedNodeCount: c.spec.allocatedNodeIds.length,
          })),
          skillCheckpoints: plan.skillCheckpoints.map((c) => ({
            ...describeCheckpoint(c),
            activeInPob: c.activeInPob,
            skills: skillNames(c.skills),
          })),
          gearCheckpoints: plan.gearCheckpoints.map((c) => ({
            ...describeCheckpoint(c),
            activeInPob: c.activeInPob,
            slots: c.equipment.map((i) => `${i.slot}: ${i.name}${i.rarity && /unique/i.test(i.rarity) ? " (unique)" : ""}`),
          })),
        }
      : null,
    buildFile: buildFile
      ? {
          name: buildFile.name,
          author: buildFile.author,
          ascendancy: buildFile.ascendancy,
          hasLevelIntervals: buildFile.hasLevelIntervals,
          passiveCount: buildFile.passives.length,
          nonTreePassives: buildFile.nonTreePassives,
          skills: buildFile.skills.map((s) => ({
            skill: nameOf(s.gemId),
            levels: formatInterval(s),
            supports: s.supports.map((x) => nameOf(x.gemId)),
          })),
          slots: buildFile.slots.map((s) => ({
            slot: s.slot ?? s.inventoryId,
            levels: formatInterval(s),
            uniqueName: s.uniqueName,
            note: s.note,
          })),
        }
      : null,
  };
}

export interface SetTargetBuildOptions {
  code?: string;
  filePath?: string;
  buildFile?: string;
  buildFilePath?: string;
  label?: string;
  /** Keep the other half (PoB or .build) of the existing target when only one is given. */
  merge?: boolean;
}

export async function setTargetBuildHandler(options: SetTargetBuildOptions) {
  const pobInput = await readPobInput(options);
  const buildInput = await readBuildFileInput(options);
  if (!pobInput && !buildInput) {
    throw new Error(
      "Pass a PoB2 export ('code' share code / pobb.in / poe.ninja link, or 'filePath'), a .build file " +
        "('buildFile' contents or 'buildFilePath'), or both."
    );
  }
  const existing = options.merge ? loadTargetBuild() : null;
  const build = pobInput ? parsePobXml(pobInput.xml) : existing?.build ?? null;
  const plan = pobInput ? parsePobLevelingPlan(pobInput.xml) : existing?.plan ?? null;
  const buildFile = buildInput ? buildInput.buildFile : existing?.buildFile ?? null;
  const sourceDescription = [
    pobInput?.sourceDescription ?? (build && existing ? "PoB (kept from previous target)" : null),
    buildInput?.sourceDescription ?? (buildFile && existing ? ".build (kept from previous target)" : null),
  ]
    .filter(Boolean)
    .join(" + ");
  const record = saveTargetBuild(
    { build, plan, buildFile },
    { label: options.label ?? existing?.label ?? buildFile?.name ?? null, sourceDescription }
  );

  const notes: string[] = ["Saved as the target build (separate from the active build -- the character as it is now)."];
  if (plan) {
    const unknownTitles = [...plan.treeCheckpoints, ...plan.skillCheckpoints, ...plan.gearCheckpoints].filter(
      (c) => c.minLevel === null
    ).length;
    if (unknownTitles > 0 && !buildFile?.hasLevelIntervals) {
      notes.push(
        `${unknownTitles} PoB set(s) have no level hint in their title, so the audit falls back to PoB's active set ` +
          "for those lists unless a checkpoint is passed explicitly."
      );
    }
  }
  if (buildFile) {
    notes.push(
      buildFile.hasLevelIntervals
        ? "The .build file has level ranges, so the audit uses them for passive and gem timing" +
            (plan ? " and the PoB for gear comparisons." : ".")
        : "The .build file has no level ranges (a character snapshot, e.g. a poe.ninja export), so its passives and " +
            "gems are treated as the full target."
    );
    if (buildFile.nonTreePassives.length > 0) {
      notes.push(`${buildFile.nonTreePassives.length} .build passive id(s) aren't tree nodes (quest rewards etc.) and were skipped.`);
    }
  }
  notes.push("Call audit_campaign_progress to compare the current character against it.");
  return { success: true, target: targetBuildSummary(record), note: notes.join(" ") };
}

export function getTargetBuildHandler() {
  const record = loadTargetBuild();
  if (!record) {
    return {
      available: false,
      note: "No target build set. Call set_target_build with the guide's PoB2 share code/link and/or its .build file.",
    };
  }
  return { available: true, target: targetBuildSummary(record) };
}

export function clearTargetBuildHandler() {
  return { cleared: clearTargetBuild() };
}

export async function importGuideUrlHandler(url: string, label?: string) {
  const imported = await importGuideFromUrl(url);
  const record = saveTargetBuild(
    {
      build: imported.build,
      plan: imported.plan,
      buildFile: null,
      guide: imported.guide,
    },
    {
      label: label?.trim() || imported.guide.title,
      sourceDescription: imported.sourceDescription,
    }
  );
  return {
    success: true,
    guide: record.guide,
    label: record.label,
    sourceDescription: record.sourceDescription,
    savedAt: record.savedAt,
  };
}

export function getLoadedGuideHandler() {
  const record = loadTargetBuild();
  if (!record) return { available: false, guide: null };
  const guide =
    record.guide ??
    (record.build ? guideFromPobBuild(record.build, record.label, record.sourceDescription) : null);
  return {
    available: Boolean(guide),
    label: record.label,
    sourceDescription: record.sourceDescription,
    savedAt: record.savedAt,
    guide,
  };
}

export async function getOptimizedSkillsHandler(
  characterName: string | undefined,
  log: ClientLogTailer
) {
  const loaded = getLoadedGuideHandler();
  let currentSkills: Array<{ name: string; gems: string[] }> = [];
  try {
    const inv = await getInventory(characterName, log);
    currentSkills = (inv.skills ?? []).map((s: any) => ({
      name: s.name || s.activeGem || "Skill",
      gems: Array.isArray(s.gems)
        ? s.gems.map((g: any) => (typeof g === "string" ? g : g.name)).filter(Boolean)
        : [],
    }));
  } catch {
    // Character inventory may not be loaded yet; guide setups are still useful.
  }

  const ownedGems = new Set<string>();
  for (const s of currentSkills) {
    for (const g of s.gems) ownedGems.add(g.toLowerCase());
  }

  const setups = (loaded.guide?.skillSetups ?? []).map((setup) => {
    const missingSupports = setup.supportGems.filter((g) => !ownedGems.has(g.toLowerCase()));
    const hasActive = ownedGems.has(setup.activeGem.toLowerCase());
    return {
      ...setup,
      hasActive,
      missingSupports,
    };
  });

  return {
    available: Boolean(loaded.guide),
    guideTitle: loaded.guide?.title ?? loaded.label ?? null,
    provider: loaded.guide?.provider ?? null,
    setups,
    currentSkills,
  };
}

export interface AuditCampaignOptions {
  characterLevel?: number;
  areaLevel?: number;
  treeCheckpoint?: string;
  skillCheckpoint?: string;
  gearCheckpoint?: string;
  sections?: Array<"passives" | "gems" | "gear" | "resistances">;
  /** How many levels ahead to list upcoming .build passives/gems/slots (default 10). */
  lookaheadLevels?: number;
}

function latestLogNumber(log: ClientLogTailer, type: GameEventType, key: string, characterName?: string | null) {
  const events = log.getRecentEvents({ types: [type], limit: 500 });
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (characterName && typeof e.data.character === "string" && e.data.character.toLowerCase() !== characterName.toLowerCase()) {
      continue;
    }
    const value = e.data[key];
    if (typeof value === "number") return { value, at: e.timestamp };
  }
  return null;
}

function trimNode(n: { id: number; name: string | null; isNotable: boolean; isKeystone: boolean; ascendancyId: string | null }) {
  return { id: n.id, name: n.name, notable: n.isNotable || undefined, keystone: n.isKeystone || undefined };
}

/**
 * Compare the current character against the target build. A .build file's
 * level_interval ranges drive passive/gem timing when present (exact per
 * level); otherwise the PoB's per-act checkpoints do. Gear always prefers the
 * PoB (real items) and adds the .build's per-slot hints. Every section
 * degrades independently: a missing GGG API, no active build, or no
 * Client.txt only blanks the sections that need it, and `dataGaps` says which
 * and why, so the AI never presents a guess as a fact.
 */
export async function auditCampaignProgressHandler(log: ClientLogTailer, options: AuditCampaignOptions = {}) {
  const target = loadTargetBuild();
  if (!target) {
    throw new Error(
      "No target build set. Ask the player for their guide's PoB2 share code / pobb.in link and/or .build file and call set_target_build first."
    );
  }
  const sections = new Set(options.sections ?? ["passives", "gems", "gear", "resistances"]);
  const lookahead = options.lookaheadLevels ?? 10;
  const dataGaps: string[] = [];
  const active = await resolveActiveBuildRecord();
  const activeName = active?.identity.characterName ?? null;
  // PoB imports store the class name as identity.characterName (a PoB export has no character name), so only
  // trust it to filter Client.txt level-ups when it came from poe.ninja, which carries the real name.
  const realCharacterName =
    active && (active.origin === "poe_ninja" || active.origin === "auto_poe_ninja") ? activeName : null;
  const buildFile = target.buildFile ?? null;
  const timed = Boolean(buildFile?.hasLevelIntervals);

  // --- Character level: explicit > newest of (log level-up, active build) ---
  let characterLevel: number | null = options.characterLevel ?? null;
  let levelSource = "explicit";
  if (characterLevel === null) {
    const fromLog = latestLogNumber(log, "level_up", "level", realCharacterName);
    const fromBuild = active?.build.level ?? null;
    if (fromLog && (fromBuild === null || fromLog.value >= fromBuild)) {
      characterLevel = fromLog.value;
      levelSource = `client_log level_up at ${fromLog.at}`;
    } else if (fromBuild !== null) {
      characterLevel = fromBuild;
      levelSource = `active build (${active!.origin}, refreshed ${active!.refreshedAt})`;
    } else {
      levelSource = "unknown";
      dataGaps.push("Character level unknown (no active build, no level-up in Client.txt) -- pass characterLevel.");
    }
  }

  // --- Campaign stage: explicit area level > latest generated area > approximate from character level ---
  let areaLevel: number | null = options.areaLevel ?? null;
  let stageSource = "explicit areaLevel";
  if (areaLevel === null) {
    const fromLog = latestLogNumber(log, "instance_created", "areaLevel");
    if (fromLog) {
      areaLevel = fromLog.value;
      stageSource = `last generated area in Client.txt at ${fromLog.at}`;
    } else if (characterLevel !== null) {
      areaLevel = characterLevel;
      stageSource = "approximated from character level (no area info in Client.txt)";
    }
  }
  const stage = areaLevel !== null ? campaignStageForAreaLevel(areaLevel) : null;
  const upcomingStage = stage ? nextCampaignStage(stage) : null;

  // .build timing helpers: with ranges and a known level, entries in use now / coming up / finished.
  const useTiming = timed && characterLevel !== null;
  if (timed && characterLevel === null) {
    dataGaps.push("The .build file has level ranges but the character level is unknown, so its full plan is used.");
  }
  const isDue = (e: LevelInterval) => (useTiming ? activeAtLevel(e, characterLevel as number) : true);
  const isUpcoming = (e: LevelInterval) => (useTiming ? upcomingWithin(e, characterLevel as number, lookahead) : false);
  const isExpired = (e: LevelInterval) => (useTiming ? expiredByLevel(e, characterLevel as number) : false);
  const buildFileMethod = useTiming ? "build_file_level_interval" : timed ? "build_file_level_unknown" : "build_file_snapshot";

  const result: Record<string, unknown> = {
    target: {
      label: target.label,
      className: target.build?.className ?? null,
      ascendClassName: target.build?.ascendClassName ?? null,
      buildFileAscendancy: buildFile?.ascendancy ?? null,
      sources: { pob: Boolean(target.plan), buildFile: Boolean(buildFile), buildFileHasLevelRanges: timed },
    },
    character: { name: realCharacterName ?? activeName, level: characterLevel, levelSource },
    campaign: stage
      ? {
          stage: stage.label,
          areaLevel,
          source: stageSource,
          elementalResistPenalty: stage.elementalResistPenalty,
          nextStage: upcomingStage
            ? { stage: upcomingStage.label, atAreaLevel: upcomingStage.minAreaLevel, elementalResistPenalty: upcomingStage.elementalResistPenalty }
            : null,
        }
      : null,
  };

  // --- Passives ---
  if (sections.has("passives")) {
    const useBuildFile = Boolean(buildFile && buildFile.passives.length > 0);
    const sel = !useBuildFile && target.plan ? selectCheckpoint(target.plan.treeCheckpoints, characterLevel, options.treeCheckpoint) : null;
    let targetIds: number[] | null = null;
    if (useBuildFile) targetIds = buildFile!.passives.filter(isDue).map((p) => p.nodeId as number);
    else if (sel?.current) targetIds = sel.current.spec.allocatedNodeIds;
    else dataGaps.push("Target has no passive tree data.");

    let allocated: number[] | null = null;
    if (targetIds) {
      try {
        allocated = (await getPassiveTree(undefined, log)).allocatedHashes;
      } catch (err) {
        dataGaps.push(`Couldn't read current passives (${err instanceof Error ? err.message : String(err)}).`);
      }
    }
    if (targetIds && allocated) {
      const plan = await planPassiveAllocation(allocated, targetIds);
      const notes = new Map((buildFile?.passives ?? []).filter((p) => p.note).map((p) => [p.nodeId as number, p.note as string]));
      const withNote = <T extends { id: number }>(n: T) => (notes.has(n.id) ? { ...n, guideNote: notes.get(n.id) } : n);
      const section: Record<string, unknown> = {
        source: useBuildFile ? "build_file" : "pob",
        selection: useBuildFile ? buildFileMethod : sel!.method,
        checkpoint: useBuildFile ? null : describeCheckpoint(sel!.current),
        missingCount: plan.missingCount,
        nextNotables: plan.nextNotables
          .slice(0, 8)
          .map((n) => withNote({ ...trimNode(n), pointsFromCurrent: n.pointsFromCurrent, stats: n.stats })),
        allocationOrder: plan.orderedNodes.slice(0, 20).map((n) => withNote({ ...trimNode(n), pointsFromCurrent: n.pointsFromCurrent })),
        missingAscendancyNodes: plan.missingAscendancyNodes.map((n) => withNote(trimNode(n))),
        offPathNodes: plan.offPathNodes.slice(0, 20).map(trimNode),
        note: plan.note,
      };

      if (useBuildFile) {
        const allocatedSet = new Set(allocated);
        const laterIds = new Set(buildFile!.passives.filter((p) => !isDue(p) && !isExpired(p)).map((p) => p.nodeId as number));
        const refundIds = buildFile!.passives.filter((p) => isExpired(p) && allocatedSet.has(p.nodeId as number));
        // A node the guide takes later isn't a respec candidate -- it's just early.
        section.respecCandidates = plan.extraNodes.filter((n) => !laterIds.has(n.id)).slice(0, 20).map(trimNode);
        section.takenEarly = plan.extraNodes.filter((n) => laterIds.has(n.id)).map(trimNode);
        if (refundIds.length > 0) {
          const resolved = (await resolveNodeNames(refundIds.map((p) => p.nodeId as number))).resolvedNodes;
          section.refundNow = resolved.map((n, i) => ({ ...trimNode(n), guideLevels: formatInterval(refundIds[i]), guideNote: refundIds[i].note ?? undefined }));
        }
        const upcoming = buildFile!.passives
          .filter((p) => isUpcoming(p) && !allocatedSet.has(p.nodeId as number))
          .sort((a, b) => (a.min ?? 0) - (b.min ?? 0));
        if (upcoming.length > 0) {
          const resolved = (await resolveNodeNames(upcoming.map((p) => p.nodeId as number))).resolvedNodes;
          section.comingUp = resolved
            .map((n, i) => ({ ...trimNode(n), atLevel: upcoming[i].min, guideNote: upcoming[i].note ?? undefined }))
            .filter((n) => n.notable || n.keystone || n.guideNote);
        }
      } else {
        section.respecCandidates = plan.extraNodes.slice(0, 20).map(trimNode);
        if (sel!.next) {
          const currentSet = new Set(sel!.current!.spec.allocatedNodeIds);
          const added = sel!.next.spec.allocatedNodeIds.filter((id) => !currentSet.has(id));
          const resolved = (await resolveNodeNames(added)).resolvedNodes;
          section.nextCheckpointPreview = {
            checkpoint: describeCheckpoint(sel!.next),
            additionalNodes: added.length,
            newNotables: resolved.filter((n) => n.isNotable || n.isKeystone).map((n) => n.name ?? `#${n.id}`),
          };
        }
      }
      result.passives = section;
    }
  }

  // --- Gems ---
  if (sections.has("gems")) {
    const useBuildFile = Boolean(buildFile && buildFile.skills.length > 0);
    const sel = !useBuildFile && target.plan ? selectCheckpoint(target.plan.skillCheckpoints, characterLevel, options.skillCheckpoint) : null;
    const nameOf = gemNameLookup(active?.build.skills, target.build?.skills, ...(target.plan?.skillCheckpoints.map((c) => c.skills) ?? []));
    let targetGroups: PobSkillGroup[] | null = null;
    let nextGroups: PobSkillGroup[] | null = null;
    if (useBuildFile) {
      const due = buildFile!.skills
        .filter(isDue)
        .map((s) => ({ ...s, supports: s.supports.filter(isDue) }));
      // Gem levels come from the target PoB when one is saved alongside (only meaningful if it's the same guide).
      targetGroups = buildFileSkillsToGroups(due, nameOf, gemLevelLookup(target.build?.skills));
    } else if (sel?.current) {
      targetGroups = sel.current.skills;
      nextGroups = sel.next?.skills ?? null;
    } else {
      dataGaps.push("Target has no skill/gem data.");
    }

    if (targetGroups) {
      const selection = useBuildFile ? buildFileMethod : sel!.method;
      const header = { source: useBuildFile ? "build_file" : "pob", selection, checkpoint: useBuildFile ? null : describeCheckpoint(sel!.current) };
      if (!active || active.build.skills.length === 0) {
        dataGaps.push(
          "No linked gem data for the current character -- import it via import_poe_ninja_character or import_pob_build " +
            "(GGG's API has no support-link data). Target gems are still listed."
        );
        result.gems = {
          ...header,
          targetSkills: targetGroups.filter((g) => g.enabled).map((g) => g.gems.filter((gem) => gem.enabled).map((gem) => gem.nameSpec)),
        };
      } else {
        const diff = diffGems(active.build.skills, targetGroups, nextGroups);
        if (useBuildFile && diff.matchedBy === "name") {
          dataGaps.push(
            "The current character's gems have no gem ids (imported before id support), so .build gems were matched by " +
              "name, which often fails (internal vs in-game names). Re-import the character to fix this."
          );
        }
        const section: Record<string, unknown> = { ...header, ...diff };
        if (useBuildFile) {
          const upcoming: Array<{ gem: string; atLevel: number | null; supportFor?: string; guideNote?: string }> = [];
          const retire: Array<{ gem: string; untilLevel: number | null; guideNote?: string }> = [];
          for (const s of buildFile!.skills) {
            if (isUpcoming(s)) upcoming.push({ gem: nameOf(s.gemId), atLevel: s.min, guideNote: s.note ?? undefined });
            if (isExpired(s)) retire.push({ gem: nameOf(s.gemId), untilLevel: s.max, guideNote: s.note ?? undefined });
            for (const sup of s.supports) {
              if (isUpcoming(sup)) upcoming.push({ gem: nameOf(sup.gemId), atLevel: sup.min, supportFor: nameOf(s.gemId), guideNote: sup.note ?? undefined });
            }
          }
          section.upcomingGems = upcoming.sort((a, b) => (a.atLevel ?? 0) - (b.atLevel ?? 0));
          // Only flag a finished leveling skill if it's still socketed and not still wanted elsewhere in the plan.
          const currentNames = new Set(active.build.skills.flatMap((g) => g.gems.map((x) => normalizeName(x.nameSpec))));
          const stillWanted = new Set(buildFile!.skills.filter(isDue).map((s) => normalizeName(nameOf(s.gemId))));
          section.retireNow = retire.filter((r) => currentNames.has(normalizeName(r.gem)) && !stillWanted.has(normalizeName(r.gem)));
          const guideNotes = buildFile!.skills.filter((s) => isDue(s) && s.note).map((s) => ({ gem: nameOf(s.gemId), note: s.note }));
          if (guideNotes.length > 0) section.guideNotes = guideNotes;
        } else {
          section.nextCheckpoint = describeCheckpoint(sel!.next);
        }
        result.gems = section;
      }
    }
  }

  // --- Gear ---
  if (sections.has("gear")) {
    const sel = target.plan ? selectCheckpoint(target.plan.gearCheckpoints, characterLevel, options.gearCheckpoint) : null;
    const hints = (buildFile?.slots ?? []).filter((s) => isDue(s) || isUpcoming(s));
    if (!sel?.current && hints.length === 0) {
      dataGaps.push(target.plan ? "Target PoB has no item sets." : "Target .build file has no gear hints (inventory_slots).");
    } else {
      let equipment: InventoryItem[] = [];
      try {
        equipment = (await getInventory(undefined, log)).equipment;
      } catch (err) {
        dataGaps.push(`Couldn't read current gear (${err instanceof Error ? err.message : String(err)}); compared against empty slots.`);
      }
      const section: Record<string, unknown> = {};
      if (sel?.current) {
        section.checkpoint = describeCheckpoint(sel.current);
        section.selection = sel.method;
        section.slots = diffGear(equipment, sel.current.equipment);
      }
      if (hints.length > 0) {
        const bySlot = new Map(equipment.filter((i) => i.slot).map((i) => [i.slot as string, i]));
        section.guideHints = hints.map((h) => {
          const current = h.slot ? bySlot.get(h.slot) ?? null : null;
          const uniqueStatus = h.uniqueName
            ? current && normalizeName(current.name) === normalizeName(h.uniqueName)
              ? "unique_equipped"
              : "unique_missing"
            : undefined;
          return {
            slot: h.slot ?? h.inventoryId,
            levels: formatInterval(h),
            upcoming: isUpcoming(h) || undefined,
            uniqueName: h.uniqueName ?? undefined,
            uniqueStatus,
            guideNote: h.note ?? undefined,
            current: current ? { name: current.name, baseType: current.baseType, rarity: current.rarity } : null,
          };
        });
      }
      section.note =
        "'slots' compares against the PoB item set: rare items there are usually examples of what to aim for (base " +
        "type + key mods), not exact items -- judge 'different_item' by whether the current item covers the target's " +
        "key mods. 'guideHints' are the .build file's per-slot notes/uniques. Use find_trade_upgrades or " +
        "create_trade_search to shop for a slot.";
      result.gear = section;
    }
  }

  // --- Resistances under the campaign penalty ---
  if (sections.has("resistances")) {
    if (!stage) {
      dataGaps.push("Campaign stage unknown, so resistance penalty can't be applied -- pass areaLevel or characterLevel.");
    } else {
      try {
        const defenses = await getDefenses(undefined, log);
        const raw = {
          fire: defenses.resistances.fire.raw,
          cold: defenses.resistances.cold.raw,
          lightning: defenses.resistances.lightning.raw,
          chaos: defenses.resistances.chaos.raw,
        };
        result.resistances = {
          stage: stage.label,
          now: checkResistances(raw, stage),
          atNextStage: upcomingStage ? { stage: upcomingStage.label, checks: checkResistances(raw, upcomingStage) } : null,
          note:
            "beforePenalty is the gear-only sum (get_defenses) -- passive-tree resistances and the permanent " +
            "+resistance rewards from campaign bosses are NOT included, so real numbers are likely somewhat " +
            "higher. Ask the player to confirm from their character sheet before calling a gap critical. Chaos " +
            "resistance has no campaign penalty.",
        };
      } catch (err) {
        dataGaps.push(`Couldn't read current resistances (${err instanceof Error ? err.message : String(err)}).`);
      }
    }
  }

  result.dataGaps = dataGaps;
  result.note =
    "With a .build file that has level ranges, passives and gems are exact for the character's level ('comingUp' / " +
    "'upcomingGems' look ahead, 'refundNow' / 'retireNow' are things the guide drops by now). Otherwise each PoB list " +
    "picks its own checkpoint by level; 'selection' says how ('pob_active_fallback' means the titles had no level " +
    "hints -- confirm with the player). Prioritise: resistance shortfalls before the next act, then missing " +
    "skills/supports, then the next notables, then gear. Relay any 'guideNote' text -- it's the guide author's advice.";
  return result;
}
