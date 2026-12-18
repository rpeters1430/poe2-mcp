import type {
  CheckpointLevelSource,
  CheckpointMeta,
  InventoryItem,
  PobGem,
  PobSkillGroup,
} from "../types.js";

/**
 * Pure campaign-progress logic behind set_target_build / audit_campaign_progress:
 * act staging by area level, checkpoint level inference from PoB set titles,
 * checkpoint selection, and gem/gear/resistance diffs. No I/O here -- the
 * tree-graph pathing lives in adapters/tree-data.ts (it needs the cached tree
 * export) and the orchestration in tools/handlers.ts.
 */

// ---------------------------------------------------------------------------
// Act stages and the campaign elemental resistance penalty
// ---------------------------------------------------------------------------

export interface CampaignStage {
  /** 1-6 for campaign acts, null for endgame. */
  act: number | null;
  label: string;
  /** Lowest area level that counts as this stage. */
  minAreaLevel: number;
  /** Permanent elemental resistance penalty (negative percent) in effect at this stage. */
  elementalResistPenalty: number;
}

/**
 * PoE2 1.0's six-act campaign: -10% elemental resistance per act, applied by
 * area level, reaching -60% at area level 65 (Tier 1 Waystones). Chaos
 * resistance is unaffected. Source: conquestcapped.com's PoE2 1.0
 * resistances guide (updated 2026-12-13), cross-checked against the PoE2
 * wiki's "-10% per act, -60% by endgame" description. Like client-log.ts's
 * PATTERNS, this is community-sourced and patch-sensitive: if GGG moves the
 * thresholds, fix the numbers here in place.
 */
export const CAMPAIGN_STAGES: readonly CampaignStage[] = [
  { act: 1, label: "Act 1", minAreaLevel: 1, elementalResistPenalty: 0 },
  { act: 2, label: "Act 2", minAreaLevel: 16, elementalResistPenalty: -10 },
  { act: 3, label: "Act 3", minAreaLevel: 33, elementalResistPenalty: -20 },
  { act: 4, label: "Act 4", minAreaLevel: 45, elementalResistPenalty: -30 },
  { act: 5, label: "Act 5", minAreaLevel: 54, elementalResistPenalty: -40 },
  { act: 6, label: "Act 6", minAreaLevel: 60, elementalResistPenalty: -50 },
  { act: null, label: "Endgame (maps)", minAreaLevel: 65, elementalResistPenalty: -60 },
];

export function campaignStageForAreaLevel(areaLevel: number): CampaignStage {
  let stage = CAMPAIGN_STAGES[0];
  for (const candidate of CAMPAIGN_STAGES) {
    if (areaLevel >= candidate.minAreaLevel) stage = candidate;
  }
  return stage;
}

export function campaignStageForAct(act: number): CampaignStage | null {
  return CAMPAIGN_STAGES.find((s) => s.act === act) ?? null;
}

export function nextCampaignStage(stage: CampaignStage): CampaignStage | null {
  const i = CAMPAIGN_STAGES.indexOf(stage);
  return i >= 0 && i + 1 < CAMPAIGN_STAGES.length ? CAMPAIGN_STAGES[i + 1] : null;
}

// ---------------------------------------------------------------------------
// Checkpoint level inference + selection
// ---------------------------------------------------------------------------

/**
 * Guess the lowest character level a PoB set is meant for from its title.
 * Handles the common leveling-guide naming styles: "Level 24", "Lvl 1-12",
 * "lv30", "L45", "(28)", "Act 3", "A3", "Endgame"/"Maps"/"Final". Ranges use
 * their lower bound. Act titles map to that act's starting area level, which
 * tracks character level closely enough during a normal campaign run.
 */
