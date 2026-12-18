import { test } from "node:test";
import assert from "node:assert/strict";
import {
  campaignStageForAreaLevel,
  checkResistances,
  diffGear,
  diffGems,
  findCheckpoint,
  inferCheckpointLevel,
  nextCampaignStage,
  selectCheckpoint,
} from "./campaign.js";
import type { CheckpointMeta, InventoryItem, PobGem, PobSkillGroup } from "../types.js";

test("maps area levels to campaign acts and the cumulative resistance penalty", () => {
  assert.equal(campaignStageForAreaLevel(1).label, "Act 1");
  assert.equal(campaignStageForAreaLevel(15).elementalResistPenalty, 0);
  assert.equal(campaignStageForAreaLevel(16).act, 2);
  assert.equal(campaignStageForAreaLevel(44).act, 3);
  assert.equal(campaignStageForAreaLevel(45).elementalResistPenalty, -30);
  assert.equal(campaignStageForAreaLevel(60).act, 6);
  const maps = campaignStageForAreaLevel(79);
  assert.equal(maps.act, null);
  assert.equal(maps.elementalResistPenalty, -60);
  assert.equal(nextCampaignStage(maps), null);
  assert.equal(nextCampaignStage(campaignStageForAreaLevel(20))?.act, 3);
});

test("infers checkpoint levels from common leveling-guide titles", () => {
  const cases: Array<[string | null, number | null, string]> = [
    ["Level 24", 24, "title_level"],
    ["Lvl 1-12", 1, "title_level"],
    ["lv30 swap to crossbow", 30, "title_level"],
    ["Act 3", 33, "title_act"],
    ["A2 - Sekhemas", 16, "title_act"],
    ["Endgame", 65, "title_endgame"],
    ["Early maps", 65, "title_endgame"],
    ["Leveling (28)", 28, "title_level"],
    ["Final tree", 65, "title_endgame"],
    ["Default", null, "unknown"],
    [null, null, "unknown"],
  ];
  for (const [title, minLevel, levelSource] of cases) {
    assert.deepEqual(inferCheckpointLevel(title), { minLevel, levelSource }, String(title));
  }
});

function cp(index: number, title: string | null, minLevel: number | null, activeInPob = false): CheckpointMeta {
  return { index, title, minLevel, levelSource: minLevel === null ? "unknown" : "title_level", activeInPob };
}

test("selects the highest checkpoint at or below the character level, and the next one up", () => {
  const list = [cp(0, "Level 1", 1), cp(1, "Level 20", 20), cp(2, "Level 40", 40), cp(3, "Endgame", 65, true)];
  const sel = selectCheckpoint(list, 27);
  assert.equal(sel.method, "by_level");
  assert.equal(sel.current?.title, "Level 20");
  assert.equal(sel.next?.title, "Level 40");

  const low = selectCheckpoint([cp(0, "Level 8", 8), cp(1, "Level 20", 20)], 3);
  assert.equal(low.current?.title, "Level 8");
  assert.equal(low.next?.title, "Level 20");

  const top = selectCheckpoint(list, 90);
  assert.equal(top.current?.title, "Endgame");
  assert.equal(top.next, null);
});

test("falls back to PoB's active set when titles carry no level hints, and honours explicit picks", () => {
  const list = [cp(0, "Start", null), cp(1, "Mid", null, true), cp(2, "Late", null)];
  const sel = selectCheckpoint(list, 30);
  assert.equal(sel.method, "pob_active_fallback");
  assert.equal(sel.current?.title, "Mid");
  assert.equal(sel.next?.title, "Late");

  assert.equal(selectCheckpoint(list, 30, "late").current?.title, "Late");
  assert.equal(selectCheckpoint(list, 30, "0").current?.title, "Start");
  assert.equal(findCheckpoint(list, "ear"), null);
  assert.equal(findCheckpoint(list, "Sta")?.index, 0);
  assert.equal(selectCheckpoint([], 10).method, "none");
});

function gem(nameSpec: string, level: number | null = 1, support = false): PobGem {
  return { nameSpec, skillId: support ? `Support${nameSpec.replace(/\s/g, "")}` : nameSpec, level, quality: 0, enabled: true };
}

function group(...gems: PobGem[]): PobSkillGroup {
  return { label: null, slot: null, enabled: true, mainActiveSkill: 1, gems };
}

