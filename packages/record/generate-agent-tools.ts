import process from "node:process";
import { AGENT_SESSIONS, AGENT_TOOLS } from "./agent-tools.ts";
import timelineApps from "./timeline-apps.json";
import sessionGuides from "./session-guides.json";

const guides: Record<string, { zh: string; en: string; keywords: string }> = sessionGuides;
if (AGENT_SESSIONS.some(tool => !guides[tool.id]) || Object.keys(guides).length !== AGENT_SESSIONS.length) {
  throw new Error("Each built-in session reader needs a desktop guide in session-guides.json");
}

const command = "bun packages/record/generate-agent-tools.ts";
const stamp = `Generated from packages/record/agent-tools.ts. Regenerate with ${command}.`;
const android = "android/app/src/main";
const stringName = (source: string) => `source_${source.split(".")[0]}`;
const kotlinValue = (value: string | undefined) => value === undefined ? "null" : JSON.stringify(value).replaceAll("$", "\\$");
const androidText = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll("'", "\\'").replaceAll('"', '\\"');

const swiftValue = (value: string | undefined) => value === undefined ? "nil" : JSON.stringify(value);

const androidStrings = `<?xml version="1.0" encoding="utf-8"?>
<!-- ${stamp} -->
<resources>
${AGENT_SESSIONS.map(({ source, label }) => `    <string name="${stringName(source)}">${androidText(label)}</string>`).join("\n")}
</resources>
`;

export const nativeAgentTools = {
  "collector/Sources/CollectorCore/SessionGuides.generated.swift": `// Generated from packages/record/session-guides.json. Regenerate with ${command}.

extension AgentTools {
  static let sessionGuides: [String: (zh: String, en: String, keywords: String)] = [
${Object.entries(guides).map(([id, guide]) => `    ${swiftValue(id)}: (${swiftValue(guide.zh)}, ${swiftValue(guide.en)}, ${swiftValue(guide.keywords)}),`).join("\n")}
  ]
}
`,
  "windows/src-tauri/src/agent_session_tools.generated.rs": `// ${stamp}

pub(super) const SOURCES: &[&str] = &[
${AGENT_SESSIONS.map(({ source }) => `    ${JSON.stringify(source)},`).join("\n")}
];
`,

  "collector/Sources/CollectorCore/TimelineAppCatalog.generated.swift": `// Generated from packages/record/timeline-apps.json. Regenerate with ${command}.

extension TimelineAppCatalog {
  static let entries: [TimelineKnownApp] = [
${timelineApps.apps.map(app => `    .init(label: ${swiftValue(app.label)}, kind: ${swiftValue(app.kind)}, mac: ${JSON.stringify(app.mac)}, windows: ${JSON.stringify(app.windows)}),`).join("\n")}
  ]
}
`,
  "collector/Sources/CollectorCore/AgentTools.generated.swift": `// ${stamp}

extension AgentTools {
  static let entries: [Tool] = [
${AGENT_TOOLS.map(tool => `    Tool(id: ${swiftValue(tool.id)}, source: ${swiftValue(tool.source)}, label: ${swiftValue(tool.label)}, bundle: ${swiftValue(tool.macBundle)}, symbol: ${swiftValue(tool.symbol ?? "terminal-window")}, alias: ${swiftValue(tool.macAlias)}, substitute: ${swiftValue(tool.macSubstitute)}),`).join("\n")}
  ]
}
`,
  [`${android}/java/top/jinso/tacit/ui/AgentTools.generated.kt`]: `// ${stamp}
package top.jinso.tacit.ui

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import top.jinso.tacit.R

internal data class AgentSessionTool(
    @StringRes val label: Int,
    val appPackage: String?,
    @DrawableRes val glyph: Int,
)

internal val agentSessionTools = mapOf(
${AGENT_SESSIONS.map(({ source, androidPackage, symbol }) => `    ${kotlinValue(source)} to AgentSessionTool(R.string.${stringName(source)}, ${kotlinValue(androidPackage)}, R.drawable.src_${(symbol ?? "terminal-window").replaceAll("-", "_")}),`).join("\n")}
)
`,
  [`${android}/res/values/agent_tools.xml`]: androidStrings,
  [`${android}/res/values-zh/agent_tools.xml`]: androidStrings,
};

if (import.meta.main) {
  for (const [path, source] of Object.entries(nativeAgentTools)) {
    const file = new URL(`../../${path}`, import.meta.url);
    if (process.argv.includes("--check")) {
      const current = Bun.file(file);
      if (!await current.exists() || await current.text() !== source) {
        console.error(`${path} is out of date. Run ${command}.`);
        process.exitCode = 1;
      }
    } else await Bun.write(file, source);
  }
}
