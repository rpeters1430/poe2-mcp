import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditCampaignProgressHandler,
  clearTargetBuildHandler,
  getTargetBuildHandler,
  importPobBuildHandler,
  setTargetBuildHandler,
} from "./handlers.js";
import { ClientLogTailer } from "../adapters/client-log.js";

const TREE_URL = "https://raw.githubusercontent.com/grindinggear/poe2-skilltree-export/master/data.json";

function node(skill: number, extra: Record<string, unknown>, links: number[]) {
  return { skill, name: `Node ${skill}`, stats: [`stat ${skill}`], out: links.map(String), in: [], ...extra };
}

// Fresh tree-data cache so the audit never touches the network.
function writeTreeCache(config: string) {
  const nodes = {
    root: { out: ["100"], in: [] },
    "100": node(100, { classStartIndex: [2] }, [1]),
    "1": node(1, {}, [100, 2]),
    "2": node(2, {}, [1, 3]),
    "3": node(3, { isNotable: true, name: "Tireless" }, [2, 4]),
    "4": node(4, {}, [3, 5]),
    "5": node(5, { isNotable: true, name: "Lightning Rod Mastery" }, [4]),
  };
  fs.writeFileSync(
    path.join(config, "tree-data-cache.json"),
    JSON.stringify({ fetchedAt: new Date().toISOString(), sourceUrl: TREE_URL, data: { nodes } })
  );
}

const TARGET_XML = `<PathOfBuilding2>
  <Build level="70" className="Ranger" ascendClassName="Deadeye"/>
  <Items activeItemSet="1">
    <Item id="1">Rarity: UNIQUE
Wanderlust
Leather Shoes
LevelReq: 5
Implicits: 0
+10% increased Movement Speed</Item>
    <ItemSet id="1" title="Act 1"><Slot name="Boots" itemId="1"/></ItemSet>
  </Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1" title="Level 1">
      <Skill enabled="true"><Gem nameSpec="Lightning Arrow" skillId="LightningArrowPlayer" level="8" enabled="true"/><Gem nameSpec="Pierce" skillId="SupportPiercePlayer" level="1" enabled="true"/></Skill>
    </SkillSet>
    <SkillSet id="2" title="Level 40">
      <Skill enabled="true"><Gem nameSpec="Lightning Rod" skillId="LightningRodPlayer" level="12" enabled="true"/></Skill>
    </SkillSet>
  </Skills>
  <Tree activeSpec="2">
    <Spec title="Level 10" classId="2" nodes="1,2,3"/>
    <Spec title="Act 3" classId="2" nodes="1,2,3,4,5"/>
  </Tree>
</PathOfBuilding2>`;

const CURRENT_XML = `<PathOfBuilding2>
  <Build level="20" className="Ranger"/>
  <Items activeItemSet="1">
    <Item id="1">Rarity: RARE
Storm Hold
Leather Shoes
Implicits: 0
+40% to Fire Resistance
+10% to Cold Resistance</Item>
    <ItemSet id="1"><Slot name="Boots" itemId="1"/></ItemSet>
  </Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true"><Gem nameSpec="Lightning Arrow" skillId="LightningArrowPlayer" level="5" enabled="true"/></Skill>
    </SkillSet>
  </Skills>
  <Tree activeSpec="1"><Spec classId="2" nodes="1,2"/></Tree>
</PathOfBuilding2>`;

test("set/get/clear target build and audit the character against its checkpoint", async () => {
  const previous = process.env.POE2_MCP_CONFIG_DIR;
  const previousAccount = process.env.POE2_ACCOUNT_NAME;
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "poe2-mcp-campaign-test-"));
  const config = path.join(parent, "config");
  fs.mkdirSync(config);
  process.env.POE2_MCP_CONFIG_DIR = config;
  delete process.env.POE2_ACCOUNT_NAME;
  writeTreeCache(config);

  const logPath = path.join(parent, "Client.txt");
  const prefix = "2026/12/18 09:00:00 123456789 abcdef [INFO Client 1234] ";
  fs.writeFileSync(
    logPath,
    `${prefix}Generating level 34 area "G3_1" with seed 42\n` + `${prefix}: Sparky (Ranger) is now level 22\n`
  );
  const tailer = new ClientLogTailer(logPath);
  await (tailer as unknown as { pollOnce(): Promise<void> }).pollOnce();

  try {
    await assert.rejects(() => auditCampaignProgressHandler(tailer), /No target build set/);

    const set = await setTargetBuildHandler({ code: TARGET_XML, label: "LA Deadeye leveling" });
    assert.equal(set.target.treeCheckpoints.length, 2);
    assert.equal(getTargetBuildHandler().available, true);

    await importPobBuildHandler(CURRENT_XML, false);
    const audit = (await auditCampaignProgressHandler(tailer)) as any;

    assert.equal(audit.character.level, 22);
    assert.match(audit.character.levelSource, /client_log/);
    assert.equal(audit.campaign.stage, "Act 3");
    assert.equal(audit.campaign.elementalResistPenalty, -20);
    assert.equal(audit.campaign.nextStage.stage, "Act 4");

    // Level 22 -> "Level 10" spec; one notable missing, one point away.
    assert.equal(audit.passives.checkpoint.title, "Level 10");
    assert.deepEqual(audit.passives.nextNotables.map((n: any) => [n.name, n.pointsFromCurrent]), [["Tireless", 1]]);
    assert.equal(audit.passives.nextCheckpointPreview.checkpoint.title, "Act 3");
    assert.deepEqual(audit.passives.nextCheckpointPreview.newNotables, ["Lightning Rod Mastery"]);

    assert.equal(audit.gems.checkpoint.title, "Level 1");
    const la = audit.gems.groups.find((g: any) => g.skill === "Lightning Arrow");
    assert.deepEqual(la.missingSupports, ["Pierce"]);
    assert.deepEqual(la.levelGaps, [{ gem: "Lightning Arrow", currentLevel: 5, targetLevel: 8 }]);
    assert.deepEqual(audit.gems.upcomingGems, ["Lightning Rod"]);

    assert.equal(audit.gear.slots[0].status, "unique_missing");

    const fire = audit.resistances.now.find((r: any) => r.element === "fire");
    assert.equal(fire.beforePenalty, 40);
    assert.equal(fire.effective, 20);
    assert.equal(fire.shortfallToCap, 55);
    assert.equal(audit.resistances.atNextStage.stage, "Act 4");

    const onlyRes = (await auditCampaignProgressHandler(tailer, { sections: ["resistances"], areaLevel: 70 })) as any;
    assert.equal(onlyRes.passives, undefined);
    assert.equal(onlyRes.campaign.elementalResistPenalty, -60);

    assert.equal(clearTargetBuildHandler().cleared, true);
    assert.equal(getTargetBuildHandler().available, false);
  } finally {
    tailer.stop();
    if (previous === undefined) delete process.env.POE2_MCP_CONFIG_DIR;
    else process.env.POE2_MCP_CONFIG_DIR = previous;
    if (previousAccount !== undefined) process.env.POE2_ACCOUNT_NAME = previousAccount;
  }
});
