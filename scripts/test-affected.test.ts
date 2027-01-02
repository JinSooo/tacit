import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

function planFor(changed: Record<string, string | null>, existing: Record<string, string> = {}, commitChanges = false,
  links: Record<string, string> = {}, plainLinks = false) {
  const home = mkdtempSync(join(tmpdir(), "tacit-affected-"));
  const cwd = join(home, "repo");
  const run = (...cmd: string[]) => {
    const result = Bun.spawnSync(cmd, { cwd, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  function write(files: Record<string, string | null>) {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) {
        rmSync(join(cwd, path));
        continue;
      }
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
  }
  function commit(message: string) {
    run("git", "add", "-A");
    run("git", "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", message);
  }
  try {
    mkdirSync(join(cwd, "scripts"), { recursive: true });
    const script = "scripts/test-affected.ts";
    for (const file of ["test-affected.ts", "runtime-imports.ts"]) {
      copyFileSync(join(import.meta.dir, file), join(cwd, "scripts", file));
    }
    write(existing);
    for (const [path, target] of Object.entries(links)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      symlinkSync(target, join(cwd, path));
    }
    run("git", "init", "-q", "-b", "main");
    commit("Fixture");
    if (plainLinks) {
      run("git", "config", "core.symlinks", "false");
      for (const path of Object.keys(links)) {
        rmSync(join(cwd, path));
        run("git", "checkout-index", "--", path);
        expect(readFileSync(join(cwd, path), "utf8")).toBe(links[path]);
      }
    }
    if (commitChanges) run("git", "switch", "-qc", "change");
    write(changed);
    if (commitChanges) commit("Change");
    return run(process.execPath, script);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("选测器只从仓库复制两个脚本，期望命令里的文档检查脚本不算它的输入", () => {
  const name = "scripts/test-affected.test.ts";
  const files = { [name]: 'expect(plan).toContain("scripts/check-i18n-docs.ts");' };
  expect(planFor({ "scripts/check-i18n-docs.ts": "" }, files)).not.toContain(name);
  for (const script of ["test-affected.ts", "runtime-imports.ts"]) {
    const text = readFileSync(join(import.meta.dir, script), "utf8");
    expect(planFor({ ["scripts/" + script]: text + "\n" }, files)).toContain(name);
  }
});

test("规则和冻结区改动只选实际读取方，跳过注释、会话样例和其他目录的同名源码", () => {
  const plan = planFor({ "AGENTS.md": "# Rules", "docs/rules/example.md": "# Example", "web/src/sample.ts": "" }, {
    "sample.ts": "export {};",
    "shared.ts": '// See docs/rules/example.md\nimport "./sample.ts";\nexport const header = "# AGENTS.md instructions";',
    "unrelated.test.ts": 'import "./shared.ts";',
    "root.test.ts": 'Bun.file("AGENTS.md").text();',
    "topic.test.ts": 'import { join } from "node:path"; Bun.file(join("docs/rules", "example.md")).text();',
    "direct.test.ts": 'Bun.file("web/src/sample.ts").text();',
  });
  expect(plan).toContain("scripts/check-agent-rules.ts");
  expect(plan).toContain("scripts/check-i18n-docs.ts");
  expect(plan).toContain("root.test.ts");
  expect(plan).toContain("topic.test.ts");
  expect(plan).toContain("direct.test.ts");
  expect(plan).not.toContain("unrelated.test.ts");
  expect(plan).not.toContain("architecture.test.ts");
});

test("Windows 文案注释提到 Mac 源码不触发整批测试，真正读取该文件仍选中", () => {
  const file = "collector/Sources/CollectorCore/Words.swift";
  const plan = planFor({ [file]: "enum Words {}" }, {
    "windows/src/words.ts": '/** Matches the Mac labels (`Words.swift`). */\nexport const word = "星";',
    "windows/src/view.test.ts": 'import "./words";',
    "windows/src/icon.ts": '// See "collector/Sources/CollectorCore/Words.swift"\nexport const icon = "star";',
    "windows/src/icon.test.ts": 'import "./icon";',
    "windows/src/direct.test.ts": '/* note */ Bun.file("../../collector/Sources/CollectorCore/Words.swift").text();',
    "labels.test.ts": 'Bun.file(join("collector", "Sources", "CollectorCore", "Words.swift")).text();',
  });
  expect(plan).not.toContain("view.test.ts");
  expect(plan).not.toContain("icon.test.ts");
  expect(plan).toContain("direct.test.ts");
  expect(plan).toContain("labels.test.ts");
});

test("类型引用交给 tsc，同一路径的运行时读取和间接导入仍要测", () => {
  const plan = planFor({ "hub/src/item.ts": "export type Item = string; export const value = 1;" }, {
    "alias.ts": 'export type { Item } from "./hub/src/item.ts";',
    "types.test.ts": 'import type { Item } from "./alias.ts";',
    "read.test.ts": 'import type { Item } from "./hub/src/item.ts";\nBun.file("hub/src/item.ts").text();',
    "load.ts": 'export const load = () => import("./hub/src/item.ts");',
    "load.test.ts": 'import "./load.ts";',
  });
  expect(plan).toContain("tsc --noEmit");
  expect(plan).not.toContain("types.test.ts");
  expect(plan).toContain("read.test.ts");
  expect(plan).toContain("load.test.ts");
});

test("删除 TypeScript 源码仍选到运行时引用方，并跳过同名文件和类型引用", () => {
  const plan = planFor({ "hub/src/item.ts": null, "deleted.test.ts": null }, {
    "hub/src/item.ts": "export const value = 1;",
    "item.ts": "export const value = 2;",
    "read.ts": 'export const read = () => import("./hub/src/item.ts");',
    "runtime.test.ts": 'import "./read.ts";',
    "types.test.ts": 'import type { value } from "./hub/src/item.ts";',
    "unrelated.test.ts": 'import "./item.ts";',
    "deleted.test.ts": 'import "./hub/src/item.ts";',
  });
  expect(plan).toContain("tsc --noEmit");
  expect(plan).toContain("runtime.test.ts");
  expect(plan).not.toMatch(/types\.test\.ts|unrelated\.test\.ts|deleted\.test\.ts/);
});

const android = "android/app/src";
const app = `${android}/main/java/top/jinso/tacit`;
const unit = `${android}/test/java/top/jinso/tacit`;
const suite = (pkg: string, name: string, imports = "", body = "") =>
  `package top.jinso.tacit.${pkg}\n${imports}\nclass ${name}Test { @Test fun check() { ${body} } }`;

test("Android 界面改动包含跨包、调试版和间接使用界面助手的测试", () => {
  const plan = planFor({ [`${app}/ui/Row.kt`]: "package top.jinso.tacit.ui\nfun title() = 1" }, {
    [`${unit}/ui/ListTest.kt`]: suite("ui", "List"),
    [`${unit}/search/SearchTest.kt`]: suite("search", "Search", "import top.jinso.tacit.ui.title"),
    [`${android}/debug/unitTest/DemoTest.kt`]: suite("demo", "Demo", "import top.jinso.tacit.ui.*"),
    [`${unit}/audio/StreamTest.kt`]: suite("audio", "Stream"),
  });
  for (const target of ["ui.ListTest", "search.SearchTest", "demo.DemoTest"]) {
    expect(plan).toContain("--tests top.jinso.tacit." + target);
  }
  expect(plan).not.toContain("StreamTest");
});

test("高风险改动、共享测试助手和共享样例不能被单个测试过滤器遮住", () => {
  for (const [file, source] of Object.entries({
    [`${app}/audio/Input.kt`]: "",
    [`${app}/ui/DeleteEntry.kt`]: "package top.jinso.tacit.ui",
    [`${app}/ui/Row.kt`]: "package top.jinso.tacit.ui\nimport top.jinso.tacit.data.Vault",
    [`${unit}/SharedTest.kt`]: suite("sync", "Shared") + "\ninternal const val TIMEOUT = 5",
    "schema/fixtures/example.json": "{}",
  })) {
    const plan = planFor({ [`${unit}/ui/EditTest.kt`]: suite("ui", "Edit"), [file]: source });
    expect(plan, file).toContain(":app:testDebugUnitTest");
    expect(plan, file).not.toContain("--tests");
    if (file.includes("/audio/")) expect(plan).toContain("scripts/architecture.test.ts");
  }
}, 30_000);

test("Gradle 在应用目录外声明的文件变化也会选中所有直接读取它的测试", () => {
  const input = "packages/data/example.tsv";
  const plan = planFor({ [input]: "a\tb" }, {
    "android/app/build.gradle.kts": `inputs.files("../../${input}")`,
    [`${unit}/OneTest.kt`]: suite("audio", "One", "", `File("../../${input}").readLines()`),
    [`${unit}/TwoTest.kt`]: suite("summary", "Two", "", `File("../../${input}").readText()`),
  });
  expect(plan).toContain("--tests top.jinso.tacit.audio.OneTest");
  expect(plan).toContain("--tests top.jinso.tacit.summary.TwoTest");
});

test("设备测试只编译，单独改一份单测时只跑对应类", () => {
  const plan = planFor({ [`${android}/androidTest/java/SmokeTest.kt`]: suite("ui", "Smoke") });
  expect(plan).toContain(":app:compileDebugAndroidTestKotlin");
  expect(plan).not.toMatch(/connected|testDebugUnitTest/);
  const local = planFor({ [`${unit}/ui/RowTest.kt`]: suite("ui", "Row") });
  expect(local).toContain("--tests top.jinso.tacit.ui.RowTest");
});

test("Swift 选测包含两种注解顺序、同一行的套件和跨行参数，不选普通函数", () => {
  const plan = planFor({
    "collector/Tests/CollectorTests/EditTests.swift": `
@MainActor @Test func keepNoteDraft() {}
@Test @MainActor private func preserveInput() {}
@Suite(.serialized) struct PageCacheTests {}
@Suite(.serialized)
private struct BackoffTests {
  @Test func retriesAfterDelay() {}
}
private struct UnrelatedSupport {}
@MainActor @Suite struct HistoryDetailTests {}
@Suite @MainActor struct ConfirmationTests {}
@Test(arguments: ["history",
                  "search"])
func verifyReply(kind: String) {}
@MainActor func unrelatedHelper() {}
`,
  }, { "collector/Tests/CollectorTests/Other.swift": "@Test func unrelatedCase() {}" });
  for (const name of ["keepNoteDraft", "preserveInput", "PageCacheTests", "HistoryDetailTests", "ConfirmationTests", "verifyReply"]) {
    expect(plan, name).toContain(name);
  }
  expect(plan).toContain("bun scripts/windows-parity.ts --check");
  expect(plan).not.toContain("unrelatedHelper");
  expect(plan).toContain("BackoffTests");
  expect(plan).not.toContain("UnrelatedSupport");
  expect(plan).not.toContain("unrelatedCase");
});

test("删除 Swift 源码用删除前的声明选测，未找到引用时按模块选测", () => {
  const file = "collector/Sources/CollectorCore/Draft.swift";
  const reference = "collector/Tests/CollectorCoreTests/KeepTests.swift";
  const sameTarget = "collector/Tests/CollectorCoreTests/OtherTests.swift";
  const otherTarget = "collector/Tests/UnknownTests/UnrelatedTests.swift";
  const existing = {
    [file]: "struct SavedDraft {}",
    [reference]: "@Test func keepsDraft() { _ = SavedDraft() }",
    [sameTarget]: "@Test func keepsOtherDraft() {}",
    [otherTarget]: "@Test func unrelatedCase() { _ = SavedDraft() }",
  };
  for (const committed of [false, true]) {
    const plan = planFor({ [file]: null }, existing, committed);
    expect(plan).toContain("./swift.sh test --filter");
    expect(plan).toContain("keepsDraft");
    expect(plan).not.toMatch(/keepsOtherDraft|unrelatedCase/);
  }
  const fallback = planFor({ [file]: null }, { ...existing, [reference]: "@Test func keepsDraft() {}" });
  expect(fallback).toContain("keepsDraft|keepsOtherDraft");
  expect(fallback).not.toContain("unrelatedCase");
});

test("删除 Swift 源码没有剩余测试可选时跑构建，删除测试也跑构建", () => {
  for (const file of ["collector/Sources/CollectorCore/Draft.swift", "collector/Tests/CollectorCoreTests/DraftTests.swift"]) {
    const plan = planFor({ [file]: null }, { [file]: "@Test func removedCase() {}" });
    expect(plan, file).toContain("./swift.sh build");
    expect(plan).not.toContain("removedCase");
  }
});

test("删除共享样例仍选中读取它的 Swift 和 Bun 测试", () => {
  const file = "schema/fixtures/draft.json";
  const plan = planFor({ [file]: null }, {
    [file]: "{}",
    "collector/Tests/CollectorCoreTests/DraftTests.swift": '@Test func readsDraft() { _ = "draft.json" }',
    "draft.test.ts": 'Bun.file("schema/fixtures/draft.json").json();',
  });
  expect(plan).toContain("readsDraft");
  expect(plan).toContain("draft.test.ts");
  expect(plan).toContain(":app:testDebugUnitTest");
});

test("Windows NSH tests follow the entry opened by the test and run on the NSH engine", () => {
  const existing = {
    "windows/src/Row.tsx": "export const title = 'seed';",
    "windows/src/title.test.ts": 'import "./Row";',
    "windows/tests/Example.tsx": 'import "../src/Row";',
    "windows/tests/Example.test.tsx": 'open("./Example.tsx");',
  };
  const plan = planFor({ "windows/src/Row.tsx": "export const title = 'leaf';" }, existing);
  expect(plan).toContain("(cd windows) bun scripts/nsh.ts test ./tests/Example.test.tsx");
  expect(plan).toContain("(cd windows) bun test --parallel=6 ./src/title.test.ts");
  expect(plan).not.toContain("bun test --parallel=6 ./tests/");
  for (const file of ["windows/nsh.json", "windows/App.tsx", "windows/scripts/nsh.ts", "scripts/windows-test-setup.ts"]) {
    const config = planFor({ [file]: "{}" }, existing);
    expect(config).toContain("(cd windows) bun run test");
    expect(config).not.toContain("bun run test:all");
  }
});

test("Windows UI edits and imported shared changes select the Windows test from its own project", () => {
  const existing = {
    "windows/src/Row.tsx": 'import "../../packages/shared/item";',
    "windows/src/Row.test.tsx": 'import "./Row";',
    "packages/shared/item.ts": "export const title = 'seed';",
    "experiments/UI.test.ts": 'import "../packages/shared/item";',
  };
  for (const file of ["windows/src/Row.tsx", "packages/shared/item.ts"]) {
    const plan = planFor({ [file]: existing[file as keyof typeof existing] + "\nexport {};" }, existing);
    expect(plan).toContain("(cd windows) bun test --parallel=6 ./src/Row.test.tsx");
    expect(plan).toContain("bun run --cwd windows typecheck");
    expect(plan).not.toContain("experiments/");
  }
});

test("iPhone 源码和 Xcode 引用的共享源码选中测试构建，模拟器实跑单列", () => {
  const project = { "ios/Tacit.xcodeproj/project.pbxproj": 'path = "../collector/Sources/CollectorCore/Probe.swift";' };
  for (const file of ["ios/Tacit/Recorder.swift", "ios/Tests/RecorderTests.swift", "ios/WatchApp/Recording.swift",
    "ios/WatchShared/Transfer.swift", "ios/WatchTests/TransferTests.swift", "ios/WatchInfo.plist",
    "collector/Sources/CollectorCore/Probe.swift"]) {
    const plan = planFor({ [file]: "struct Probe {}" }, project);
    expect(plan).toContain("iOS simulator tests");
    expect(plan).not.toContain("nothing to check");
    if (file.startsWith("ios/Watch")) {
      expect(plan).toContain("watchOS simulator tests");
      if (process.platform === "darwin") expect(plan).toContain("generic/platform=watchOS Simulator");
    }
    if (process.platform === "darwin") expect(plan).toContain("CODE_SIGNING_ALLOWED=NO build-for-testing");
    else expect(plan).not.toContain("xcodebuild");
  }
  expect(planFor({ "ios/README.md": "Guide" }, project)).not.toContain("iOS simulator tests");
  expect(planFor({ "ios/WatchApp/README.md": "Guide" }, project)).not.toContain("watchOS simulator tests");
  if (process.platform === "darwin") {
    const preflight = planFor({ "ios/verify-release.py": "# changed" }, project);
    expect(preflight).toContain("python3 -B ios/test_verify_release.py");
    expect(preflight).not.toContain("xcodebuild");
  }
});

test.skipIf(process.platform === "win32")("删除 iPhone 链接指向的样例仍选中模拟器验证，包括 Git 把链接检出为普通文件时", () => {
  const file = "schema/fixtures/notes.json";
  for (const plain of [false, true]) {
    const plan = planFor({ [file]: null }, { [file]: "[]", "ios/Tacit.xcodeproj/project.pbxproj": "" },
      false, { "ios/Tests/Notes.json": "../../" + file }, plain);
    expect(plan).toContain("1 changed file(s)");
    expect(plan).toContain("iOS simulator tests");
  }
});

test("Rust edits advertise a Windows-only check from the repository root", () => {
  const plan = planFor({ "windows/src-tauri/src/seed.rs": "fn seed() {}" });
  expect(plan).toContain("bun scripts/windows-parity.ts --check");
  if (process.platform === "win32") {
    expect(plan).toContain("bun run --cwd windows build");
    expect(plan).toContain("(cd windows/src-tauri) cargo test --locked --lib");
  } else {
    expect(plan).toContain("bun run --cwd windows build && cargo test --manifest-path windows/src-tauri/Cargo.toml --locked --lib");
  }
});

test("Mac NSH host and shared reading modules select desktop coverage", () => {
  const existing = {
    "collector/Tests/CollectorTests/MacReaderTests.swift": "@Suite struct MacReaderTests { @Test func disallowsStaleAction() {} }",
    "collector/Tests/CollectorTests/Other.swift": "@Test func unrelated() {}",
  };
  for (const path of ["windows/Mac.tsx", "collector/NSH/src/lib.rs", "packages/tacit-ui/reading/selection.ts"]) {
    const plan = planFor({ [path]: "// fixture" }, existing);
    expect(plan).toContain("MacReaderTests");
    expect(plan).not.toContain("unrelated");
    if (path.startsWith("packages/")) expect(plan).toContain("bun run --cwd windows typecheck");
  }
});

test("phone bytecode is checked independently from desktop-only UI", () => {
  const mobile = planFor({ "packages/tacit-ui/mobile/App.tsx": "export {}" });
  expect(mobile).toContain("bun scripts/mobile-ui.ts check");
  expect(mobile).not.toContain("bun run --cwd windows typecheck");
  const glyph = planFor({ "android/app/src/main/res/drawable/src_device_mobile.xml": "<vector />" });
  expect(glyph).toContain("bun scripts/mobile-ui.ts check");
  const shared = planFor({ "packages/tacit-ui/theme/colors.ts": "export {}" });
  expect(shared).toContain("bun scripts/mobile-ui.ts check");
  expect(shared).toContain("bun run --cwd windows typecheck");
});

test("a locked phone runtime change exercises the Android and iPhone hosts", () => {
  for (const path of ["native/nsh-mobile/src/lib.rs", "native/nsh-mobile/Cargo.lock", "scripts/mobile-runtime.ts"]) {
    const plan = planFor({ [path]: "// changed" });
    expect(plan).toContain("bun scripts/mobile-ui.ts check");
    expect(plan).toContain(":app:testDebugUnitTest");
    if (process.platform === "darwin") {
      expect(plan).toContain("bun scripts/mobile-ui.ts ios ios/.build/nsh iphonesimulator");
      expect(plan).toContain("build-for-testing");
    }
  }
});
