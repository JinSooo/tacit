import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32")("a failed or interrupted screenshot suite cannot publish its staged PNGs", () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-shots-test-"));
  try {
    const scripts = join(dir, "scripts"), output = join(dir, "output");
    mkdirSync(join(scripts, "fixtures"), { recursive: true });
    mkdirSync(join(dir, "collector"));
    mkdirSync(output);
    const script = join(scripts, "export-product-screenshots.sh");
    copyFileSync(join(import.meta.dir, "export-product-screenshots.sh"), script);
    const scenes = [
      { id: "01", language: "en", page: "timeline", file: "mac-timeline-en.png" },
      { id: "01", language: "zh", page: "timeline", file: "mac-timeline-zh.png" },
      { id: "10", language: "en", page: "setup", file: "mac-setup-en.png" },
    ];
    writeFileSync(join(scripts, "fixtures/docs-screenshot-scenes.json"), JSON.stringify({ scenes }));
    for (const scene of scenes) writeFileSync(join(output, scene.file), "previous");
    // No GUI, live Hub, or production assets. All jobs write a PNG. The third
    // exits successfully before the AppKit loop hands control back to the test.
    writeFileSync(join(scripts, "docs-demo-seed.ts"), `
      await Bun.write(process.argv[3], process.argv[5]);
      setInterval(() => {}, 1000);
    `);
    writeFileSync(join(dir, "collector", "swift.sh"), `#!/bin/sh
set -eu
if [ "$1" = build ]; then exit 0; fi
lang="$TACIT_DOCS_SHOTS_LANGUAGE"
if [ "$(cat "$TACIT_DOCS_SHOTS_WORK/hub.json")" = setup ]; then
  printf 'fresh' > "$TACIT_DOCS_SHOTS_WORK/shots/mac-setup-$lang.png"
  exit 0
fi
printf 'fresh' > "$TACIT_DOCS_SHOTS_WORK/shots/mac-timeline-$lang.png"
printf 'done' > "$TACIT_DOCS_SHOTS_WORK/$lang-ready.complete"
if [ "$lang" = en ]; then exit 1; fi
`, { mode: 0o755 });
    const result = Bun.spawnSync(["/bin/sh", script, "--out", output], {
      env: { ...process.env, PATH: dir + ":" + process.env.PATH, TMPDIR: dir },
      timeout: 12_000,
    });
    const report = JSON.parse(readFileSync(join(output, "manifest.json"), "utf8"));
    expect(result.exitCode).toBe(1);
    expect(report.scenes[0]).toMatchObject({ status: "missing", reason: "The opt-in Swift screenshot suite failed." });
    expect(readFileSync(join(output, scenes[0].file), "utf8")).toBe("previous");
    expect(report.scenes[1].status).toBe("captured");
    expect(readFileSync(join(output, scenes[1].file), "utf8")).toBe("fresh");
    expect(report.scenes[2].status).toBe("missing");
    expect(readFileSync(join(output, scenes[2].file), "utf8")).toBe("previous");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