test("diffs skill gems: missing skills, missing/extra supports, level gaps, upcoming gems", () => {
  const current = [
    group(gem("Lightning Arrow", 5), gem("Pierce", 1, true), gem("Lightning Infusion", 1, true)),
    group(gem("Frost Bomb", 3)),
  ];
  const target = [
    group(gem("Lightning Arrow", 8), gem("Pierce", 1, true), gem("Martial Tempo", 1, true)),
    group(gem("Herald of Thunder", 4)),
  ];
  const next = [group(gem("Lightning Rod", 10)), group(gem("Lightning Arrow", 12))];

  const diff = diffGems(current, target, next);
  const la = diff.groups.find((g) => g.skill === "Lightning Arrow")!;
  assert.equal(la.status, "present");
  assert.deepEqual(la.missingSupports, ["Martial Tempo"]);
  assert.deepEqual(la.extraSupports, ["Lightning Infusion"]);
  assert.deepEqual(la.levelGaps, [{ gem: "Lightning Arrow", currentLevel: 5, targetLevel: 8 }]);

  const herald = diff.groups.find((g) => g.skill === "Herald of Thunder")!;
  assert.equal(herald.status, "missing");
  assert.deepEqual(diff.extraSkills, ["Frost Bomb"]);
  assert.deepEqual(diff.upcomingGems, ["Lightning Rod"]);
});

function item(slot: string, name: string, rarity: string, extra: Partial<InventoryItem> = {}): InventoryItem {
  return {
    slot,
    name,
    baseType: extra.baseType ?? name,
    rarity,
    itemLevel: null,
    identified: true,
    corrupted: false,
    properties: extra.properties ?? [],
    mods: extra.mods ?? [],
  } as InventoryItem;
}

test("diffs gear slot by slot, matching uniques by name", () => {
  const current = [item("Helm", "Storm Crown", "Rare"), item("Boots", "Wanderlust", "Unique")];
  const target = [
    item("Helm", "Any Helmet", "Rare", { mods: ["+50 to maximum Life"], properties: [{ name: "LevelReq", values: [["33", 0]] }] }),
    item("Boots", "Wanderlust", "Unique"),
    item("Gloves", "Facebreaker", "Unique"),
    item("Belt", "Some Belt", "Rare"),
  ];
  const slots = diffGear(current, target);
  const bySlot = Object.fromEntries(slots.map((s) => [s.slot, s]));
  assert.equal(bySlot.Helm.status, "different_item");
  assert.equal(bySlot.Helm.target.levelRequirement, 33);
  assert.equal(bySlot.Boots.status, "unique_equipped");
  assert.equal(bySlot.Gloves.status, "empty_slot");
  assert.equal(bySlot.Belt.current, null);
});

test("applies the act penalty to elemental resistances only", () => {
  const checks = checkResistances({ fire: 80, cold: 40, lightning: 75, chaos: 10 }, campaignStageForAreaLevel(35));
  const by = Object.fromEntries(checks.map((c) => [c.element, c]));
  assert.equal(by.fire.effective, 60);
  assert.equal(by.fire.shortfallToCap, 15);
  assert.equal(by.cold.effective, 20);
  assert.equal(by.lightning.shortfallToCap, 20);
  assert.equal(by.chaos.penalty, 0);
  assert.equal(by.chaos.effective, 10);
  assert.equal(checkResistances({ fire: 100, cold: 0, lightning: 0, chaos: 0 }, campaignStageForAreaLevel(1))[0].shortfallToCap, 0);
});

test("support detection uses gemId first, then 'Support' anywhere in the skillId (real PoB2 1.0 export shapes)", async () => {
  const { isSupportGem } = await import("./campaign.js");
  const base = { level: 1, quality: 0, enabled: true };
  assert.equal(isSupportGem({ ...base, nameSpec: "Prolonged Duration I", skillId: "ProlongedDurationSupportPlayer", gemId: "Metadata/Items/Gems/SupportGemPersistence" }), true);
  assert.equal(isSupportGem({ ...base, nameSpec: "Prolonged Duration I", skillId: "ProlongedDurationSupportPlayer" }), true);
  assert.equal(isSupportGem({ ...base, nameSpec: "Chaos Bolt", skillId: "WeaponGrantedChaosboltPlayer", gemId: "Metadata/Items/Gems/SkillGemChaosbolt" }), false);
  assert.equal(isSupportGem({ ...base, nameSpec: "Raise Zombie", skillId: "RaiseZombiePlayer" }), false);
});

test("gear diff marks identical items as same_item and skips flasks/charms", () => {
  const current = [item("Helm", "Morbid Visage", "Rare", { baseType: "Iron Crown" }), item("Flask1", "Life Flask", "Magic")];
  const target = [item("Helm", "Morbid Visage", "Rare", { baseType: "Iron Crown" }), item("Flask1", "Mana Flask", "Magic"), item("Charm1", "Topaz Charm", "Magic")];
  const slots = diffGear(current, target);
  assert.deepEqual(slots.map((s) => [s.slot, s.status]), [["Helm", "same_item"]]);
});
