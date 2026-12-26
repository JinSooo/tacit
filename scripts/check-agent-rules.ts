// Run with Bun. Agent tools cut off long rule files and ignore broken ones without
// warning, so this check fails instead.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const MAX_BYTES = 24_000; // Antigravity's limit per file; Codex stops at 32 KiB.
const errors: string[] = [];

function listFiles(...flags: string[]): string[] {
  const result = Bun.spawnSync(["git", "ls-files", "-z", ...flags], { cwd: root, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || "git ls-files failed");
  return result.stdout.toString().split("\0").filter(path => path && existsSync(join(root, path)));
}

const tracked = listFiles("--cached");
const files = [...new Set([...tracked, ...listFiles("--others", "--exclude-standard")])];
const worktreeOnly: string[] = [];
let patterns = 0;
const rules = files.filter(path => /^docs\/rules\/[^/]+\.md$/.test(path));
const index = readFileSync(join(root, "AGENTS.md"), "utf8");

// A glob can still match a sibling after the actual entry point moves. Keep
// representative callers here so the check works in both directions.
const viewer = "collector/Sources/Collector/Viewer";
const phone = "android/app/src/main/java/top/jinso/tacit";
const entryPoints: Record<string, string[]> = {
  "product-scope": ["docs/design.md", "docs/tacit-distill-cost.md"],
  "agent-command": ["hub/src/agent-actions.ts", "hub/bin/tacit"],
  "agent-evaluation": ["scripts/accuracy-evidence.ts", "scripts/benchmark-agent-recall.ts", "scripts/benchmark-search-recall.ts", "hub/src/agent-audit.ts"],
  android: ["android/app/src/main/AndroidManifest.xml", `${phone}/backup/PhoneRetention.kt`, `${phone}/audio/PublishedAudioCleanup.kt`],
  "android-calls": [`${phone}/audio/CallChoiceStore.kt`, `${phone}/audio/CallRecovery.kt`, `${phone}/ui/CallSetupSheet.kt`],
  "android-ui": [`${phone}/ui/SettingsPage.kt`, `${phone}/audio/SpeechModelDownload.kt`, `${phone}/ui/SpeechModelControls.kt`],
  audio: ["schema/fixtures/transcription-queue.json", "schema/fixtures/audio-music-policy.json", `${phone}/audio/PublishedAudioCleanup.kt`],
  "mac-recording": ["collector/Sources/Collector/AudioCoordinator.swift", "schema/fixtures/audio-music-policy.json", "collector/Tests/CollectorTests/AudioRetentionSettingsTests.swift"],
  "cross-platform": ["schema/fixtures/transcription-queue.json", "packages/record/agent-tools.ts"],
  "devices-sync": ["hub/src/hub-binding.ts"],
  distill: ["hub/src/general-settings.ts", `${viewer}/SettingsModels.swift`],
  i18n: ["collector/Sources/CollectorCore/AppLanguage.swift"],
  "install-release": ["LICENSE", "scripts/worktree-links.sh", "docs/zh/installation.md"],
  "reading-ui": [`${viewer}/TimelineSegmentRow.swift`, "windows/src/timeline/Timeline.tsx"],
  "settings-ui": [`${viewer}/SettingsPage.swift`],
  timeline: ["hub/src/timeline.ts"],
  "timeline-ui": [`${viewer}/TimelineSegmentRow.swift`, "windows/src/timeline/Timeline.tsx"],
  windows: ["windows/src/settings/Visual.tsx", "windows/src/settings/AudioRetention.tsx"],
  "ui-common": ["windows/src/search/QuoteMarkAction.tsx", `${viewer}/SettingsPage.swift`, `${phone}/ui/SettingsPage.kt`],
  "agent-access": ["hub/src/ask.ts", `${viewer}/AskSession.swift`, `${phone}/ask/PhoneAsk.kt`],
  capture: [
    "collector/Sources/Collector/VisualFrames.swift", `${viewer}/VisualSettings.swift`,
    "windows/src-tauri/src/visual/policy.rs", "windows/src/settings/Visual.tsx",
    "hub/src/backup-originals.ts", "hub/src/llm/codex-vision.ts",
    "hub/src/screen-text-retention.ts", "hub/src/source-health.ts",
  ],
  "wechat-import": ["hub/src/wechat-match.ts", `${phone}/wechat/WeChatForward.kt`, "collector/Sources/Collector/WeChatImport.swift"],
  "conversation-summary": ["hub/src/distill/prompts/conversation-summary.json", `${phone}/summary/PhoneSummaries.kt`, "scripts/summary-eval.ts", "scripts/fixtures/summary-eval/03-reversed-proposal.json"],
  "conversation-ui": [`${viewer}/ConversationShare.swift`, `${viewer}/ConversationPartPlayback.swift`, `${phone}/ui/ConversationLineEditor.kt`],
  "segment-delete": ["hub/src/segment-cut.ts", "collector/Sources/AudioStore/SegmentCut.swift", `${viewer}/SegmentCutFlow.swift`, `${phone}/audio/SegmentDeleteSync.kt`],
  operations: [
    "hub/src/log-retention.ts", "hub/test/log-retention.test.ts", "windows/src/search/QuoteMarkAction.tsx",
    ...["hub/src/poll-retention.ts", "hub/test/poll-retention.test.ts"].filter(path => files.includes(path)),
    "hub/src/db.ts", "collector/Sources/CollectorCore/DurableFile.swift", "hub/src/user-export.ts", `${viewer}/UserExportSettings.swift`,
  ],
};
const selectors = new Map<string, Bun.Glob[]>();

for (const path of ["AGENTS.md", ...rules]) {
  const text = readFileSync(join(root, path), "utf8");
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_BYTES) errors.push(`${path}: ${bytes} bytes, the limit is ${MAX_BYTES}`);
  if (path === "AGENTS.md") continue;
  if (!index.includes(`\`${path}\``)) errors.push(`${path}: missing from the table in AGENTS.md`);
  if (!entryPoints[path.slice("docs/rules/".length, -3)]?.length) errors.push(`${path}: no representative entry point`);
  const link = join(root, path.replace("docs/rules", ".claude/rules/shared"));
  if (!existsSync(link) || realpathSync(link) !== realpathSync(join(root, path))) {
    errors.push(`${path}: not under .claude/rules/shared, so Claude Code never loads it`);
  }
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  const paths = frontmatter ? (Bun.YAML.parse(frontmatter[1]) as { paths?: unknown } | null)?.paths : undefined;
  if (!Array.isArray(paths) || paths.some(pattern => typeof pattern !== "string" || !pattern.trim())) {
    errors.push(`${path}: expected paths as a list of globs`);
    continue;
  }
  if (!paths.length) errors.push(`${path}: no paths, so Claude Code loads it in every session`);
  const topic: Bun.Glob[] = [];
  selectors.set(path, topic);
  for (const pattern of paths) {
    const glob = new Bun.Glob(pattern);
    topic.push(glob);
    patterns++;
    if (tracked.some(file => glob.match(file))) continue;
    const matches = files.filter(file => glob.match(file));
    if (!matches.length) errors.push(`${path}: "${pattern}" matches no file`);
    else worktreeOnly.push(`${path}: "${pattern}" matches only ${matches.length} untracked file(s)`);
  }
}

for (const [name, entries] of Object.entries(entryPoints)) {
  const rule = `docs/rules/${name}.md`;
  for (const file of entries) {
    if (!files.includes(file)) errors.push(`${rule}: missing entry point ${file}`);
    else if (!selectors.get(rule)?.some(glob => glob.match(file))) errors.push(`${rule}: does not cover ${file}`);
  }
}

for (const [path] of index.matchAll(/docs\/rules\/[\w-]+\.md/g)) {
  if (!rules.includes(path)) errors.push(`AGENTS.md: ${path} does not exist`);
}
for (const path of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"]) {
  if (existsSync(join(root, path))) errors.push(`${path}: Claude Code stops reading AGENTS.md while this file exists`);
}

if (!files.includes("docs/worktrees.md") || !index.includes("docs/worktrees.md")) {
  errors.push("AGENTS.md: missing worktree guide or link");
}
for (const note of worktreeOnly) console.warn(note);
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`Agent rules: ${rules.length + 1} files OK, ${patterns} globs in worktree, ${patterns - worktreeOnly.length} match tracked files`);
