import type {
  GuideSkillSetup,
  GuideSlotTarget,
  GuideTargetSummary,
  PobBuildSnapshot,
  PobLevelingPlan,
} from "../types.js";
import { fetchAllowedText, resolvePobXml } from "./pob-decode.js";
import { parsePobLevelingPlan, parsePobXml } from "./pob-parser.js";
import { normalizeEquipmentSlot } from "./slots.js";

const GUIDE_ALLOWED_HOSTS = new Set([
  "mobalytics.gg",
  "www.mobalytics.gg",
  "maxroll.gg",
  "www.maxroll.gg",
  "planners.maxroll.gg",
]);

const AURA_HINTS = /\b(herald|blasphemy|clarity|vitality|precision|purity|discipline|determination|grace|anger|hatred|wrath|zealotry|malevolence|haste|aura|spirit|cast on|cast when|blink|wind dancer|ghost dance|grim feast|combat frenzy|charge profusion|archmage|scavenged plating|time of need|magma barrier|withering presence|overwhelming presence)\b/i;

function classifySkillRole(activeGem: string, supportCount: number, isMainCandidate: boolean): "dps" | "utility" | "aura" {
  if (AURA_HINTS.test(activeGem)) return "aura";
  if (isMainCandidate && supportCount >= 2) return "dps";
  if (supportCount >= 3) return "dps";
  return "utility";
}

/**
 * Converts a parsed PoB2 build snapshot into a structured GuideTargetSummary
 * so PoB/pobb.in guides work identically to Mobalytics/Maxroll guides for
 * Ctrl+C item verdicts and skill gem optimization.
 */
export function guideFromPobBuild(
  build: PobBuildSnapshot,
  title?: string | null,
  url?: string | null
): GuideTargetSummary {
  const sortedSkills = [...build.skills]
    .filter((s) => s.gems.length > 0 && s.enabled !== false)
    .sort((a, b) => b.gems.length - a.gems.length);

  const maxSupportCount = sortedSkills[0] ? Math.max(0, sortedSkills[0].gems.length - 1) : 0;

  const skillSetups: GuideSkillSetup[] = sortedSkills.map((group, idx) => {
    const active = group.gems.find((g) => !g.isSupport) ?? group.gems[0];
    const supports = group.gems.filter((g) => g !== active).map((g) => g.name);
    const isMain = idx === 0 && supports.length === maxSupportCount;
    return {
      name: group.label || active.name,
      role: classifySkillRole(active.name, supports.length, isMain),
      activeGem: active.name,
      supportGems: supports,
    };
  });

  const gearTargets: GuideSlotTarget[] = [];
  for (const item of build.items) {
    const slot = normalizeEquipmentSlot(item.slot);
    if (!slot || slot === "Flask" || slot === "Charm" || slot.endsWith("Swap")) continue;
    const rawMods = item.mods.filter((m) => m.trim().length > 0);
    gearTargets.push({
      slot,
      itemName: item.name || item.baseType,
      rarity: item.rarity,
      desiredStats: rawMods,
      rawMods,
    });
  }

  return {
    provider: "pob",
    url: url ?? null,
    title: title || `${build.ascendancy ?? build.className ?? "PoB2"} Guide`,
    className: build.className,
    ascendancy: build.ascendancy,
    skillSetups,
    gearTargets,
  };
}

function extractTitleFromHtml(html: string): string | null {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  if (og?.[1]) return og[1].replace(/\s*[-|]\s*(Mobalytics|Maxroll).*$/i, "").trim();
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return title?.[1]?.replace(/\s*[-|]\s*(Mobalytics|Maxroll).*$/i, "").trim() ?? null;
}