export function inferCheckpointLevel(title: string | null): {
  minLevel: number | null;
  levelSource: CheckpointLevelSource;
} {
  if (!title) return { minLevel: null, levelSource: "unknown" };
  const t = title.toLowerCase();

  const level = t.match(/\b(?:level|lvl|lv|l)\s*\.?\s*(\d{1,3})(?:\s*[-–~to]+\s*\d{1,3})?/);
  if (level) {
    const n = Number(level[1]);
    if (n >= 1 && n <= 100) return { minLevel: n, levelSource: "title_level" };
  }

  const act = t.match(/\b(?:act|a)\s*\.?\s*([1-6])\b/);
  if (act) {
    const stage = campaignStageForAct(Number(act[1]));
    if (stage) return { minLevel: stage.minAreaLevel, levelSource: "title_act" };
  }

  if (/\b(end\s*game|maps?|mapping|waystones?|final|atlas)\b/.test(t)) {
    return { minLevel: 65, levelSource: "title_endgame" };
  }

  // A bare number or a "(28)"-style suffix, e.g. "Bow 28" / "Early (12)".
  const bare = t.match(/(?:^|[\s(])(\d{1,2})(?:[)\s]|$)/);
  if (bare) {
    const n = Number(bare[1]);
    if (n >= 1 && n <= 100) return { minLevel: n, levelSource: "title_level" };
  }

  return { minLevel: null, levelSource: "unknown" };
}

export interface CheckpointSelection<T extends CheckpointMeta> {
  current: T | null;
  next: T | null;
  /** How `current` was picked -- surfaced so the AI can tell a confident match from a fallback. */
  method: "explicit" | "by_level" | "only_one" | "pob_active_fallback" | "none";
}

/**
 * Pick the checkpoint for `characterLevel`: the one with the highest minLevel
 * that's <= the level (later index wins ties), plus the next one up. With no
 * level hints at all, falls back to PoB's own active set -- and says so via
 * `method`, so the caller can ask the player which one they're on.
 */
export function selectCheckpoint<T extends CheckpointMeta>(
  list: T[],
  characterLevel: number | null,
  explicit?: number | string
): CheckpointSelection<T> {
  if (list.length === 0) return { current: null, next: null, method: "none" };

  if (explicit !== undefined) {
    const found = findCheckpoint(list, explicit);
    if (found) {
      const i = list.indexOf(found);
      return { current: found, next: list[i + 1] ?? null, method: "explicit" };
    }
  }

  if (list.length === 1) return { current: list[0], next: null, method: "only_one" };

  const known = list.filter((c) => c.minLevel !== null);
  if (known.length > 0 && characterLevel !== null) {
    let current: T | null = null;
    let next: T | null = null;
    for (const c of known) {
      const min = c.minLevel as number;
      if (min <= characterLevel && (!current || min >= (current.minLevel as number))) current = c;
      if (min > characterLevel && (!next || min < (next.minLevel as number))) next = c;
    }
    // Below every checkpoint's minimum (e.g. level 3 vs. a first spec titled "Level 8"): use the lowest one.
    if (!current) {
      current = next;
      next = known.filter((c) => c !== current && (c.minLevel as number) > (current!.minLevel as number))
        .sort((a, b) => (a.minLevel as number) - (b.minLevel as number))[0] ?? null;
    }
    return { current, next, method: "by_level" };
  }

  const active = list.find((c) => c.activeInPob) ?? list[0];
  return { current: active, next: list[list.indexOf(active) + 1] ?? null, method: "pob_active_fallback" };
}

/** Match a checkpoint by 0-based index, or by case-insensitive title (exact first, then substring). */
export function findCheckpoint<T extends CheckpointMeta>(list: T[], selector: number | string): T | null {
  if (typeof selector === "number") return list[selector] ?? null;
  const asNumber = Number(selector);
  if (selector.trim() !== "" && Number.isInteger(asNumber)) return list[asNumber] ?? null;
  const q = selector.trim().toLowerCase();
  return (
    list.find((c) => c.title?.toLowerCase() === q) ??
    list.find((c) => c.title?.toLowerCase().includes(q)) ??
    null
  );
}

