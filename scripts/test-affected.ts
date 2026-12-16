// Pick the checks affected by a change. See AGENTS.md for when to run the full suite.
//
//   bun scripts/test-affected.ts                 print the plan for this branch and the working tree
//   bun scripts/test-affected.ts --run           run it
//   bun scripts/test-affected.ts --base <ref>    compare against <ref> instead of the merge base with main
//
// Bun tests follow the import graph; Swift tests follow the declared names of each changed file;
// Android runs its whole unit suite (about a minute) whenever android/ or a shared fixture changes.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const run = args.includes("--run");
const baseArg = args.includes("--base") ? args[args.indexOf("--base") + 1] : undefined;

function git(...argv: string[]): string {
  const result = Bun.spawnSync(["git", ...argv], { cwd: root, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${argv.join(" ")}: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}
const lines = (text: string) => text.split("\n").map(line => line.trim()).filter(Boolean);

const base = baseArg ?? git("merge-base", "HEAD", "main").trim();
// Symlinked build inputs in a worktree (scripts/worktree-links.sh) are not changes.
const isChange = (file: string) => !existsSync(join(root, file)) || lstatSync(join(root, file)).isFile();
const changed = [...new Set([
  ...lines(git("diff", "--name-only", `${base}...HEAD`)),
  ...lines(git("diff", "--name-only", "HEAD")),
  ...lines(git("ls-files", "--others", "--exclude-standard")),
])].filter(isChange).sort();
const tracked = lines(git("ls-files", "--cached", "--others", "--exclude-standard")).filter(file => existsSync(join(root, file)));
const isAgentRule = (file: string) =>
  file === "AGENTS.md" || file.startsWith("docs/rules/") || file.startsWith(".claude/rules/");

// ---------- Bun ----------
// Frozen areas stay out of verify, so they stay out of here too.
const bunScope = (file: string) => /\.(ts|tsx)$/.test(file) && !/^(windows|web|experiments)\//.test(file) && !file.includes("node_modules/");
const tsFiles = tracked.filter(bunScope);
const isBunTest = (file: string) => /\.test\.tsx?$/.test(file);
// Changing any of these can change every test's behaviour.
const bunGlobal = new Set(["package.json", "bun.lock", "tsconfig.json", "bunfig.toml"]);
// Tests that read the whole source tree rather than importing what they check.
const bunTreeTests = ["scripts/architecture.test.ts"];

/** Every repository file a TypeScript file names: imports plus string literals that resolve to a file. */
function references(file: string): string[] {
  const text = readFileSync(join(root, file), "utf8");
  const found = new Set<string>();
  for (const match of text.matchAll(/["'`]([^"'`\s${}]+\.(?:tsx?|json|jsonl|sql|md|txt|swift|kt|sh|py))["'`]/g)) {
    const spec = match[1]!;
    for (const candidate of [join(dirname(file), spec), spec.replace(/^\.?\//, "")]) {
      const path = normalize(candidate);
      if (!path.startsWith("..") && existsSync(join(root, path))) found.add(path);
    }
  }
  return [...found];
}

const dependents = new Map<string, Set<string>>();
for (const file of tsFiles) {
  for (const target of references(file)) {
    if (!dependents.has(target)) dependents.set(target, new Set());
    dependents.get(target)!.add(file);
  }
}

function bunTestsFor(files: string[]): string[] | "all" {
  if (files.some(file => bunGlobal.has(file))) return "all";
  const seen = new Set<string>();
  const queue: string[] = [];
  const visit = (file: string) => { if (!seen.has(file)) { seen.add(file); queue.push(file); } };
  for (const file of files) {
    if (bunScope(file) && existsSync(join(root, file))) visit(file);
    for (const user of dependents.get(file) ?? []) visit(user);
    // A fixture or native file can be read by name, e.g. join(fixtures, "source-marks.json").
    if (!bunScope(file) && /\.[a-z]+$/.test(basename(file))) {
      const name = basename(file);
      // Comments and session headers mention rule names throughout the tree.
      // Keep quoted filenames and path suffixes for joined or interpolated paths.
      const needles = file.endsWith(".md") && isAgentRule(file)
        ? ['"', "'", "`"].flatMap(q => [q + name + q, "/" + name + q])
        : [name];
      for (const ts of tsFiles) {
        const source = readFileSync(join(root, ts), "utf8");
        if (needles.some(needle => source.includes(needle))) visit(ts);
      }
    }
  }
  while (queue.length) for (const user of dependents.get(queue.shift()!) ?? []) visit(user);
  const tests = [...seen].filter(file => isBunTest(file) && bunScope(file));
  if (files.some(bunScope)) tests.push(...bunTreeTests.filter(test => !seen.has(test)));
  return tests.sort();
}

// ---------- Swift ----------
const swiftDir = "collector";
const swiftTests = tracked.filter(file => file.startsWith(`${swiftDir}/Tests/`) && file.endsWith(".swift"));
// Test target -> the source targets it can see, from collector/Package.swift.
const swiftTargetDeps: Record<string, string[]> = {
  CollectorTests: ["Collector", "CollectorCore", "AudioStore"],
  AudioWorkerTests: ["ra-audio-worker", "AudioAnalysis", "AudioShadow", "AudioStore", "CollectorCore"],
  AudioStoreTests: ["AudioStore", "CollectorCore"],
  CollectorCoreTests: ["CollectorCore"],
};
const swiftGlobal = (file: string) =>
  /^collector\/(Package\.swift|Package\.resolved|swift\.sh|build\.sh)$/.test(file) || file.startsWith("collector/vendor/");

function declaredNames(file: string): string[] {
  const text = readFileSync(join(root, file), "utf8");
  const names = new Set<string>([basename(file, ".swift")]);
  // Extensions are left out: `extension View` would match every view test.
  for (const match of text.matchAll(/^(?:public |internal |private |fileprivate |final |@MainActor )*(?:struct|class|enum|protocol|actor|typealias|func|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
    if (match[1]!.length >= 4) names.add(match[1]!);
  }
  return [...names];
}

/** Suite types and free @Test functions, which is what `swift test --filter` matches on. */
function swiftTestIds(file: string): string[] {
  const text = readFileSync(join(root, file), "utf8");
  const ids = new Set<string>();
  // @MainActor can precede or follow the test attribute. Arguments can span multiple
  // lines, but a declaration must not consume the following function body.
  const suite = /^(?:@MainActor\s+)?(?:@Suite(?:\([^{}]*?\))?\s+)?(?:@MainActor\s+)?(?:final\s+)?(?:struct|class|enum|actor)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  const test = /^(?:@MainActor\s+)?@Test(?:\([^{}]*?\))?\s+(?:@MainActor\s+)?(?:(?:private|fileprivate)\s+)?func\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  for (const pattern of [suite, test]) {
    for (const match of text.matchAll(pattern)) ids.add(match[1]!);
  }
  return [...ids];
}

function swiftTestsFor(files: string[]): { filter: string[] } | "all" | "build" | null {
  const relevant = files.filter(file => file.startsWith(`${swiftDir}/`) || file.startsWith("schema/fixtures/"));
  if (!relevant.length) return null;
  if (relevant.some(swiftGlobal)) return "all";
  const selected = new Set<string>();
  let build = false;
  for (const file of relevant) {
    if (!existsSync(join(root, file))) continue;
    if (file.startsWith(`${swiftDir}/Tests/`)) { if (file.endsWith(".swift")) selected.add(file); continue; }
    if (file.startsWith("schema/fixtures/")) {
      const name = basename(file);
      for (const test of swiftTests) if (readFileSync(join(root, test), "utf8").includes(name)) selected.add(test);
      continue;
    }
    const source = /^collector\/Sources\/([^/]+)\/.+\.swift$/.exec(file);
    if (!source) {
      // Resources, the share and widget extensions, and scripts: tests that name the file, else a build.
      const hits = swiftTests.filter(test => readFileSync(join(root, test), "utf8").includes(basename(file)));
      for (const test of hits) selected.add(test);
      if (!hits.length) build = true;
      continue;
    }
    const names = declaredNames(file);
    const pattern = new RegExp(`\\b(${names.map(name => name.replace(/[^A-Za-z0-9_]/g, "")).join("|")})\\b`);
    const targets = Object.entries(swiftTargetDeps).filter(([, deps]) => deps.includes(source[1]!)).map(([target]) => target);
    const candidates = swiftTests.filter(test => targets.some(target => test.includes(`/Tests/${target}/`)));
    const hits = candidates.filter(test => pattern.test(readFileSync(join(root, test), "utf8")));
    // No test names anything this file declares: run every target that can see it.
    for (const test of hits.length ? hits : candidates) selected.add(test);
  }
  const ids = [...new Set([...selected].flatMap(swiftTestIds))].sort();
  return ids.length ? { filter: ids } : build ? "build" : null;
}

// ---------- Android ----------
const androidTouched = changed.some(file =>
  (file.startsWith("android/") && !/\.md$/.test(file)) || file.startsWith("schema/fixtures/"));

// ---------- Docs and rules ----------
const rulesTouched = changed.some(isAgentRule);
const docsTouched = changed.some(file => /^(docs\/|README)/.test(file) && file.endsWith(".md"));
const typesTouched = changed.some(bunScope) || changed.some(file => bunGlobal.has(file));

// ---------- Plan ----------
type Step = { label: string; cmd: string[]; cwd?: string; env?: Record<string, string | undefined> };
const steps: Step[] = [];
if (rulesTouched) steps.push({ label: "agent rules", cmd: ["bun", "scripts/check-agent-rules.ts"] });
if (typesTouched) steps.push({ label: "types", cmd: ["bun", "x", "tsc", "--noEmit"] });
const bun = bunTestsFor(changed);
if (bun === "all") {
  steps.push({ label: "bun (all)", cmd: ["bun", "run", "test:all"] });
} else if (bun.length) {
  const parallel = bun.length > 6 ? ["--parallel=6"] : [];
  steps.push({ label: `bun (${bun.length} files)`, cmd: ["bun", "test", ...parallel, "--timeout=20000", ...bun.map(file => `./${file}`)] });
}
if (docsTouched) steps.push({ label: "docs", cmd: ["bun", "scripts/check-i18n-docs.ts", "--strict"] });
const swift = swiftTestsFor(changed);
if (swift === "all") steps.push({ label: "swift (all)", cmd: ["./swift.sh", "test"], cwd: swiftDir });
else if (swift === "build") steps.push({ label: "swift build", cmd: ["./swift.sh", "build"], cwd: swiftDir });
else if (swift) {
  steps.push({ label: `swift (${swift.filter.length} suites/tests)`, cwd: swiftDir,
    cmd: ["./swift.sh", "test", "--filter", `\\.(${swift.filter.join("|")})\\b`] });
}
if (androidTouched) {
  steps.push({ label: "android unit", cwd: "android", cmd: ["./gradlew", "--offline", ":app:testDebugUnitTest"],
    env: { JAVA_TOOL_OPTIONS: undefined, ANDROID_HOME: process.env.ANDROID_HOME ?? `${process.env.HOME}/Library/Android/sdk` } });
}

console.log(`base ${base.slice(0, 10)}, ${changed.length} changed file(s)`);
if (!steps.length) { console.log("nothing to check"); process.exit(0); }
for (const step of steps) {
  const shown = step.cmd.length > 12 ? [...step.cmd.slice(0, 12), `… ${step.cmd.length - 12} more`] : step.cmd;
  console.log(`- ${step.label}: ${step.cwd ? `(cd ${step.cwd}) ` : ""}${shown.join(" ")}`);
}
if (!run) process.exit(0);

const failed: string[] = [];
for (const step of steps) {
  console.log(`\n== ${step.label}`);
  const env = { ...process.env };
  for (const [key, value] of Object.entries(step.env ?? {})) value === undefined ? delete env[key] : env[key] = value;
  const started = performance.now();
  const result = Bun.spawnSync(step.cmd, { cwd: join(root, step.cwd ?? ""), env, stdout: "inherit", stderr: "inherit" });
  const seconds = ((performance.now() - started) / 1000).toFixed(0);
  console.log(`== ${step.label}: ${result.exitCode === 0 ? "passed" : "FAILED"} in ${seconds}s`);
  if (result.exitCode !== 0) failed.push(step.label);
}
if (failed.length) { console.log(`\nfailed: ${failed.join(", ")}`); process.exit(1); }
console.log("\nall passed");
