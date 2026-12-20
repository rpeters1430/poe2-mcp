import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { configDir } from "../config.js";
import type {
  BuildFilePlan,
  GuideTargetSummary,
  PobBuildSnapshot,
  PobLevelingPlan,
  TargetBuildRecord,
} from "../types.js";

/**
 * The build the player is leveling TOWARD (a guide's PoB, usually with one
 * tree spec / skill set / item set per act or level band) -- deliberately a
 * separate file from active-build.json, which is the character as it IS.
 * Nothing auto-selects or refreshes this: it only changes through
 * set_target_build / clear_target_build, so an audit is always against the
 * plan the player chose.
 */

function targetBuildPath(): string {
  return path.join(configDir(), "target-build.json");
}

function isTargetRecord(value: unknown): value is TargetBuildRecord {
  return Boolean(
    value &&
      typeof value === "object" &&
      (value as TargetBuildRecord).version === 1 &&
      ((value as TargetBuildRecord).plan ||
        (value as TargetBuildRecord).buildFile ||
        (value as TargetBuildRecord).guide)
  );
}

export function saveTargetBuild(
  parts: {
    build: PobBuildSnapshot | null;
    plan: PobLevelingPlan | null;
    buildFile: BuildFilePlan | null;
    guide?: GuideTargetSummary | null;
  },
  options: { label?: string | null; sourceDescription?: string | null } = {}
): TargetBuildRecord {
  if (!parts.plan && !parts.buildFile && !parts.guide) {
    throw new Error("A target build needs a PoB export, a .build file, or a guide URL.");
  }
  const record: TargetBuildRecord = {
    version: 1,
    savedAt: new Date().toISOString(),
    label: options.label ?? null,
    sourceDescription: options.sourceDescription ?? null,
    build: parts.build,
    plan: parts.plan,
    buildFile: parts.buildFile,
    guide: parts.guide ?? null,
  };
  fs.mkdirSync(configDir(), { recursive: true });
  const target = targetBuildPath();
  const temp = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(temp, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, target);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch {}
    throw err;
  }
  return record;
}

export function loadTargetBuild(): TargetBuildRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(targetBuildPath(), "utf8"));
    if (!isTargetRecord(parsed)) return null;
    return {
      ...parsed,
      build: parsed.build ?? null,
      plan: parsed.plan ?? null,
      buildFile: parsed.buildFile ?? null,
      guide: parsed.guide ?? null,
    };
  } catch {
    return null;
  }
}

export function clearTargetBuild(): boolean {
  try {
    fs.unlinkSync(targetBuildPath());
    return true;
  } catch {
    return false;
  }
}
