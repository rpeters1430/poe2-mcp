import { test } from "node:test";
import assert from "node:assert/strict";
import { planPassiveAllocationFromNodes } from "./tree-data.js";

// A tiny tree shaped like GGG's export: a skill-less root linked to two class
// starts, a small path with a notable, a branch the guide skips, and an
// ascendancy node.
//
//   root -- S1(start) -- 1 -- 2 -- 3(notable) -- 4 -- 5(keystone)
//        \                    \
//         S2(other start)      9 (not in target; shortcut to 5)
//                               \__ 5
//   A1 (ascendancy, not linked to the main tree)
function node(skill: number, extra: Record<string, unknown>, links: number[]) {
  return { skill, name: `Node ${skill}`, stats: [`stat ${skill}`], out: links.map(String), in: [], ...extra };
}
const NODES: Record<string, any> = {
  root: { out: ["100", "200"], in: [] },
  "100": node(100, { classStartIndex: [2], name: "RANGER" }, [1]),
  "200": node(200, { classStartIndex: [1], name: "WITCH" }, []),
  "1": node(1, {}, [100, 2]),
  "2": node(2, {}, [1, 3, 9]),
  "3": node(3, { isNotable: true, name: "Notable Three" }, [2, 4]),
  "4": node(4, {}, [3, 5]),
  "5": node(5, { isKeystone: true, name: "Keystone Five" }, [4, 9]),
  "9": node(9, {}, [2, 5]),
  "700": node(700, { ascendancyId: "Ranger1", isNotable: true, name: "Asc Notable" }, []),
};

test("orders missing nodes along the guide's own path, not shortcuts through skipped nodes", () => {
  const plan = planPassiveAllocationFromNodes(NODES, [1, 2], [1, 2, 3, 4, 5, 700]);
  assert.deepEqual(plan.orderedNodes.map((n) => [n.id, n.pointsFromCurrent, n.connectsFrom]), [
    [3, 1, 2],
    [4, 2, 3],
    [5, 3, 4],
  ]);
  assert.deepEqual(plan.nextNotables.map((n) => n.name), ["Notable Three", "Keystone Five"]);
  assert.deepEqual(plan.missingAscendancyNodes.map((n) => n.id), [700]);
  assert.equal(plan.missingCount, 4);
  assert.deepEqual(plan.offPathNodes, []);
  assert.deepEqual(plan.extraNodes, []);
});

test("seeds a fresh character from its class start and never walks the root", () => {
  const plan = planPassiveAllocationFromNodes(NODES, [], [1, 2, 3]);
  assert.deepEqual(plan.orderedNodes.map((n) => [n.id, n.pointsFromCurrent]), [
    [1, 1],
    [2, 2],
    [3, 3],
  ]);
  assert.equal(plan.orderedNodes[0].connectsFrom, null);
});

test("reports diverged trees: extra nodes as respec candidates, unreachable targets as off-path", () => {
  // Character went 1-2-9; guide wants 1-2-3-4-5 but also a node only reachable through the skipped branch.
  const plan = planPassiveAllocationFromNodes(NODES, [1, 2, 9], [1, 2, 3]);
  assert.deepEqual(plan.extraNodes.map((n) => n.id), [9]);
  assert.deepEqual(plan.orderedNodes.map((n) => n.id), [3]);

  const disconnected = planPassiveAllocationFromNodes(NODES, [1], [1, 4]);
  assert.deepEqual(disconnected.offPathNodes.map((n) => n.id), [4]);
});

test("a class start node listed in the target spec (as PoB does) is never reported missing or off-path", () => {
  const plan = planPassiveAllocationFromNodes(NODES, [1], [100, 1, 2]);
  assert.equal(plan.missingCount, 1);
  assert.deepEqual(plan.orderedNodes.map((n) => n.id), [2]);
  assert.deepEqual(plan.offPathNodes, []);
  const fromPob = planPassiveAllocationFromNodes(NODES, [100, 1], [1]);
  assert.deepEqual(fromPob.extraNodes, []);
});
