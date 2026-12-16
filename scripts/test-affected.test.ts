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
    copyFileSync(join(import.meta.dir, "test-affected.ts"), join(cwd, script));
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

test("规则改动只选中读取规则的测试，跳过仅在注释或会话样例里提到文件名的模块", () => {
  const plan = planFor({ "AGENTS.md": "# Rules", "docs/rules/example.md": "# Example" }, {
    "shared.ts": '// See docs/rules/example.md\nexport const header = "# AGENTS.md instructions";',
    "unrelated.test.ts": 'import "./shared.ts";',
    "root.test.ts": 'Bun.file("AGENTS.md").text();',
    "topic.test.ts": 'import { join } from "node:path"; Bun.file(join("docs/rules", "example.md")).text();',
  });
  expect(plan).toContain("scripts/check-agent-rules.ts");
  expect(plan).toContain("scripts/check-i18n-docs.ts");
  expect(plan).toContain("root.test.ts");
  expect(plan).toContain("topic.test.ts");
  expect(plan).not.toContain("unrelated.test.ts");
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