export function describeCheckpoint(c: CheckpointMeta | null) {
  if (!c) return null;
  return { index: c.index, title: c.title, minLevel: c.minLevel, levelSource: c.levelSource };
}

// ---------------------------------------------------------------------------
// Gem diff
// ---------------------------------------------------------------------------

export function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isSupportGem(gem: PobGem): boolean {
  if (gem.skillId && /^support/i.test(gem.skillId)) return true;
  return /\bsupport\b/i.test(gem.nameSpec);
}

/** A skill group's identity: its first non-support gem (PoB2 groups are "one active + its supports"). */
function groupKey(group: PobSkillGroup): string | null {
  const active = group.gems.find((g) => !isSupportGem(g) && g.enabled) ?? group.gems.find((g) => !isSupportGem(g));
  return active ? normalizeName(active.nameSpec) : null;
}

export interface GemLevelGap {
  gem: string;
  currentLevel: number | null;
  targetLevel: number | null;
}

export interface SkillGroupDiff {
  skill: string;
  status: "missing" | "present";
  /** Supports the target links to this skill that the current setup doesn't. */
  missingSupports: string[];
  /** Supports on the current setup the target doesn't use (swap candidates). */
  extraSupports: string[];
  levelGaps: GemLevelGap[];
}

export interface GemDiff {
  groups: SkillGroupDiff[];
  /** Active skills on the current character that the target checkpoint doesn't use at all. */
  extraSkills: string[];
  /** Gems first appearing in the NEXT checkpoint -- worth buying/saving uncut gems for ahead of time. */
  upcomingGems: string[];
}

function displayName(gems: PobGem[], key: string): string {
  return gems.find((g) => normalizeName(g.nameSpec) === key)?.nameSpec ?? key;
}

export function diffGems(
  current: PobSkillGroup[],
  target: PobSkillGroup[],
  nextTarget: PobSkillGroup[] | null = null
): GemDiff {
  const currentByKey = new Map<string, PobSkillGroup>();
  for (const group of current) {
    const key = groupKey(group);
    if (key && !currentByKey.has(key)) currentByKey.set(key, group);
  }

  const groups: SkillGroupDiff[] = [];
  const targetKeys = new Set<string>();
  for (const tGroup of target) {
    if (!tGroup.enabled) continue;
    const key = groupKey(tGroup);
    if (!key || targetKeys.has(key)) continue;
    targetKeys.add(key);
    const skillName = displayName(tGroup.gems, key);
    const cGroup = currentByKey.get(key);
    const tSupports = tGroup.gems.filter((g) => isSupportGem(g) && g.enabled);

    if (!cGroup) {
      groups.push({
        skill: skillName,
        status: "missing",
        missingSupports: tSupports.map((g) => g.nameSpec),
        extraSupports: [],
        levelGaps: [],
      });
      continue;
    }

    const cSupportKeys = new Set(cGroup.gems.filter(isSupportGem).map((g) => normalizeName(g.nameSpec)));
    const tSupportKeys = new Set(tSupports.map((g) => normalizeName(g.nameSpec)));
    const levelGaps: GemLevelGap[] = [];
    for (const tGem of tGroup.gems) {
      if (!tGem.enabled || tGem.level === null) continue;
      const cGem = cGroup.gems.find((g) => normalizeName(g.nameSpec) === normalizeName(tGem.nameSpec));
      if (cGem && cGem.level !== null && cGem.level < tGem.level) {
        levelGaps.push({ gem: tGem.nameSpec, currentLevel: cGem.level, targetLevel: tGem.level });
      }
    }
    groups.push({
      skill: skillName,
      status: "present",
      missingSupports: tSupports.filter((g) => !cSupportKeys.has(normalizeName(g.nameSpec))).map((g) => g.nameSpec),
      extraSupports: cGroup.gems
        .filter((g) => isSupportGem(g) && !tSupportKeys.has(normalizeName(g.nameSpec)))
        .map((g) => g.nameSpec),
      levelGaps,
    });
  }

  const extraSkills = [...currentByKey.entries()]
    .filter(([key]) => !targetKeys.has(key))
    .map(([key, group]) => displayName(group.gems, key));

  const upcomingGems: string[] = [];
  if (nextTarget) {
    const known = new Set<string>();
    for (const g of [...current, ...target].flatMap((grp) => grp.gems)) known.add(normalizeName(g.nameSpec));
    for (const g of nextTarget.flatMap((grp) => (grp.enabled ? grp.gems : []))) {
      const key = normalizeName(g.nameSpec);
      if (g.enabled && !known.has(key)) {
        known.add(key);
        upcomingGems.push(g.nameSpec);
      }
    }
  }

  return { groups, extraSkills, upcomingGems };
}

