import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activeAtLevel,
  expiredByLevel,
  gemIdToDisplayName,
  normalizeGemId,
  parseBuildFile,
  stripBuildMarkup,
  upcomingWithin,
} from "./build-file.js";

const SLUGS: Record<string, number> = { spells18: 1018, minion_offence25: 2025, sorcerer_start2: 3002 };
const lookup = (slug: string) => SLUGS[slug] ?? null;

test("parses a poe.ninja-style snapshot (no level ranges) and skips non-tree passives", () => {
  const plan = parseBuildFile(
    JSON.stringify({
      name: "pixiesucks",
      author: "poe.ninja",
      passives: [{ id: "spells18" }, "minion_offence25", { id: "QuestFlagRewardPassiveCroneDropUsed" }],
      skills: [
        {
          id: "Metadata/Items/Gems/SkillGemChaosbolt",
          support_skills: [{ id: "Metadata/Items/Gems/SupportGemArcaneTempo" }, "Metadata/Items/Gem/SupportGemWitheringTouch"],
        },
        { id: "Metadata/Items/Gem/SkillGemBoneCage" },
      ],
    }),
    lookup
  );
  assert.equal(plan.name, "pixiesucks");
  assert.deepEqual(plan.passives.map((p) => [p.slug, p.nodeId]), [["spells18", 1018], ["minion_offence25", 2025]]);
  assert.deepEqual(plan.nonTreePassives, ["QuestFlagRewardPassiveCroneDropUsed"]);
  assert.equal(plan.hasLevelIntervals, false);
  assert.equal(plan.skills[0].supports[1].gemId, "Metadata/Items/Gems/SupportGemWitheringTouch");
  assert.equal(plan.skills[1].gemId, "Metadata/Items/Gems/SkillGemBoneCage");
  assert.deepEqual(plan.slots, []);
});

test("parses level ranges, weapon sets, gear slots and strips GGG markup", () => {
  const plan = parseBuildFile(
    JSON.stringify({
      name: "Guide",
      ascendancy: "Witch2",
      passives: [
        { id: "spells18", level_interval: [1, 30], weapon_set: 1, additional_text: "<m>{<red>{Refund} after Act 3}" },
        { id: "sorcerer_start2", level_interval: 12 },
      ],
      skills: [{ id: "Metadata/Items/Gems/SkillGemRaiseZombie", level_interval: [3, 40], support_skills: [{ id: "Metadata/Items/Gems/SupportGemPersistence", level_interval: 8 }] }],
      inventory_slots: [
        { inventory_id: "Weapon1", additional_text: "<silver>{Any Wand}" },
        { inventory_id: "Ring2", unique_name: "Cracklecreep", level_interval: [8, 50] },
      ],
    }),
    lookup
  );
  assert.equal(plan.hasLevelIntervals, true);
  assert.equal(plan.ascendancy, "Witch2");
  assert.deepEqual(plan.passives[0], { slug: "spells18", nodeId: 1018, min: 1, max: 30, weaponSet: 1, note: "Refund after Act 3" });
  assert.deepEqual([plan.passives[1].min, plan.passives[1].max], [12, null]);
  assert.deepEqual([plan.skills[0].supports[0].min, plan.skills[0].supports[0].max], [8, null]);
  assert.deepEqual(plan.slots.map((s) => [s.slot, s.uniqueName, s.note]), [["Weapon", null, "Any Wand"], ["Ring2", "Cracklecreep", null]]);
});

test("rejects things that aren't .build files", () => {
  assert.throws(() => parseBuildFile("<PathOfBuilding2/>", lookup), /JSON parse failed/);
  assert.throws(() => parseBuildFile("[]", lookup), /root must be a JSON object/);
  assert.throws(() => parseBuildFile('{"name":"x"}', lookup), /no passives, skills, or inventory_slots/);
});

test("level-range helpers, gem id normalization and display names", () => {
  assert.equal(activeAtLevel({ min: 5, max: 20 }, 20), true);
  assert.equal(activeAtLevel({ min: 5, max: 20 }, 21), false);
  assert.equal(activeAtLevel({ min: null, max: null }, 1), true);
  assert.equal(upcomingWithin({ min: 25, max: null }, 20, 5), true);
  assert.equal(upcomingWithin({ min: 26, max: null }, 20, 5), false);
  assert.equal(expiredByLevel({ min: 1, max: 19 }, 20), true);
  assert.equal(expiredByLevel({ min: 1, max: null }, 99), false);
  assert.equal(normalizeGemId("Metadata/Items/Gem/SupportGemZenith"), "Metadata/Items/Gems/SupportGemZenith");
  assert.equal(gemIdToDisplayName("Metadata/Items/Gems/SupportGemArcaneTempo"), "Arcane Tempo");
  assert.equal(gemIdToDisplayName("Metadata/Items/Gems/SkillGemSkeletalWarriorWeaponSkill"), "Skeletal Warrior Weapon Skill");
  assert.equal(stripBuildMarkup("<rgb(255, 0, 0)>{Take} <b>{before} Act 2"), "Take before Act 2");
  assert.equal(stripBuildMarkup(""), null);
});
