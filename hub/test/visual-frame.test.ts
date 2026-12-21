import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expireScreenTextBatch } from "../src/screen-text-retention.ts";
import { AgentReads } from "../src/agent.ts";
import { focusBlocks } from "../src/distill/focus-blocks.ts";
import { fixture, setup } from "./helpers.ts";

for (const source of ["mac.screen", "windows.screen"] as const) {
test(source + " visual cues survive OCR expiry and deletion removes only the selected local image", async () => {
  const { dir, db, cleanup } = setup();
  try {
    const images = join(dir, "visual-frames");
    mkdirSync(images);
    const entries = ["violet", "orange"].map(color => fixture({
      source, title: "Orchard · Visual inference · " + color + " diagram", body: "",
      capture: { method: "api" }, context: { app: "example.orchard", extra: { visual_frame: 1 } },
    }));
    expect(db.ingest(entries).accepted).toBe(2);
    const [one, two] = entries.map(r => join(images, r.id + ".frame"));
    for (const file of [one!, two!]) writeFileSync(file, "synthetic ciphertext");
    expect(expireScreenTextBatch(db, Date.parse("2027-01-01"))).toBe(0);
    expect(db.effective(entries[0]!.id)?.title).toContain("violet");
    const reader = new AgentReads(db);
    const search = async () => {
      const response = await reader.handle("search", new URLSearchParams({ tool: "codex", q: "violet", source }));
      expect(response.status).toBe(200);
      return (await response.json()).records;
    };
    expect(await search()).toHaveLength(1);
    expect(db.delete(entries[0]!.id)).toBe(true);
    expect(await search()).toHaveLength(0);
    expect(existsSync(one!)).toBe(false);
    expect(existsSync(two!)).toBe(true);
    expect(db.effective(entries[0]!.id)).toBeFalsy();
  } finally { cleanup(); }
});

test(source + " two visual observations enrich a matching focus block without adding duration or leaking a private frame", () => {
  const { db, cleanup } = setup();
  try {
    const start = Date.parse("2026-12-21T01:00:00Z");
    const at = (minutes: number) => new Date(start + minutes * 60000).toISOString();
    const context = { app: "example.orchard", window: "Planting" };
    const span = fixture({ source, kind: "span", context, t_start: at(0), t_end: at(21) });
    const frames = ["sprout", "flower", "fruit"].map((stage, i) => fixture({
      source, title: "Orchard · Visual inference · " + stage, body: "", t_start: at(i + 1),
      sensitivity: i === 1 ? "private" : "normal", context: { ...context, extra: { visual_frame: 1 } },
    }));
    const read = () => focusBlocks(db, "2026-12-21", start, start + 3600000, []);
    expect(db.ingest(frames).accepted).toBe(3);
    expect(read()).toHaveLength(0);
    db.ingest([span]);
    expect(read()[0]).toMatchObject({ active_seconds: 1260, record_ids: [span.id, frames[0]!.id, frames[2]!.id] });
    expect(read()[0]?.description).toContain("fruit");
    db.delete(frames[0]!.id);
    expect(read()[0]?.description).not.toContain("fruit");
    const other = "second-mac";
    db.ingest([fixture({ source, device: other, kind: "span", context, t_start: at(0), t_end: at(21) }),
      fixture({ source, device: other, context: { ...context, extra: { visual_frame: 1 } },
        t_start: at(4), title: "Orchard · Visual inference · seed", body: "" })]);
    expect(read()[0]?.description).not.toContain("Visual inference");
  } finally { cleanup(); }
});
}