// ---------------------------------------------------------------------------
// Gear diff
// ---------------------------------------------------------------------------

export interface GearSlotDiff {
  slot: string;
  target: {
    name: string;
    baseType: string;
    rarity: string | null;
    levelRequirement: number | null;
    mods: string[];
  };
  current: { name: string; baseType: string; rarity: string | null } | null;
  status: "empty_slot" | "unique_missing" | "unique_equipped" | "different_item";
}

function levelRequirement(item: InventoryItem): number | null {
  const prop = item.properties.find((p) => /^(LevelReq|Level Requirement|Requires Level)$/i.test(p.name));
  const raw = prop?.values?.[0]?.[0];
  const n = raw !== undefined ? Number(String(raw).replace(/[^0-9]/g, "")) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Slot-by-slot comparison against a target checkpoint's item set. Rare items
 * in a leveling PoB are usually illustrative ("a rare with life + res"), so
 * those are reported as targets to aim at rather than exact matches; uniques
 * are matched by name because the guide really means that item.
 */
export function diffGear(current: InventoryItem[], target: InventoryItem[]): GearSlotDiff[] {
  const currentBySlot = new Map<string, InventoryItem>();
  for (const item of current) if (item.slot) currentBySlot.set(item.slot, item);

  const out: GearSlotDiff[] = [];
  for (const tItem of target) {
    if (!tItem.slot) continue;
    const cItem = currentBySlot.get(tItem.slot) ?? null;
    const isUnique = /^unique$/i.test(tItem.rarity ?? "");
    let status: GearSlotDiff["status"];
    if (!cItem) status = "empty_slot";
    else if (isUnique) status = normalizeName(cItem.name) === normalizeName(tItem.name) ? "unique_equipped" : "unique_missing";
    else status = "different_item";

    out.push({
      slot: tItem.slot,
      target: {
        name: tItem.name,
        baseType: tItem.baseType,
        rarity: tItem.rarity,
        levelRequirement: levelRequirement(tItem),
        mods: tItem.mods,
      },
      current: cItem ? { name: cItem.name, baseType: cItem.baseType, rarity: cItem.rarity } : null,
      status,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Resistances under the campaign penalty
// ---------------------------------------------------------------------------

export const RESIST_CAP = 75;

export interface ResistanceCheck {
  element: "fire" | "cold" | "lightning" | "chaos";
  /** Uncapped resistance before the campaign penalty (as given by the caller). */
  beforePenalty: number;
  penalty: number;
  effective: number;
  /** How much more is needed to reach the 75% cap at this stage (0 when capped). */
  shortfallToCap: number;
}

export function checkResistances(
  resistsBeforePenalty: { fire: number; cold: number; lightning: number; chaos: number },
  stage: CampaignStage
): ResistanceCheck[] {
  return (["fire", "cold", "lightning", "chaos"] as const).map((element) => {
    const beforePenalty = resistsBeforePenalty[element];
    const penalty = element === "chaos" ? 0 : stage.elementalResistPenalty;
    const effective = beforePenalty + penalty;
    return {
      element,
      beforePenalty,
      penalty,
      effective,
      shortfallToCap: Math.max(0, RESIST_CAP - effective),
    };
  });
}