function extractNextDataJson(html: string): unknown | null {
  const match = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match?.[1]) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function collectEmbeddedSkillsAndGear(root: unknown): {
  skillSetups: GuideSkillSetup[];
  gearTargets: GuideSlotTarget[];
} {
  const skillSetups: GuideSkillSetup[] = [];
  const gearTargets: GuideSlotTarget[] = [];
  const seenSkills = new Set<string>();
  const seenSlots = new Set<string>();
  const visited = new Set<unknown>();

  function walk(node: unknown, depth: number): void {
    if (!node || typeof node !== "object" || depth > 14 || visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    const obj = node as Record<string, unknown>;

    // Heuristic 1: Skill group objects (active skill + support gems array)
    const activeName =
      typeof obj.activeSkill === "string"
        ? obj.activeSkill
        : typeof obj.skillName === "string"
          ? obj.skillName
          : typeof obj.mainSkill === "string"
            ? obj.mainSkill
            : null;
    const rawSupports = Array.isArray(obj.supports)
      ? obj.supports
      : Array.isArray(obj.supportGems)
        ? obj.supportGems
        : Array.isArray(obj.linkedGems)
          ? obj.linkedGems
          : null;

    if (activeName && rawSupports) {
      const supportGems = rawSupports
        .map((s) =>
          typeof s === "string"
            ? s
            : s && typeof s === "object" && typeof (s as Record<string, unknown>).name === "string"
              ? String((s as Record<string, unknown>).name)
              : null
        )
        .filter((s): s is string => Boolean(s && s.trim()));
      const key = `${activeName.toLowerCase()}:${supportGems.join(",").toLowerCase()}`;
      if (!seenSkills.has(key)) {
        seenSkills.add(key);
        skillSetups.push({
          name: activeName,
          role: classifySkillRole(activeName, supportGems.length, skillSetups.length === 0),
          activeGem: activeName,
          supportGems,
        });
      }
    }

    // Heuristic 2: Gear slot objects (slot + item/stats/mods)
    const rawSlot =
      typeof obj.slot === "string"
        ? obj.slot
        : typeof obj.slotName === "string"
          ? obj.slotName
          : typeof obj.equipmentSlot === "string"
            ? obj.equipmentSlot
            : null;
    if (rawSlot) {
      const normSlot = normalizeEquipmentSlot(rawSlot);
      if (normSlot && !seenSlots.has(normSlot)) {
        const statsArr = Array.isArray(obj.stats)
          ? obj.stats
          : Array.isArray(obj.mods)
            ? obj.mods
            : Array.isArray(obj.affixes)
              ? obj.affixes
              : Array.isArray(obj.statPriorities)
                ? obj.statPriorities
                : [];
        const desiredStats = statsArr
          .map((s) =>
            typeof s === "string"
              ? s
              : s && typeof s === "object" && typeof (s as Record<string, unknown>).name === "string"
                ? String((s as Record<string, unknown>).name)
                : s && typeof s === "object" && typeof (s as Record<string, unknown>).text === "string"
                  ? String((s as Record<string, unknown>).text)
                  : null
          )
          .filter((s): s is string => Boolean(s && s.trim()));

        const itemName =
          typeof obj.itemName === "string"
            ? obj.itemName
            : typeof obj.name === "string"
              ? obj.name
              : null;

        if (desiredStats.length > 0 || itemName) {
          seenSlots.add(normSlot);
          gearTargets.push({
            slot: normSlot,
            itemName,
            rarity: typeof obj.rarity === "string" ? obj.rarity : null,
            desiredStats,
            rawMods: desiredStats,
          });
        }
      }
    }

    for (const val of Object.values(obj)) {
      if (val && typeof val === "object") walk(val, depth + 1);
    }
  }

  walk(root, 0);
  return { skillSetups, gearTargets };
}

export interface ImportedGuideResult {
  guide: GuideTargetSummary;
  build: PobBuildSnapshot | null;
  plan: PobLevelingPlan | null;
  sourceDescription: string;
}

/**
 * Imports a Mobalytics or Maxroll PoE2 build guide URL (or falls back to
 * embedded pobb.in / Maxroll planner JSON if present).
 */
export async function importGuideFromUrl(rawUrl: string): Promise<ImportedGuideResult> {
  const trimmed = rawUrl.trim();
  const parsedUrl = new URL(trimmed);
  const host = parsedUrl.hostname.toLowerCase();

  if (host.includes("pobb.in") || host.includes("pastebin.com") || host.includes("poe.ninja")) {
    const resolved = await resolvePobXml(trimmed);
    const build = parsePobXml(resolved.xml);
    const plan = parsePobLevelingPlan(resolved.xml);
    const guide = guideFromPobBuild(build, build.ascendancy ?? build.className ?? "PoB2 Guide", trimmed);
    return { guide, build, plan, sourceDescription: resolved.sourceDescription };
  }

  const provider: "mobalytics" | "maxroll" = host.includes("mobalytics.gg") ? "mobalytics" : "maxroll";

  // Check if the user pasted a Maxroll planner URL directly: maxroll.gg/poe2/planner/<slug>#<id>
  const hashId = parsedUrl.hash.replace(/^#/, "").trim();
  if (provider === "maxroll" && parsedUrl.pathname.includes("/planner") && /^[a-zA-Z0-9_-]{4,32}$/.test(hashId)) {
    const apiUrl = `https://planners.maxroll.gg/poe2/api/builds/${hashId}`;
    const rawJson = await fetchAllowedText(apiUrl, GUIDE_ALLOWED_HOSTS, "Guide imports");
    const data = JSON.parse(rawJson) as Record<string, unknown>;
    const { skillSetups, gearTargets } = collectEmbeddedSkillsAndGear(data);
    return {
      guide: {
        provider: "maxroll",
        url: trimmed,
        title: (typeof data.name === "string" && data.name) || "Maxroll PoE2 Planner",
        className: typeof data.class === "string" ? data.class : null,
        ascendancy: typeof data.ascendancy === "string" ? data.ascendancy : null,
        skillSetups,
        gearTargets,
      },
      build: null,
      plan: null,
      sourceDescription: `Maxroll planner (${trimmed})`,
    };
  }

  let html: string;
  try {
    html = await fetchAllowedText(trimmed, GUIDE_ALLOWED_HOSTS, "Guide imports");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not fetch ${provider} guide (${msg}). If ${provider} is blocking automated requests, ` +
        `copy the guide's pobb.in link or PoB2 share code and paste that instead.`
    );
  }

  // 1. If the guide page embeds a pobb.in link, decode it directly for full PoB2 accuracy!
  const pobMatch = html.match(/https?:\/\/(?:www\.)?pobb\.in\/([A-Za-z0-9_-]{4,64})/);
  if (pobMatch?.[0]) {
    try {
      const resolved = await resolvePobXml(pobMatch[0]);
      const build = parsePobXml(resolved.xml);
      const plan = parsePobLevelingPlan(resolved.xml);
      const title = extractTitleFromHtml(html) ?? `${provider} Guide`;
      const guide = {
        ...guideFromPobBuild(build, title, trimmed),
        provider,
      };
      return {
        guide,
        build,
        plan,
        sourceDescription: `${provider} guide (${trimmed}) via embedded ${pobMatch[0]}`,
      };
    } catch {
      // Fall through to HTML/NEXT_DATA extraction if the embedded pobb.in fails.
    }
  }

  // 2. Parse __NEXT_DATA__ JSON if present
  const title = extractTitleFromHtml(html) ?? `${provider} PoE2 Guide`;
  const nextData = extractNextDataJson(html);
  if (nextData) {
    const { skillSetups, gearTargets } = collectEmbeddedSkillsAndGear(nextData);
    if (skillSetups.length > 0 || gearTargets.length > 0) {
      return {
        guide: {
          provider,
          url: trimmed,
          title,
          className: null,
          ascendancy: null,
          skillSetups,
          gearTargets,
        },
        build: null,
        plan: null,
        sourceDescription: `${provider} guide (${trimmed})`,
      };
    }
  }

  throw new Error(
    `Loaded ${provider} page "${title}", but could not find embedded skill/gear data or a pobb.in link. ` +
      `Paste the guide's pobb.in link or PoB2 share code instead.`
  );
}
