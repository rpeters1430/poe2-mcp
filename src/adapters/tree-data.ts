import fs from "node:fs";
import path from "node:path";
import { configDir } from "../config.js";
import type { ResolvedPassiveNode } from "../types.js";

/**
 * Resolves GGG's raw allocated passive-tree node hashes (see
 * `fetchPassiveTree` in `ggg-api.ts` / `PobPassiveSpec.allocatedNodeIds` from
 * a PoB2 import) to human-readable names/stats, using GGG's own official PoE2
 * tree export: https://github.com/grindinggear/poe2-skilltree-export
 * (data.json).
 *
 * Schema verified against a live fetch of the real data.json (~5MB, 5153
 * nodes as of writing). Root keys: tree, classes, groups, nodes, edges,
 * skillOverrides, jewelSlots, min_x/min_y/max_x/max_y. "nodes" is keyed by
 * node id as a string (e.g. "52"), which matches the node's own numeric
 * "skill" field -- this is the same id space as GGG character-API
 * `passives.hashes` and PoB2's `<Spec nodes="...">` list, so no extra id
 * translation is needed. A representative node:
 *   { "id": "passive_keystone_zealots_oath", "skill": 52,
 *     "name": "Zealot's Oath", "icon": "...", "isKeystone": true,
 *     "stats": ["Excess Life Recovery ..."], "group": 194, "orbit": 0,
 *     "orbitIndex": 0, "x": ..., "y": ..., "out": [...], "in": [...] }
 * The inner "id" is a machine slug (e.g. "passive_keystone_zealots_oath"),
 * NOT the display name -- use "name" for that. Ascendancy nodes carry
 * "ascendancyId" (e.g. "Ranger3": base class + ascendancy slot number, NOT
 * the ascendancy's flavor name like "Deadeye" -- there's no slot-to-flavor-
 * name mapping in this dataset). Boolean flags (isKeystone/isNotable/
 * isMastery) are omitted entirely on nodes that aren't that type, rather than
 * present-and-false.
 *
 * `findNode`'s field lookups still try a couple of alternate key spellings
 * (this export's schema has changed under GGG before, e.g. PoE1's older
 * dn/ks/not/m abbreviations) and always fall through to "not found" rather
 * than throwing; every resolution result keeps the raw node id regardless of
 * whether a name was found -- same "best-effort, verify against reality, fix
 * in place" pattern as `client-log.ts`'s PATTERNS or `pob.ts`'s candidate
 * process names. If a future patch changes the schema and resolution starts
 * coming back empty, re-fetch data.json and adjust the field candidates here.
 */

const TREE_DATA_URL =
  process.env.POE2_TREE_DATA_URL ??
  "https://raw.githubusercontent.com/grindinggear/poe2-skilltree-export/master/data.json";

// Patch-versioned data -- GGG updates this export per league/balance patch,
// not per request, so a day-long cache avoids re-downloading several MB on
// every get_passive_tree call.
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function cachePath(): string {
  return path.join(configDir(), "tree-data-cache.json");
}

interface RawTreeNode {
  [key: string]: unknown;
}

interface RawTreeData {
  nodes?: Record<string, RawTreeNode>;
  [key: string]: unknown;
}

interface CacheEnvelope {
  fetchedAt: string;
  sourceUrl: string;
  data: RawTreeData;
}

let memoryCache: CacheEnvelope | null = null;

function loadDiskCache(): CacheEnvelope | null {
  try {
    return JSON.parse(fs.readFileSync(cachePath(), "utf8")) as CacheEnvelope;
  } catch {
    return null;
  }
}

function saveDiskCache(envelope: CacheEnvelope): void {
  try {
    fs.writeFileSync(cachePath(), JSON.stringify(envelope), "utf8");
  } catch (err) {
    console.error("[poe2-mcp-server] Failed to cache passive tree data:", err);
  }
}

function isFresh(envelope: CacheEnvelope): boolean {
  return Date.now() - new Date(envelope.fetchedAt).getTime() < CACHE_TTL_MS && envelope.sourceUrl === TREE_DATA_URL;
}

async function fetchRawTreeData(): Promise<CacheEnvelope> {
  const resp = await fetch(TREE_DATA_URL, { headers: { "User-Agent": "poe2-mcp-server/0.1.0" } });
  if (!resp.ok) {
    throw new Error(
      `Failed to fetch passive tree data from ${TREE_DATA_URL}: HTTP ${resp.status} ${resp.statusText}`
    );
  }
  const data = (await resp.json()) as RawTreeData;
  return { fetchedAt: new Date().toISOString(), sourceUrl: TREE_DATA_URL, data };
}

