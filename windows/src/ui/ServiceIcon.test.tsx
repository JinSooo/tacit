import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { OPENAI_PRESETS } from "../../../packages/model-settings/openai-presets";
import { AGENT_TOOLS } from "../../../packages/record/agent-tools";
import { ServiceIcon } from "./ServiceIcon";

test("every named provider and AI tool renders its Mac artwork, including shared logos", () => {
  const mac = new URL("../../../collector/Resources/AIProviders/", import.meta.url);
  const expected = readdirSync(mac).filter(name => /\.(png|svg)$/.test(name)).sort();
  const used = new Set<string>();
  const ids = [...OPENAI_PRESETS, ...AGENT_TOOLS].map(item => item.id).concat("anthropic", "claude-cli", "codex-cli");
  for (const id of ids) {
    const html = renderToStaticMarkup(<ServiceIcon id={id} />);
    const src = html.match(/<img [^>]*src="([^"]+)"/)?.[1];
    expect(src, id).toBeDefined();
    if (!src) throw new Error("No artwork for " + id);
    const file = new URL(src).pathname.split("/").pop()!;
    expect(readFileSync(fileURLToPath(src)).equals(readFileSync(new URL(file, mac))), id).toBe(true);
    used.add(file);
  }
  expect([...used].sort()).toEqual(expected);
});
