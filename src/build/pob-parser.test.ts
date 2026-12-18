import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePobXml } from "./pob-parser.js";

const SAMPLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="90" className="Witch" ascendClassName="Infernalist">
    <PlayerStat stat="TotalDPS" value="123456"/>
    <PlayerStat stat="Life" value="4200"/>
  </Build>
  <Items activeItemSet="1">
    <Item id="1">Rarity: RARE
Doom Weave
Vaal Regalia
Energy Shield: 245
Item Level: 82
Implicits: 0
+45 to maximum Life
+30% increased Energy Shield</Item>
    <ItemSet id="1">
      <Slot name="Body Armour" itemId="1"/>
    </ItemSet>
  </Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill label="Main" slot="Body Armour" enabled="true" mainActiveSkill="1">
        <Gem nameSpec="Fireball" skillId="Fireball" level="20" quality="20" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Tree activeSpec="1">
    <Spec classId="3" ascendClassId="1" nodes="1,2,3"/>
  </Tree>
</PathOfBuilding2>`;

test("parses build-level metadata and PoB's own computed stats", () => {
  const build = parsePobXml(SAMPLE_XML);
  assert.equal(build.className, "Witch");
  assert.equal(build.ascendClassName, "Infernalist");
  assert.equal(build.level, 90);
  assert.deepEqual(build.playerStats, [
    { stat: "TotalDPS", value: 123456 },
    { stat: "Life", value: 4200 },
  ]);
});

test("resolves equipment via the active item set's slots", () => {
  const build = parsePobXml(SAMPLE_XML);
  assert.equal(build.equipment.length, 1);
  const item = build.equipment[0];
  assert.equal(item.slot, "BodyArmour");
  assert.equal(item.name, "Doom Weave");
  assert.equal(item.baseType, "Vaal Regalia");
  assert.equal(item.itemLevel, 82);
  assert.deepEqual(item.mods, ["+45 to maximum Life", "+30% increased Energy Shield"]);
});

test("parses skill gems from the active skill set", () => {
  const build = parsePobXml(SAMPLE_XML);
  assert.equal(build.skills.length, 1);
  assert.equal(build.skills[0].gems[0].nameSpec, "Fireball");
  assert.equal(build.skills[0].gems[0].level, 20);
});

test("parses allocated passive node ids from the active spec", () => {
  const build = parsePobXml(SAMPLE_XML);
  assert.deepEqual(build.passiveTree.allocatedNodeIds, [1, 2, 3]);
  assert.equal(build.passiveTree.classId, 3);
  assert.equal(build.passiveTree.ascendClassId, 1);
});

const LEVELING_XML = `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="70" className="Ranger" ascendClassName="Deadeye"/>
  <Items activeItemSet="2">
    <Item id="1">Rarity: UNIQUE
Wanderlust
Leather Shoes
LevelReq: 5
Implicits: 0
+10% increased Movement Speed</Item>
    <Item id="2">Rarity: RARE
Gale Stride
Sandsworn Sandals
LevelReq: 40
Implicits: 0
+60 to maximum Life
+30% to Cold Resistance</Item>
    <ItemSet id="1" title="Act 1">
      <Slot name="Boots" itemId="1"/>
    </ItemSet>
    <ItemSet id="2" title="Level 40+">
      <Slot name="Boots" itemId="2"/>
    </ItemSet>
  </Items>
  <Skills activeSkillSet="2">
    <SkillSet id="1" title="Early">
      <Skill enabled="true"><Gem nameSpec="Lightning Arrow" skillId="LightningArrowPlayer" level="3" enabled="true"/></Skill>
    </SkillSet>
    <SkillSet id="2" title="Endgame">
      <Skill enabled="true"><Gem nameSpec="Lightning Arrow" skillId="LightningArrowPlayer" level="19" enabled="true"/><Gem nameSpec="Pierce" skillId="SupportPiercePlayer" level="1" enabled="true"/></Skill>
    </SkillSet>
  </Skills>
  <Tree activeSpec="3">
    <Spec title="Level 12" classId="2" nodes="10,11"/>
    <Spec title="Act 3" classId="2" nodes="10,11,12,13"/>
    <Spec title="Endgame" classId="2" ascendClassId="1" nodes=""/>
  </Tree>
</PathOfBuilding2>`;

test("parses every titled tree spec, skill set and item set as leveling checkpoints", async () => {
  const { parsePobLevelingPlan } = await import("./pob-parser.js");
  const plan = parsePobLevelingPlan(LEVELING_XML);

  assert.deepEqual(
    plan.treeCheckpoints.map((c) => [c.title, c.minLevel, c.activeInPob, c.spec.allocatedNodeIds]),
    [
      ["Level 12", 12, false, [10, 11]],
      ["Act 3", 33, false, [10, 11, 12, 13]],
      ["Endgame", 65, true, []],
    ]
  );
  assert.deepEqual(plan.skillCheckpoints.map((c) => [c.title, c.minLevel, c.activeInPob]), [
    ["Early", null, false],
    ["Endgame", 65, true],
  ]);
  assert.equal(plan.skillCheckpoints[1].skills[0].gems.length, 2);
  assert.deepEqual(
    plan.gearCheckpoints.map((c) => [c.title, c.minLevel, c.equipment.map((i) => `${i.slot}:${i.name}`)]),
    [
      ["Act 1", 1, ["Boots:Wanderlust"]],
      ["Level 40+", 40, ["Boots:Gale Stride"]],
    ]
  );
});

test("active-set parsing is unchanged by the leveling-plan refactor", () => {
  const build = parsePobXml(LEVELING_XML);
  assert.deepEqual(build.passiveTree.allocatedNodeIds, []);
  assert.equal(build.equipment[0].name, "Gale Stride");
  assert.equal(build.skills[0].gems[0].level, 19);
});
