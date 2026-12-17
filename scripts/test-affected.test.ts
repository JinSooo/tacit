import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

function planFor(changed: Record<string, string>, existing: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "tacit-affected-"));
  const cwd = join(home, "repo");
  const run = (...cmd: string[]) => {
    const result = Bun.spawnSync(cmd, { cwd, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  function write(files: Record<string, string>) {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
  }
  try {
    mkdirSync(join(cwd, "scripts"), { recursive: true });
    const script = "scripts/test-affected.ts";
    for (const file of ["test-affected.ts", "runtime-imports.ts"]) {
      copyFileSync(join(import.meta.dir, file), join(cwd, "scripts", file));
    }
    write(existing);
    run("git", "init", "-q", "-b", "main");
    run("git", "add", ".");
    run("git", "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "Fixture");
    write(changed);
    return run(process.execPath, script);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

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
});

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
  expect(plan).not.toContain("unrelatedHelper");
  expect(plan).not.toContain("unrelatedCase");
});
