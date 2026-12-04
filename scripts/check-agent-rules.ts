// Run with Bun. Agent tools cut off long rule files and ignore broken ones without
// warning, so this check fails instead.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const MAX_BYTES = 24_000; // Antigravity's limit per file; Codex stops at 32 KiB.
const errors: string[] = [];

const files = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root })
  .stdout.toString().split("\0").filter(path => existsSync(join(root, path)));
const rules = files.filter(path => /^docs\/rules\/[^/]+\.md$/.test(path));
const index = readFileSync(join(root, "AGENTS.md"), "utf8");

for (const path of ["AGENTS.md", ...rules]) {
  const text = readFileSync(join(root, path), "utf8");
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_BYTES) errors.push(`${path}: ${bytes} bytes, the limit is ${MAX_BYTES}`);
  if (path === "AGENTS.md") continue;
  if (!index.includes(`\`${path}\``)) errors.push(`${path}: missing from the table in AGENTS.md`);
  if (!existsSync(join(root, path.replace("docs/rules", ".claude/rules/shared")))) {
    errors.push(`${path}: not under .claude/rules/shared, so Claude Code never loads it`);
  }
  const { paths = [] } = Bun.YAML.parse(text.split("---\n")[1] ?? "") as { paths?: string[] };
  if (!paths.length) errors.push(`${path}: no paths, so Claude Code loads it in every session`);
  for (const pattern of paths) {
    const glob = new Bun.Glob(pattern);
    if (!files.some(file => glob.match(file))) errors.push(`${path}: "${pattern}" matches no file`);
  }
}

for (const [path] of index.matchAll(/docs\/rules\/[\w-]+\.md/g)) {
  if (!rules.includes(path)) errors.push(`AGENTS.md: ${path} does not exist`);
}
for (const path of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"]) {
  if (existsSync(join(root, path))) errors.push(`${path}: Claude Code stops reading AGENTS.md while this file exists`);
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`Agent rules: ${rules.length + 1} files OK`);
