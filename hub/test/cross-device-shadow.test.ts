import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import cases from "../../schema/fixtures/cross-device-audio.json";
import { dataDirOf } from "../../packages/platform/paths.ts";
import { fixture, setup } from "./helpers.ts";

const script = fileURLToPath(new URL("../../scripts/cross-device-shadow.ts", import.meta.url));
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const pair = () => cases[0]!.records.map(record => fixture({
  id: record.rootId,
  source: record.source,
  device: record.device,
  source_ref: "fixture-" + record.rootId,
  kind: "span",
  t_start: record.t_start,
  t_end: record.t_end,
  context: { app: record.app },
  body: record.body,
  capture: { method: "asr" },
}));

function run(key: string, path: string, args: string[] = [], env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, script, "--db", path, ...args], {
    env: { ...process.env, RA_DB_KEY: key, ...env },
    stdout: "pipe", stderr: "pipe",
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

test("encrypted copy is unchanged and excerpts appear only with --show-text", () => {
  const ctx = setup();
  const path = join(ctx.dir, "synthetic copy #2.db");
  const json = join(ctx.dir, "report.json"), withText = join(ctx.dir, "report-with-text.json");
  try {
    expect(ctx.db.ingest(pair()).accepted).toBe(2);
    ctx.db.close();
    renameSync(ctx.file, path);
    const before = digest(path);
    const clean = run(ctx.config.dbKey, path, ["--json", json]);
    expect(clean.stderr).toBe("");
    expect(clean.code).toBe(0);
    expect(digest(path)).toBe(before);
    expect(clean.stdout).toContain("fold_shorter aligned_coverage");
    expect(clean.stdout).toContain("Summary: candidates=1 fold_shorter=1 keep_both=0 undecided=0");
    expect(clean.stdout).not.toContain("橙色标签");
    expect(readFileSync(json, "utf8")).not.toContain("橙色标签");

    const visible = run(ctx.config.dbKey, path, ["--show-text", "--json", withText]);
    expect(visible.stderr).toBe("");
    expect(visible.code).toBe(0);
    expect(digest(path)).toBe(before);
    expect(visible.stdout).toContain("橙色标签");
    expect(visible.stdout.match(/^  [123] Mac /gm)).toHaveLength(3);
    expect(visible.stdout.match(/^  [123] Android /gm)).toHaveLength(3);
    expect(JSON.parse(readFileSync(withText, "utf8")).candidates[0].excerpts).toHaveLength(3);
    expect(readdirSync(ctx.dir).filter(name => name.endsWith("-wal") || name.endsWith("-shm") || name.endsWith("-journal"))).toEqual([]);
    console.log("Default cross-device shadow output:\n" + clean.stdout.trimEnd());
    console.log("Cross-device shadow output with --show-text:\n" + visible.stdout.trimEnd());

    const overwrite = run(ctx.config.dbKey, path, ["--json", path]);
    expect(overwrite.code).toBe(1);
    expect(overwrite.stderr).toContain("--json must be separate");
    expect(digest(path)).toBe(before);
  } finally { ctx.cleanup(); }
});

test("undated excerpts quote the aligned sentence within an original paragraph", () => {
  const ctx = setup();
  try {
    const records = pair();
    const phone = records[1]!;
    const phrases = phone.body.split("\n").map(line => line.slice(line.indexOf("：") + 1));
    phone.body = "我：" + phrases.join("");
    expect(ctx.db.ingest(records).accepted).toBe(2);
    ctx.db.close();
    const result = run(ctx.config.dbKey, ctx.file, ["--show-text"]);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("fold_shorter legacy_ordered_coverage");
    expect(Array.from(result.stdout.match(/^  [123] Android .+$/gm) ?? [])).toEqual(
      [phrases[0], phrases[2], phrases[5]].map((text, i) => `  ${i + 1} Android ${JSON.stringify(text)}`),
    );
  } finally { ctx.cleanup(); }
});

test("a custom RA_DATA_DIR, also through a symlink, is refused for the copy and the report", () => {
  const ctx = setup();
  try {
    ctx.db.close();
    const custom = join(ctx.dir, "custom-data"), alias = join(ctx.dir, "alias-data");
    mkdirSync(custom);
    symlinkSync(custom, alias);
    const inside = join(custom, "copy.db");
    copyFileSync(ctx.file, inside);
    const direct = run(ctx.config.dbKey, inside, [], { RA_DATA_DIR: alias });
    expect(direct.code).toBe(1);
    expect(direct.stderr).toContain("outside the Tacit data directories");
    const report = run(ctx.config.dbKey, ctx.file, ["--json", join(alias, "out.json")], { RA_DATA_DIR: custom });
    expect(report.code).toBe(1);
    expect(report.stderr).toContain("outside the Tacit data directories");
  } finally { ctx.cleanup(); }
});

test("default data directory and hard links are refused before opening a database", () => {
  const forbidden = join(dataDirOf({}), "synthetic-path-that-must-not-be-opened.db");
  const live = run("synthetic-not-a-real-key", forbidden);
  expect(live.code).toBe(1);
  expect(live.stderr).toContain("outside the Tacit data directories");

  const ctx = setup();
  try {
    const path = join(ctx.dir, "hardlink.db");
    linkSync(ctx.file, path);
    const linked = run(ctx.config.dbKey, path);
    expect(linked.code).toBe(1);
    expect(linked.stderr).toContain("no hard links");
  } finally { ctx.cleanup(); }
});