/**
 * Returns cached (memory, then disk) or freshly fetched tree data, or null if
 * none of those are available (offline, GitHub unreachable, first run with no
 * cache) -- callers treat that as "can't resolve names right now," not a hard
 * failure, and fall back to a stale cache rather than nothing if a fetch
 * fails but an old cache exists.
 */
async function getTreeData(): Promise<CacheEnvelope | null> {
  if (memoryCache && isFresh(memoryCache)) return memoryCache;

  const disk = loadDiskCache();
  if (disk && isFresh(disk)) {
    memoryCache = disk;
    return disk;
  }

  try {
    const fetched = await fetchRawTreeData();
    memoryCache = fetched;
    saveDiskCache(fetched);
    return fetched;
  } catch (err) {
    console.error("[poe2-mcp-server] Failed to fetch passive tree data:", err);
    return disk ?? memoryCache;
  }
}

function firstString(node: RawTreeNode, keys: string[]): string | null {
  for (const key of keys) {
    const v = node[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}

function firstBoolean(node: RawTreeNode, keys: string[]): boolean {
  return keys.some((key) => node[key] === true);
}

function statLines(node: RawTreeNode): string[] {
  for (const key of ["stats", "sd", "statDescriptions"]) {
    const v = node[key];
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  }
  return [];
}

function findNode(data: RawTreeData, id: number): RawTreeNode | null {
  return (data.nodes?.[String(id)] as RawTreeNode | undefined) ?? null;
}

function emptyResolution(id: number): ResolvedPassiveNode {
  return { id, name: null, isKeystone: false, isNotable: false, isMastery: false, ascendancyId: null, stats: [] };
}

export interface TreeDataResolution {
  resolvedNodes: ResolvedPassiveNode[];
  note: string;
}

/**
 * Resolves a list of allocated node ids to names/stats, one result per input
 * id, in the same order. Never throws: if the dataset can't be loaded at all,
 * every entry comes back with `name: null` and `note` explains why -- the raw
 * ids in `allocatedHashes` remain the source of truth regardless.
 */
export async function resolveNodeNames(nodeIds: number[]): Promise<TreeDataResolution> {
  const envelope = await getTreeData();
  if (!envelope) {
    return {
      resolvedNodes: nodeIds.map(emptyResolution),
      note:
        `Could not resolve node names: failed to fetch the passive tree dataset from ${TREE_DATA_URL} and no ` +
        "usable cached copy was found (offline, or the source is unreachable). Node ids are still available in " +
        "allocatedHashes.",
    };
  }

  const resolvedNodes = nodeIds.map((id): ResolvedPassiveNode => {
    const node = findNode(envelope.data, id);
    if (!node) return emptyResolution(id);
    return {
      id,
      name: firstString(node, ["name", "dn"]),
      isKeystone: firstBoolean(node, ["isKeystone", "ks"]),
      isNotable: firstBoolean(node, ["isNotable", "not"]),
      isMastery: firstBoolean(node, ["isMastery", "m"]),
      ascendancyId: firstString(node, ["ascendancyId", "ascendancyName"]),
      stats: statLines(node),
    };
  });

  const unresolvedCount = resolvedNodes.filter((n) => n.name === null).length;
  return {
    resolvedNodes,
    note:
      `Resolved via GGG's official PoE2 tree export (cached from ${TREE_DATA_URL}, fetched ${envelope.fetchedAt}). ` +
      (unresolvedCount > 0
        ? `${unresolvedCount} of ${nodeIds.length} node id(s) had no match in the dataset -- possibly a stale ` +
          "cache after a patch, or a node this adapter's field-name guesses don't cover yet."
        : "All allocated node ids matched."),
  };
}

export interface TreeNodeSearchResult {
  matches: ResolvedPassiveNode[];
  note: string;
}

/**
 * Case-insensitive substring search over every node's display name, for
 * turning a player's "I picked up Zealot's Oath" into the node id
 * update_active_build_progress needs -- the inverse of resolveNodeNames,
 * which only resolves ids the caller already has (i.e. already-allocated
 * ones). Not allocation-aware: results include nodes regardless of whether
 * they're currently allocated on any build.
 */
export async function searchNodesByName(query: string, limit = 20): Promise<TreeNodeSearchResult> {
  const envelope = await getTreeData();
  if (!envelope) {
    return {
      matches: [],
      note:
        `Could not search the passive tree dataset: failed to fetch it from ${TREE_DATA_URL} and no usable ` +
        "cached copy was found (offline, or the source is unreachable).",
    };
  }

  const needle = query.trim().toLowerCase();
  if (!needle) return { matches: [], note: "Empty query." };

  const matches: ResolvedPassiveNode[] = [];
  for (const [key, node] of Object.entries(envelope.data.nodes ?? {})) {
    const name = firstString(node, ["name", "dn"]);
    if (!name || !name.toLowerCase().includes(needle)) continue;
    const id = Number(node["skill"] ?? key);
    if (!Number.isFinite(id)) continue;
    matches.push({
      id,
      name,
      isKeystone: firstBoolean(node, ["isKeystone", "ks"]),
      isNotable: firstBoolean(node, ["isNotable", "not"]),
      isMastery: firstBoolean(node, ["isMastery", "m"]),
      ascendancyId: firstString(node, ["ascendancyId", "ascendancyName"]),
      stats: statLines(node),
    });
    if (matches.length >= limit) break;
  }

  return {
    matches,
    note:
      `Searched via GGG's official PoE2 tree export (cached from ${TREE_DATA_URL}, fetched ${envelope.fetchedAt}). ` +
      `${matches.length} match(es) for "${query}"${matches.length >= limit ? " (limit reached, narrow the query for more)" : ""}.`,
  };
}

function connectedIds(node: RawTreeNode): string[] {
  const ids: string[] = [];
  for (const key of ["out", "in"]) {
    const v = node[key];
    if (Array.isArray(v)) for (const e of v) ids.push(String(e));
  }
  return ids;
}

export interface NearbyPassiveUpgrade extends ResolvedPassiveNode {
  /** Graph distance (in edges) from the nearest currently allocated node. */
  hops: number;
}

export interface NearbyPassiveUpgradesResult {
  candidates: NearbyPassiveUpgrade[];
  note: string;
}

/**
 * Finds unallocated notable/keystone (optionally mastery) nodes reachable
 * within `maxHops` edges of the given allocated node ids, via a breadth-first
 * walk of the tree's own `out`/`in` edge lists -- so recommendations are
 * grounded in the real, currently-patched tree graph rather than an LLM's
 * (possibly stale/wrong-league) memory of tree layout. Hop count from the
 * nearest allocated node approximates the minimum extra passive points
 * needed to reach it, though a node with several incoming paths may cost
 * more in practice if the shortest path overlaps another one you'd also
 * want -- treat this as a shortlist to verify in-game/PoB, not a final plan.
 */
export async function findNearbyPassiveUpgrades(
  allocatedNodeIds: number[],
  options: { maxHops?: number; limit?: number; includeMasteries?: boolean } = {}
): Promise<NearbyPassiveUpgradesResult> {
  const envelope = await getTreeData();
  if (!envelope) {
    return {
      candidates: [],
      note:
        `Could not search the passive tree dataset: failed to fetch it from ${TREE_DATA_URL} and no usable ` +
        "cached copy was found (offline, or the source is unreachable).",
    };
  }

  const maxHops = options.maxHops ?? 2;
  const limit = options.limit ?? 25;
  const nodes = envelope.data.nodes ?? {};

  const hopsById = new Map<string, number>();
  let frontier = allocatedNodeIds.map(String);
  for (const id of frontier) hopsById.set(id, 0);

  for (let hop = 1; hop <= maxHops && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      const node = nodes[id];
      if (!node) continue;
      for (const neighbor of connectedIds(node)) {
        if (hopsById.has(neighbor)) continue;
        hopsById.set(neighbor, hop);
        next.push(neighbor);
      }
    }
    frontier = next;
  }

  const candidates: NearbyPassiveUpgrade[] = [];
  for (const [id, hops] of hopsById) {
    if (hops === 0) continue; // already allocated
    const node = nodes[id];
    if (!node) continue;
    const isKeystone = firstBoolean(node, ["isKeystone", "ks"]);
    const isNotable = firstBoolean(node, ["isNotable", "not"]);
    const isMastery = firstBoolean(node, ["isMastery", "m"]);
    if (!isKeystone && !isNotable && !(options.includeMasteries && isMastery)) continue;
    candidates.push({
      id: Number(id),
      name: firstString(node, ["name", "dn"]),
      isKeystone,
      isNotable,
      isMastery,
      ascendancyId: firstString(node, ["ascendancyId", "ascendancyName"]),
      stats: statLines(node),
      hops,
    });
  }

  candidates.sort((a, b) => a.hops - b.hops || (a.name ?? "").localeCompare(b.name ?? ""));
  const limited = candidates.slice(0, limit);

  return {
    candidates: limited,
    note:
      `Notable/keystone${options.includeMasteries ? "/mastery" : ""} nodes within ${maxHops} hop(s) of your ` +
      `currently allocated passives (via GGG's official PoE2 tree export, cached ${envelope.fetchedAt}), not ` +
      `already allocated. ${candidates.length} found` +
      (candidates.length > limited.length ? `, showing the closest ${limited.length}` : "") +
      ". Hop count approximates extra points required, not a guaranteed final cost -- verify the actual path in-game or PoB before committing.",
  };
}

// ---------------------------------------------------------------------------
// Campaign pathing: order a target spec's missing nodes from the current allocation
// ---------------------------------------------------------------------------

export interface PlannedPassiveNode extends ResolvedPassiveNode {
  /**
   * Points needed from the current allocation to reach this node while only
   * walking through the target spec's own nodes (i.e. along the guide's path),
   * this node included. null for nodes the guide path can't reach from where
   * the character is now (see `offPathNodes`).
   */
  pointsFromCurrent: number | null;
  /** Already-allocated or earlier-planned node this one connects from, or null. */
  connectsFrom: number | null;
}

export interface PassiveAllocationPlan {
  /** Missing main-tree nodes in allocation order (nearest first), small passives included. */
  orderedNodes: PlannedPassiveNode[];
  /** Missing notables/keystones from `orderedNodes`, nearest first -- the headline "what to path to next". */
  nextNotables: PlannedPassiveNode[];
  /** Missing ascendancy nodes (allocated separately, via ascendancy trials). */
  missingAscendancyNodes: ResolvedPassiveNode[];
  /** Missing target nodes the guide's path can't reach from the current allocation (tree has diverged). */
  offPathNodes: ResolvedPassiveNode[];
  /** Nodes the character has that the target spec doesn't -- respec candidates. */
  extraNodes: ResolvedPassiveNode[];
  missingCount: number;
  note: string;
}

function resolveRaw(nodes: Record<string, RawTreeNode>, id: number): ResolvedPassiveNode {
  const node = nodes[String(id)];
  if (!node) return emptyResolution(id);
  return {
    id,
    name: firstString(node, ["name", "dn"]),
    isKeystone: firstBoolean(node, ["isKeystone", "ks"]),
    isNotable: firstBoolean(node, ["isNotable", "not"]),
    isMastery: firstBoolean(node, ["isMastery", "m"]),
    ascendancyId: firstString(node, ["ascendancyId", "ascendancyName"]),
    stats: statLines(node),
  };
}

/**
 * Pure core of `planPassiveAllocation` -- takes the tree export's `nodes`
 * map directly so it's testable with a tiny fixture graph.
 *
 * Breadth-first from the current allocation, stepping ONLY into nodes the
 * target spec allocates, so the order follows the guide's own path rather
 * than inventing a shorter route through nodes the guide skips. The export's
 * root node (no `skill` field, linked to every class start) is never walked,
 * or it would make every class start look one step from every other. A
 * fresh character with nothing allocated is seeded from whichever class
 * start node (`classStartIndex`) touches the target spec.
 */
export function planPassiveAllocationFromNodes(
  nodes: Record<string, RawTreeNode>,
  allocatedIds: number[],
  targetIds: number[]
): Omit<PassiveAllocationPlan, "note"> {
  const allocated = new Set(allocatedIds.map(String));
  const target = new Set(targetIds.map(String));
  const isAscendancy = (id: string) => Boolean(nodes[id] && firstString(nodes[id], ["ascendancyId", "ascendancyName"]));
  const isRoot = (id: string) => !nodes[id] || nodes[id].skill === undefined;
  // PoB lists the class start node in a spec; it's always allocated in-game, so it's never "missing" or "extra".
  const isClassStart = (id: string) => nodes[id]?.classStartIndex !== undefined;

  const missing = [...target].filter((id) => !allocated.has(id) && !isClassStart(id));
  const missingAscendancy = missing.filter(isAscendancy);
  const missingMain = new Set(missing.filter((id) => !isAscendancy(id)));

  const seeds = new Set([...allocated].filter((id) => !isAscendancy(id)));
  // Class start nodes aren't always listed in a spec's node list -- add the one bordering this build.
  for (const [id, node] of Object.entries(nodes)) {
    if (node.classStartIndex === undefined || seeds.has(id)) continue;
    const touches = connectedIds(node).some((n) => target.has(n) || allocated.has(n));
    if (touches) seeds.add(id);
  }

  const distance = new Map<string, number>();
  const parent = new Map<string, string | null>();
  let frontier = [...seeds];
  for (const id of frontier) distance.set(id, 0);
  const order: string[] = [];
  for (let step = 1; frontier.length > 0; step++) {
    const next: string[] = [];
    for (const id of frontier) {
      const node = nodes[id];
      if (!node) continue;
      for (const neighbor of connectedIds(node)) {
        if (distance.has(neighbor) || !missingMain.has(neighbor) || isRoot(neighbor)) continue;
        distance.set(neighbor, step);
        parent.set(neighbor, seeds.has(id) && !allocated.has(id) ? null : id);
        next.push(neighbor);
        order.push(neighbor);
      }
    }
    frontier = next;
  }

  const orderedNodes: PlannedPassiveNode[] = order.map((id) => ({
    ...resolveRaw(nodes, Number(id)),
    pointsFromCurrent: distance.get(id) ?? null,
    connectsFrom: parent.get(id) != null ? Number(parent.get(id)) : null,
  }));
  const reached = new Set(order);

  return {
    orderedNodes,
    nextNotables: orderedNodes.filter((n) => n.isNotable || n.isKeystone),
    missingAscendancyNodes: missingAscendancy.map((id) => resolveRaw(nodes, Number(id))),
    offPathNodes: [...missingMain].filter((id) => !reached.has(id)).map((id) => resolveRaw(nodes, Number(id))),
    extraNodes: [...allocated].filter((id) => !target.has(id) && !isClassStart(id)).map((id) => resolveRaw(nodes, Number(id))),
    missingCount: missing.length,
  };
}

/** Ordered "what to allocate next" plan from the current allocation toward a target spec. Never throws. */
export async function planPassiveAllocation(allocatedIds: number[], targetIds: number[]): Promise<PassiveAllocationPlan> {
  const envelope = await getTreeData();
  if (!envelope) {
    const allocated = new Set(allocatedIds);
    const missing = targetIds.filter((id) => !allocated.has(id));
    return {
      orderedNodes: [],
      nextNotables: [],
      missingAscendancyNodes: [],
      offPathNodes: missing.map(emptyResolution),
      extraNodes: allocatedIds.filter((id) => !targetIds.includes(id)).map(emptyResolution),
      missingCount: missing.length,
      note:
        `Could not load the passive tree dataset from ${TREE_DATA_URL} (offline, no cache), so missing nodes ` +
        "are listed by raw id only, unordered.",
    };
  }
  const plan = planPassiveAllocationFromNodes(envelope.data.nodes ?? {}, allocatedIds, targetIds);
  return {
    ...plan,
    note:
      `Ordered along the target spec's own path (GGG's official PoE2 tree export, cached ${envelope.fetchedAt}). ` +
      "'pointsFromCurrent' counts passive points from your current allocation to that node, itself included. " +
      (plan.offPathNodes.length > 0
        ? `${plan.offPathNodes.length} target node(s) aren't reachable along the guide's path from your current ` +
          "allocation -- your tree has diverged from the guide there; consider the 'extraNodes' respec candidates. "
        : "") +
      "Ascendancy nodes are listed separately since they're allocated through ascendancy trials, not passive points.",
  };
}

/**
 * Maps a node `id` slug (as used by GGG's .build files, e.g. "spells18") to
 * its numeric node id (the PoB/GGG-API id space), or null for anything that
 * isn't a tree node. Returns null overall when the tree dataset can't be
 * loaded at all, so callers can say so rather than silently dropping passives.
 */
export async function loadSlugToNodeId(): Promise<((slug: string) => number | null) | null> {
  const envelope = await getTreeData();
  if (!envelope) return null;
  const bySlug = new Map<string, number>();
  for (const [key, node] of Object.entries(envelope.data.nodes ?? {})) {
    const slug = node.id;
    const numeric = Number(key);
    if (typeof slug === "string" && Number.isFinite(numeric)) bySlug.set(slug, numeric);
  }
  return (slug: string) => bySlug.get(slug) ?? null;
}
