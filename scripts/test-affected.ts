// Pick the checks affected by a change. See AGENTS.md for when to run the full suite.
//
//   bun scripts/test-affected.ts                 print the plan for this branch and the working tree
//   bun scripts/test-affected.ts --run           run it
//   bun scripts/test-affected.ts --base <ref>    compare against <ref> instead of the merge base with main
//
// Bun tests follow the import graph; Swift tests follow the declared names of each changed file;
// Android scopes presentation and unit-test edits. Unknown and sensitive changes keep the full suite.
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeRoot } from "./runtime-imports.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const run = args.includes("--run");
const baseArg = args.includes("--base") ? args[args.indexOf("--base") + 1] : undefined;

function git(...argv: string[]): string {
  const result = Bun.spawnSync(["git", ...argv], { cwd: root, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${argv.join(" ")}: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}
const paths = (...args: string[]) => git(...args, "-z").split("\0").filter(Boolean);

const base = baseArg ?? git("merge-base", "HEAD", "main").trim();
// Symlinked build inputs in a worktree (scripts/worktree-links.sh) are not changes.
const isChange = (file: string) => file.startsWith("ios/") || !existsSync(join(root, file)) || lstatSync(join(root, file)).isFile();
const changed = [...new Set([
  ...paths("diff", "--name-only", "--no-renames", `${base}...HEAD`),
  ...paths("diff", "--name-only", "--no-renames", "HEAD"),
  ...paths("ls-files", "--others", "--exclude-standard"),
])].filter(isChange).sort();
const listed = paths("ls-files", "--cached", "--others", "--exclude-standard");
const tracked = listed.filter(file => existsSync(join(root, file)));
const isAgentRule = (file: string) =>
  file === "AGENTS.md" || file.startsWith("docs/rules/") || file.startsWith(".claude/rules/");

// ---------- Bun ----------
// Frozen areas stay out of verify, so they stay out of here too.
const frozen = /^(web|experiments)\//;
const windowsConfig = (file: string) => file === "scripts/windows-test-setup.ts" || file === "scripts/nsh-sdk.ts" ||
  /^windows\/(?:App\.tsx|nsh\.json|scripts\/(?:nsh|test)\.ts|package\.json|bun\.lock|bunfig\.toml|tsconfig.*\.json)$/.test(file);
const mobileUI = (file: string) => file.startsWith("packages/tacit-ui/mobile/");
const sharedUI = (file: string) => file.startsWith("packages/tacit-ui/") && !mobileUI(file);
const mobileRuntime = (file: string) => file.startsWith("native/nsh-mobile/") || file === "scripts/mobile-runtime.ts";
const mobileBuild = (file: string) => mobileUI(file) || mobileRuntime(file) || file === "scripts/mobile-ui.ts" || file === "scripts/mobile-style.ts" ||
  file === "scripts/nsh-sdk.ts" || file === "packages/record/agent-tools.ts" ||
  file === "android/app/src/main/assets/licenses/phosphor/LICENSE.txt" ||
  /^android\/app\/src\/main\/res\/drawable\/src_(chat_circle_dots|device_mobile|terminal_window)\.xml$/.test(file) ||
  file.startsWith("packages/tacit-ui/theme/") || /^windows\/src\/assets\/(sources|logos)\//.test(file);
const windowsUI = (file: string) => windowsConfig(file) || sharedUI(file) || /^windows\/(?:src|tests)\//.test(file);
// Desktop readers share NSH content, but have separate host entrypoints.
const macDesktopUI = (file: string) => sharedUI(file) || file === "windows/Mac.tsx" ||
  file.startsWith("collector/NSH/") || file.startsWith("collector/Sources/CTacitNSH/") ||
  (file.startsWith("windows/src/") && !file.includes(".test.")) || windowsConfig(file);
const typeScript = /\.[cm]?[jt]sx?$/;
const bunScope = (file: string) => typeScript.test(file) && !frozen.test(file) && !file.includes("node_modules/");
const tsFiles = tracked.filter(bunScope);
const isBunTest = (file: string) => /\.test\.[cm]?[jt]sx?$/.test(file);
// Changing any of these can change every test's behaviour.
const bunGlobal = new Set(["package.json", "bun.lock", "tsconfig.json", "bunfig.toml"]);
// Mirror architecture.test.ts, including the Android import boundary.
function affectsArchitecture(file: string): boolean {
  return (!frozen.test(file) && !!runtimeRoot(file) && /\.[cm]?[jt]sx?$/.test(file)) ||
    /^android\/app\/src\/main\/java\/top\/jinso\/tacit\/(audio|data)\/.*\.kt$/.test(file);
}

/** Type-only declarations are erased and checked by tsc. Keep runtime imports and file reads,
 * even when the same path is also imported as a type. */
function references(file: string, text: string, changedPaths: ReadonlySet<string>): string[] {
  const runtime = text.replace(/^(?:import|export)\s+type\s+(?:\{[^{};]*\}|\*\s+as\s+\w+|\w+)\s+from\s*["'][^"'\n]+["']/gm, "");
  const found = new Set<string>();
  for (const match of runtime.matchAll(/["'`]((?:\.\.?\/[^"'`\s${}]+)|(?:[^"'`\s${}]+\.(?:[cm]?[jt]sx?|json|jsonl|sql|md|txt|swift|kt|sh|py)))["'`]/g)) {
    const spec = match[1]!;
    const known = (path: string) => changedPaths.has(path) || existsSync(join(root, path));
    for (const candidate of [posix.join(posix.dirname(file), spec), spec.replace(/^\.?\//, "")]) {
      const path = posix.normalize(candidate);
      if (path.startsWith("..")) continue;
      if (posix.extname(path)) {
        if (known(path)) found.add(path);
      } else if (spec.startsWith(".")) {
        for (const extension of [".ts", ".tsx", ".js", ".jsx", ".mjs"]) {
          for (const target of [path + extension, path + "/index" + extension]) if (known(target)) found.add(target);
        }
      }
    }
  }
  return [...found];
}

function bunTestsFor(files: string[]): string[] | "all" {
  if (files.some(file => bunGlobal.has(file))) return "all";
  const changedPaths = new Set(files);
  const dependents = new Map<string, Set<string>>();
  const seen = new Set<string>();
  const queue: string[] = [];
  const visit = (file: string) => { if (!seen.has(file)) { seen.add(file); queue.push(file); } };
  // Read each source once, even when a change includes dozens of native files or fixtures.
  const needles = files.flatMap(file => {
    const name = basename(file);
    // Even excluded TypeScript has a real path. A basename like api.ts is not a dependency.
    if (typeScript.test(file) || !/\.[a-z]+$/.test(name)) return [];
    // Ignore casual mentions of rules in comments and session examples.
    return file.endsWith(".md") && isAgentRule(file)
      ? ['"', "'", "`"].flatMap(q => [q + name + q, "/" + name + q])
      : [name];
  });
  for (const ts of tsFiles) {
    // This suite builds a throwaway repository. Only these two scripts are
    // copied from the checkout. All other paths are fixtures or expected commands.
    if (ts === "scripts/test-affected.test.ts") {
      if (changedPaths.has("scripts/test-affected.ts") || changedPaths.has("scripts/runtime-imports.ts")) visit(ts);
      continue;
    }
    // Windows modules cite the matching Swift source in standalone comments.
    // Keep trailing code, including real reads on the same line as a comment.
    let source = readFileSync(join(root, ts), "utf8");
    if (ts.startsWith("windows/src/") && source.includes(".swift")) {
      source = source.replace(/^[ \t]*(?:\/\/.*|\/\*\*(?:(?!\*\/).)*\*\/[ \t]*)$/gm, "");
    }
    if (needles.some(needle => source.includes(needle))) visit(ts);
    for (const target of references(ts, source, changedPaths)) {
      if (!dependents.has(target)) dependents.set(target, new Set());
      dependents.get(target)!.add(ts);
    }
  }
  for (const file of files) {
    if (bunScope(file) && existsSync(join(root, file))) visit(file);
    for (const user of dependents.get(file) ?? []) visit(user);
  }
  while (queue.length) for (const user of dependents.get(queue.shift()!) ?? []) visit(user);
  // A tree-wide check isn't itself a modified input to the planner's own tests.
  if (files.some(affectsArchitecture)) seen.add("scripts/architecture.test.ts");
  return [...seen].filter(file => isBunTest(file) && bunScope(file)).sort();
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

function previousSwiftSource(file: string): string {
  for (const ref of new Set(["HEAD", base])) {
    const result = Bun.spawnSync(["git", "show", `${ref}:${file}`], { cwd: root, stderr: "pipe" });
    if (result.exitCode === 0) return result.stdout.toString();
  }
  return "";
}

function declaredNames(file: string, text: string): string[] {
  const names = new Set<string>([basename(file, ".swift")]);
  // Extensions are left out: `extension View` would match every view test.
  for (const match of text.matchAll(/^(?:public |internal |private |fileprivate |final |@MainActor )*(?:struct|class|enum|protocol|actor|typealias|func|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
    if (match[1]!.length >= 4) names.add(match[1]!);
  }
  return [...names];
}

/** Suite types and free @Test functions, which is what `swift test --filter` matches on. */
function swiftTestIds(text: string): string[] {
  const ids = new Set<string>();
  // @MainActor can precede or follow the test attribute. Arguments can span multiple
  // lines, but a declaration must not consume the following function body.
  const suite = /^(?:@MainActor\s+)?(?:@Suite(?:\([^{}]*?\))?\s+(?:@MainActor\s+)?(?:(?:private|fileprivate)\s+)?)?(?:final\s+)?(?:struct|class|enum|actor)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  const test = /^(?:@MainActor\s+)?@Test(?:\([^{}]*?\))?\s+(?:@MainActor\s+)?(?:(?:private|fileprivate)\s+)?func\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  for (const pattern of [suite, test]) {
    for (const match of text.matchAll(pattern)) ids.add(match[1]!);
  }
  return [...ids];
}

function swiftTestsFor(files: string[]): { filter: string[] } | "all" | "build" | null {
  const relevant = files.filter(file => file.startsWith(`${swiftDir}/`) || file.startsWith("schema/fixtures/"));
  const desktop = files.some(macDesktopUI);
  if (!relevant.length && !desktop) return null;
  if (relevant.some(swiftGlobal)) return "all";
  // Several changed sources can select the same target. Read each test at most once.
  const contents = new Map<string, string>();
  function testSource(file: string) {
    if (!contents.has(file)) contents.set(file, readFileSync(join(root, file), "utf8"));
    return contents.get(file)!;
  }
  const selected = new Set<string>();
  if (desktop) {
    for (const test of swiftTests) {
      if (/\/(MacReaderTests|TacitCommandTests|MediaRenderingTests)\.swift$/.test(test)) selected.add(test);
    }
  }
  let build = desktop;
  for (const file of relevant) {
    const exists = existsSync(join(root, file));
    if (file.startsWith(`${swiftDir}/Tests/`)) {
      if (file.endsWith(".swift")) {
        if (exists) selected.add(file);
        else build = true;
      }
      continue;
    }
    if (file.startsWith("schema/fixtures/")) {
      const name = basename(file);
      for (const test of swiftTests) if (testSource(test).includes(name)) selected.add(test);
      continue;
    }
    const source = /^collector\/Sources\/([^/]+)\/.+\.swift$/.exec(file);
    if (!source) {
      // Resources, the share and widget extensions, and scripts: tests that name the file, else a build.
      const hits = swiftTests.filter(test => testSource(test).includes(basename(file)));
      for (const test of hits) selected.add(test);
      if (!hits.length) build = true;
      continue;
    }
    if (!exists) build = true;
    const text = exists ? readFileSync(join(root, file), "utf8") : previousSwiftSource(file);
    const names = declaredNames(file, text);
    const pattern = new RegExp(`\\b(${names.map(name => name.replace(/[^A-Za-z0-9_]/g, "")).join("|")})\\b`);
    const targets = Object.entries(swiftTargetDeps).filter(([, deps]) => deps.includes(source[1]!)).map(([target]) => target);
    const candidates = swiftTests.filter(test => targets.some(target => test.includes(`/Tests/${target}/`)));
    const hits = candidates.filter(test => pattern.test(testSource(test)));
    // No test names anything this file declares: run every target that can see it.
    for (const test of hits.length ? hits : candidates) selected.add(test);
  }
  const ids = [...new Set([...selected].flatMap(file => swiftTestIds(testSource(file))))].sort();
  return ids.length ? { filter: ids } : build ? "build" : null;
}

// ---------- iPhone and Apple Watch ----------
const watchSource = /^ios\/(?:Watch(?:App|Shared|Experience|Tests)\/|WatchInfo\.plist$|Tacit\.xcodeproj\/|(?:Tacit|Tests)\/Watch)/;
function affectsWatch(file: string) {
  return watchSource.test(file) && !file.endsWith(".md");
}
function affectsPhone(files: string[]) {
  if (files.some(file => /^ios\/(Tacit\/|Tests\/|Tacit\.xcodeproj\/|Info\.plist$|prepare\.sh$)/.test(file))) return true;
  const project = join(root, "ios/Tacit.xcodeproj/project.pbxproj");
  if (!files.length || !existsSync(project)) return false;
  const sources = readFileSync(project, "utf8");
  if (files.some(file => sources.includes('"../' + file + '"'))) return true;
  // Git can check out a link as a plain file on Windows. Use its index
  // mode and read the target path even when the shared fixture is gone.
  return git("ls-files", "--stage", "-z", "--", "ios").split("\0").some(entry => {
    if (!entry.startsWith("120000 ")) return false;
    const file = entry.slice(entry.indexOf("\t") + 1);
    const path = join(root, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    const target = stat?.isSymbolicLink() ? readlinkSync(path) : stat?.isFile() ? readFileSync(path, "utf8") : "";
    return !!target && files.includes(posix.join(posix.dirname(file), target));
  });
}

// ---------- Android ----------
const unitSource = /^android\/app\/src\/(?:test\/java|debug\/unitTest)\/.*\.(?:kt|java)$/;
const deviceSource = "android/app/src/androidTest/";
const uiSource = "android/app/src/main/java/top/jinso/tacit/ui/";

function unitClass(text: string): string | undefined {
  // Only select a class in isolation if the file doesn't also provide shared test helpers.
  const pkg = /^package\s+([\w.]+)/m.exec(text)?.[1];
  const declarations = [...text.matchAll(/^(?!private\b)(?:\w+[ \t]+)*?(class|interface|object|fun|val|var|typealias)\b(?:\s+(\w+))?/gm)];
  const [, kind, name] = declarations[0] ?? [];
  if (pkg && declarations.length === 1 && kind === "class" && name?.endsWith("Test") && text.includes("@Test")) {
    return `${pkg}.${name}`;
  }
}

function androidTestsFor(files: string[]): string[] | "all" | null {
  // JVM tests read shared inputs directly from disk. Use the Gradle input declarations
  // rather than keeping another list of filenames here.
  const build = join(root, "android/app/build.gradle.kts");
  const gradle = existsSync(build) ? readFileSync(build, "utf8") : "";
  const selected = new Set<string>();
  const inputs = new Set<string>();
  let ui = false;
  for (const file of files) {
    if (file.startsWith("schema/fixtures/")) return "all";
    if (!file.startsWith("android/")) {
      if (gradle.includes(`"../../${file}"`)) inputs.add(file);
      continue;
    }
    if (file.endsWith(".md") || file.startsWith(deviceSource)) continue;
    if (!existsSync(join(root, file))) return "all";
    if (unitSource.test(file)) {
      const name = unitClass(readFileSync(join(root, file), "utf8"));
      if (!name) return "all";
      selected.add(name);
      continue;
    }
    if (!file.startsWith(uiSource) || !file.endsWith(".kt") ||
      /audio|recording|call|delet|archive|permission|sync|shared|storage|freeSpace|onboarding|macConnection|invite/i.test(file)) return "all";
    const source = readFileSync(join(root, file), "utf8");
    // A screen can also coordinate storage or sync. Limit the shortcut to presentation code.
    if (!/^package top\.jinso\.tacit\.ui$/m.test(source) || /\btop\.jinso\.tacit\.(?!ui\b|i18n\b|R\b)/.test(source)) return "all";
    ui = true;
  }
  if (ui || inputs.size) {
    // The UI package shares helpers. Include other packages (also debug-only tests)
    // that import UI code, not just the file with a matching name.
    const unmatched = new Set(inputs);
    let matchedUi = false;
    for (const file of tracked.filter(file => unitSource.test(file))) {
      const text = readFileSync(join(root, file), "utf8");
      const usesUi = ui && /\btop\.jinso\.tacit\.ui\b/.test(text);
      const usesInputs = [...inputs].filter(input => text.includes(input));
      if (!usesUi && !usesInputs.length) continue;
      const name = unitClass(text);
      if (!name) return "all";
      selected.add(name);
      if (usesUi) matchedUi = true;
      for (const input of usesInputs) unmatched.delete(input);
    }
    if (unmatched.size || (ui && !matchedUi)) return "all";
  }
  return selected.size ? [...selected].sort() : null;
}

// ---------- Docs and rules ----------
const rulesTouched = changed.some(isAgentRule);
const docsTouched = changed.some(file => /^(docs\/|README)/.test(file) && file.endsWith(".md"));
const typesTouched = changed.some(bunScope) || changed.some(file => bunGlobal.has(file));

// ---------- Plan ----------
type Step = { label: string; cmd: string[]; cwd?: string; env?: Record<string, string | undefined> };
const steps: Step[] = [];
if (rulesTouched) steps.push({ label: "agent rules", cmd: ["bun", "scripts/check-agent-rules.ts"] });
if (typesTouched) steps.push({ label: "types", cmd: ["bun", "x", "tsc", "--noEmit"] });
if (changed.some(mobileBuild)) {
  steps.push({ label: "mobile NSH bundle", cmd: ["bun", "scripts/mobile-ui.ts", "check"] });
}
const bun = bunTestsFor(changed);
if (changed.some(windowsUI) || bun === "all" || bun.some(file => file.startsWith("windows/"))) {
  steps.push({ label: "Windows UI types", cmd: ["bun", "run", "--cwd", "windows", "typecheck"] });
}
const nativeWindows = changed.some(file => file.startsWith("windows/src-tauri/"));
if (nativeWindows && process.platform === "win32") {
  steps.push({ label: "Windows frontend assets", cmd: ["bun", "run", "--cwd", "windows", "build"] });
  steps.push({ label: "Windows Rust", cmd: ["cargo", "test", "--locked", "--lib"], cwd: "windows/src-tauri" });
}
const windowsNotice = nativeWindows && process.platform !== "win32";
const allWindows = bun === "all" || changed.some(windowsConfig);
if (bun === "all") {
  steps.push({ label: "bun (all)", cmd: ["bun", "run", "test:all"] });
} else if (bun.length) {
  const desktop = bun.filter(file => file.startsWith("windows/src/"));
  const nsh = bun.filter(file => file.startsWith("windows/tests/"));
  const core = bun.filter(file => !file.startsWith("windows/"));
  if (core.length) {
    // Use the same slowest-first schedule as test:all when files share workers.
    const parallel = core.length > 6 ? ["--parallel=6", "--timings=scripts/test-timings.json"] : [];
    steps.push({ label: `bun (${core.length} files)`, cmd: ["bun", "test", ...parallel, "--timeout=20000", ...core.map(file => `./${file}`)] });
  }
  if (!allWindows && desktop.length) {
    steps.push({ label: `Windows UI (${desktop.length} files)`, cwd: "windows",
      cmd: ["bun", "test", "--parallel=6", ...desktop.map(file => "./" + file.slice("windows/".length))] });
  }
  if (!allWindows && nsh.length) {
    steps.push({ label: `Windows NSH (${nsh.length} files)`, cwd: "windows",
      cmd: ["bun", "scripts/nsh.ts", "test", ...nsh.map(file => "./" + file.slice("windows/".length))] });
  }
}
if (allWindows) {
  steps.push({ label: "Windows UI (all)", cwd: "windows", cmd: ["bun", "run", "test"] });
}
if (changed.some(file => /^(?:collector\/(?:Sources\/Collector|Tests)|windows|schema\/fixtures|hub\/src\/devices|scripts\/windows-parity)[/.]/.test(file))) {
  steps.push({ label: "Windows parity", cmd: ["bun", "scripts/windows-parity.ts", "--check"] });
}
if (docsTouched) steps.push({ label: "docs", cmd: ["bun", "scripts/check-i18n-docs.ts", "--strict"] });
const macOnly = changed.some(macDesktopUI) && !changed.some(file => file.startsWith("collector/") || file.startsWith("schema/fixtures/"));
const swift = macOnly && process.platform !== "darwin" ? null : swiftTestsFor(changed);
if (swift === "all") steps.push({ label: "swift (all)", cmd: ["./swift.sh", "test"], cwd: swiftDir });
else if (swift === "build") steps.push({ label: "swift build", cmd: ["./swift.sh", "build"], cwd: swiftDir });
else if (swift) {
  steps.push({ label: `swift (${swift.filter.length} suites/tests)`, cwd: swiftDir,
    cmd: ["./swift.sh", "test", "--filter", `\\.(${swift.filter.join("|")})\\b`] });
}
const watch = changed.some(affectsWatch);
const ios = watch || affectsPhone(changed) || changed.some(mobileRuntime);
if (process.platform === "darwin" && (watch || changed.some(file => /^ios\/(?:test_verify_release|verify-release)\.py$/.test(file)))) {
  steps.push({ label: "iOS and watchOS archive checks", cmd: ["python3", "-B", "ios/test_verify_release.py"] });
}
if (ios && process.platform === "darwin") {
  steps.push({ label: "iOS NSH runtime", cmd: ["bun", "scripts/mobile-ui.ts", "ios", "ios/.build/nsh", "iphonesimulator"] });
  steps.push({ label: "iOS (compile tests only)", cmd: ["xcodebuild", "-project", "ios/Tacit.xcodeproj", "-scheme", "Tacit",
    "-derivedDataPath", "ios/.build/Xcode", "-destination", "generic/platform=iOS Simulator", "CODE_SIGNING_ALLOWED=NO", "build-for-testing"] });
}
if (watch && process.platform === "darwin") {
  steps.push({ label: "watchOS (compile tests only)", cmd: ["xcodebuild", "-project", "ios/Tacit.xcodeproj", "-scheme", "Tacit Watch",
    "-derivedDataPath", "ios/.build/WatchXcode", "-destination", "generic/platform=watchOS Simulator", "CODE_SIGNING_ALLOWED=NO", "build-for-testing"] });
}
const android = changed.some(mobileRuntime) ? "all" : androidTestsFor(changed);
const deviceTests = changed.filter(file => file.startsWith(deviceSource) && !file.endsWith(".md"));
if (android || deviceTests.length) {
  const tasks = ["./gradlew", "--offline"];
  const labels: string[] = [];
  if (android) {
    tasks.push(":app:testDebugUnitTest");
    if (android !== "all") tasks.push(...android.flatMap(name => ["--tests", name]));
    labels.push(android === "all" ? "unit (all)" : `unit (${android.length} ${android.length === 1 ? "class" : "classes"})`);
  }
  if (deviceTests.length) {
    const kotlinOnly = deviceTests.every(file => file.endsWith(".kt"));
    tasks.push(kotlinOnly ? ":app:compileDebugAndroidTestKotlin" : ":app:assembleDebugAndroidTest");
    labels.push(kotlinOnly ? "device test compile only" : "device test build only");
  }
  steps.push({ label: "android " + labels.join(" + "), cwd: "android", cmd: tasks,
    env: { JAVA_TOOL_OPTIONS: undefined, ANDROID_HOME: process.env.ANDROID_HOME ?? `${process.env.HOME}/Library/Android/sdk` } });
}

console.log(`base ${base.slice(0, 10)}, ${changed.length} changed file(s)`);
if (macOnly && process.platform !== "darwin") console.log("- Mac NSH (on macOS): cd collector && ./swift.sh test --filter 'MacReaderTests|TacitCommandTests|MediaRenderingTests'");
if (windowsNotice) console.log("- Windows Rust (run on Windows from the repository root): bun run --cwd windows build && cargo test --manifest-path windows/src-tauri/Cargo.toml --locked --lib");
if (ios) console.log("- iOS simulator tests (separate, on macOS): see ios/README.md for preparation and test commands.");
if (watch) console.log("- watchOS simulator tests (separate, on macOS): use the Tacit Watch scheme. Check file transfers on a real pair.");
if (!steps.length) {
  if (!windowsNotice && !ios) console.log("nothing to check");
  process.exit(0);
}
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
