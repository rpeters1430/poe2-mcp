import type { BuildFileGem, BuildFilePassive, BuildFilePlan, BuildFileSkill, BuildFileSlot, LevelInterval } from "../types.js";
import { normalizeEquipmentSlot } from "./slots.js";
import { MAX_POB_INPUT_BYTES } from "./pob-decode.js";

/**
 * Parser for GGG's in-game Build Planner `.build` files (JSON, format
 * version 1, documented as "Experimental" at pathofexile.com/developer/docs/game).
 * Schema, verified against a real poe.ninja export (Dec 2026):
 *   { name, author?, description?, ascendancy?,
 *     passives?: (string | { id, level_interval?, weapon_set?, additional_text? })[],
 *     skills?: (string | { id, level_interval?, additional_text?, support_skills?: (string | {...})[] })[],
 *     inventory_slots?: { inventory_id, slot_x?, slot_y?, level_interval?, unique_name?, additional_text? }[] }
 * - passive ids are the tree export's node `id` slugs ("spells18"), resolved
 *   to numeric node ids by the caller (needs the cached tree data). Quest
 *   reward flags ("QuestFlagRewardPassive...") also appear and aren't nodes.
 * - gem ids are BaseItemTypes paths; both GGG's own example and poe.ninja's
 *   export mix "Metadata/Items/Gems/" with "Metadata/Items/Gem/", so both are
 *   folded to "Gems/". Internal names differ from in-game names
 *   (SupportGemPersistence = "Prolonged Duration I"), so match on id, not name.
 * - level_interval is a bare number or [min, max]; a bare number is read as
 *   "from this level on". There are no item stats -- slots carry only a unique
 *   name and/or free-text hint.
 * - additional_text uses GGG markup (`<red>{text}`, `<rgb(1,2,3)>{text}`);
 *   it's stripped to plain text here.
 */

export function normalizeGemId(id: string): string {
  return id.trim().replace(/^Metadata\/Items\/Gem\//i, "Metadata/Items/Gems/");
}

/** "Metadata/Items/Gems/SupportGemArcaneTempo" -> "Arcane Tempo" (internal name; may differ from the in-game one). */
export function gemIdToDisplayName(gemId: string): string {
  const leaf = gemId.split("/").pop() ?? gemId;
  const stripped = leaf.replace(/^(SkillGem|SupportGem|Gem)/, "");
  return stripped.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").trim() || leaf;
}

export function stripBuildMarkup(text: unknown): string | null {
  if (typeof text !== "string") return null;
  let out = text;
  // Peel `<tag>{` openers (named colours, rgb(...), font tags) and their closing braces.
  for (let i = 0; i < 10 && /<[^<>]+>\{/.test(out); i++) out = out.replace(/<[^<>]+>\{/g, "");
  out = out.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
  return out.length > 0 ? out : null;
}

function parseInterval(raw: unknown): LevelInterval {
  const asLevel = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? Math.floor(v) : null);
  if (Array.isArray(raw)) {
    const min = asLevel(raw[0]);
    const max = asLevel(raw[1]);
    return { min, max: max !== null && min !== null && max < min ? min : max };
  }
  const single = asLevel(raw);
  return { min: single, max: null };
}

function hasInterval(raw: unknown): boolean {
  return raw !== undefined && raw !== null;
}

function asEntry(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") return { id: raw };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return null;
}

function parseGem(raw: unknown): BuildFileGem | null {
  const entry = asEntry(raw);
  if (!entry || typeof entry.id !== "string" || entry.id.trim() === "") return null;
  return { gemId: normalizeGemId(entry.id), ...parseInterval(entry.level_interval), note: stripBuildMarkup(entry.additional_text) };
}

export function parseBuildFile(text: string, slugToNodeId: (slug: string) => number | null): BuildFilePlan {
  if (Buffer.byteLength(text, "utf8") > MAX_POB_INPUT_BYTES) {
    throw new Error(`.build file exceeds the ${MAX_POB_INPUT_BYTES} byte safety limit.`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`Not a valid .build file (JSON parse failed: ${err instanceof Error ? err.message : String(err)}).`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("Not a valid .build file (root must be a JSON object).");
  const root = doc as Record<string, unknown>;
  if (!Array.isArray(root.passives) && !Array.isArray(root.skills) && !Array.isArray(root.inventory_slots)) {
    throw new Error("Not a valid .build file (no passives, skills, or inventory_slots).");
  }

  let hasLevelIntervals = false;
  const passives: BuildFilePassive[] = [];
  const nonTreePassives: string[] = [];
  for (const raw of Array.isArray(root.passives) ? root.passives : []) {
    const entry = asEntry(raw);
    if (!entry || typeof entry.id !== "string") continue;
    const nodeId = slugToNodeId(entry.id);
    if (nodeId === null) {
      nonTreePassives.push(entry.id);
      continue;
    }
    if (hasInterval(entry.level_interval)) hasLevelIntervals = true;
    passives.push({
      slug: entry.id,
      nodeId,
      ...parseInterval(entry.level_interval),
      weaponSet: typeof entry.weapon_set === "number" ? entry.weapon_set : null,
      note: stripBuildMarkup(entry.additional_text),
    });
  }

  const skills: BuildFileSkill[] = [];
  for (const raw of Array.isArray(root.skills) ? root.skills : []) {
    const gem = parseGem(raw);
    if (!gem) continue;
    const entry = asEntry(raw)!;
    if (hasInterval(entry.level_interval)) hasLevelIntervals = true;
    const supports: BuildFileGem[] = [];
    for (const rawSupport of Array.isArray(entry.support_skills) ? entry.support_skills : []) {
      const support = parseGem(rawSupport);
      if (!support) continue;
      if (hasInterval(asEntry(rawSupport)?.level_interval)) hasLevelIntervals = true;
      supports.push(support);
    }
    skills.push({ ...gem, supports });
  }

  const slots: BuildFileSlot[] = [];
  for (const raw of Array.isArray(root.inventory_slots) ? root.inventory_slots : []) {
    const entry = asEntry(raw);
    if (!entry || typeof entry.inventory_id !== "string") continue;
    if (hasInterval(entry.level_interval)) hasLevelIntervals = true;
    slots.push({
      inventoryId: entry.inventory_id,
      slot: normalizeEquipmentSlot(entry.inventory_id),
      ...parseInterval(entry.level_interval),
      uniqueName: typeof entry.unique_name === "string" && entry.unique_name.trim() ? entry.unique_name.trim() : null,
      note: stripBuildMarkup(entry.additional_text),
    });
  }

  return {
    name: typeof root.name === "string" && root.name.trim() ? root.name.trim() : "Unnamed build",
    author: typeof root.author === "string" ? root.author : null,
    description: stripBuildMarkup(root.description),
    ascendancy: typeof root.ascendancy === "string" && root.ascendancy.trim() ? root.ascendancy.trim() : null,
    passives,
    skills,
    slots,
    nonTreePassives,
    hasLevelIntervals,
  };
}

/** Is an entry meant to be in use at this character level? Open-ended on a missing side. */
export function activeAtLevel(entry: LevelInterval, level: number): boolean {
  return (entry.min === null || entry.min <= level) && (entry.max === null || entry.max >= level);
}

/** First used above this level but within `lookahead` levels -- the "coming up next" list. */
export function upcomingWithin(entry: LevelInterval, level: number, lookahead: number): boolean {
  return entry.min !== null && entry.min > level && entry.min <= level + lookahead;
}

/** Used earlier but its range has ended by this level -- e.g. a leveling skill or passive to swap/refund. */
export function expiredByLevel(entry: LevelInterval, level: number): boolean {
  return entry.max !== null && entry.max < level;
}
