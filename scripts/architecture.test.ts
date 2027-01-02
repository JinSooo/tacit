import { expect, test } from "bun:test";
import { isBuiltin } from "node:module";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runtimeImports, runtimeRoot } from "./runtime-imports.ts";

const graph = runtimeImports();

function owner(file: string) {
  const [area, name] = file.split("/");
  return area === "plugins" || area === "packages" ? area + "/" + name : area;
}

function boundaryViolations(imports: Map<string, string[]>) {
  const violations = new Set<string>();
  for (const [file, dependencies] of imports) {
    for (const dependency of dependencies) {
      if (isBuiltin(dependency)) continue;
      // Both stageRuntime and the Hub image ship the root package manifest beside hub/src.
      if (file.startsWith("hub/src/") && dependency === "package.json") continue;
      const target = runtimeRoot(dependency);
      if (!target || (target !== "packages" && owner(file) !== owner(dependency))) {
        violations.add(file + " -> " + dependency);
      }
    }
  }

  // Follow shared modules too: a browser entry can indirectly load a CLI helper.
  const visited = new Set<string>();
  function checkBrowser(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    for (const dependency of imports.get(file) ?? []) {
      if (isBuiltin(dependency)) violations.add(file + " -> " + dependency + " (browser)");
      else if (dependency.startsWith("hub/src/")) violations.add(file + " -> " + dependency + " (browser)");
      else checkBrowser(dependency);
    }
  }
  for (const file of imports.keys()) {
    if (file.startsWith("windows/src/") || file.startsWith("web/src/") || file.startsWith("site/src/scripts/")) checkBrowser(file);
  }
  return [...violations].sort();
}

test("runtime imports stay within shipped boundaries and browser modules use portable dependencies", () => {
  expect(boundaryViolations(graph)).toEqual([]);
});

test("a CommonJS entry cannot load test fixtures or transitively load server code in a browser", () => {
  const root = mkdtempSync(join(tmpdir(), "tacit-imports-"));
  try {
    for (const dir of ["hub/src", "relay/src", "plugins", "site/src/scripts"]) mkdirSync(join(root, dir), { recursive: true });
    const fixture = {
      "package.json": "{}",
      "hub/src/version.ts": 'import "../../package.json";',
      "relay/src/version.ts": 'import "../../package.json";',
      "web/src/main.cts": '#!/usr/bin/env bun\nrequire("../../packages/shared/client.ts"); require("../test/mock.ts");',
      "web/test/mock.ts": "",
      "windows/src/view.ts": 'import "../../packages/shared/windows.ts"; import "../../hub/src/version.ts";',
      "packages/shared/windows.ts": 'import "node:path";',
      "packages/shared/client.ts": 'import "./cli.ts"; import "./internal.test.ts"; import type { T } from "./types.ts";',
      "packages/shared/cli.ts": 'import "node:fs";',
      "packages/shared/internal.test.ts": "",
    };
    for (const [file, source] of Object.entries(fixture)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), source);
    }
    expect(boundaryViolations(runtimeImports(root))).toEqual([
      "packages/shared/cli.ts -> node:fs (browser)",
      "packages/shared/client.ts -> packages/shared/internal.test.ts",
      "packages/shared/windows.ts -> node:path (browser)",
      "relay/src/version.ts -> package.json",
      "web/src/main.cts -> web/test/mock.ts",
      "windows/src/view.ts -> hub/src/version.ts",
      "windows/src/view.ts -> hub/src/version.ts (browser)",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shared reader imports do not depend on a local NSH build cache", () => {
  const generated = [...graph].flatMap(([source, dependencies]) =>
    source.startsWith("packages/tacit-ui/") ? dependencies.filter(file => file.includes("/.nsh/")) : []);
  expect(generated).toEqual([]);
});

test("runtime imports form an acyclic graph", () => {
  const checked = new Set<string>();
  const path: string[] = [];
  function visit(file: string) {
    if (checked.has(file)) return;
    const at = path.indexOf(file);
    if (at >= 0) throw new Error("Circular import: " + [...path.slice(at), file].join(" -> "));
    path.push(file);
    for (const dependency of graph.get(file) ?? []) visit(dependency);
    path.pop();
    checked.add(file);
  }
  for (const file of graph.keys()) visit(file);
});

test("Android storage and recording do not depend on the sync coordinator or wire protocol", async () => {
  const root = new URL("../android/app/src/main/java/top/jinso/tacit/", import.meta.url);
  const violations: string[] = [];
  for (const file of new Bun.Glob("{audio,data}/**/*.kt").scanSync(fileURLToPath(root))) {
    const source = await Bun.file(new URL(file, root)).text();
    // Include fully qualified calls and constants that do not need an import.
    if (/\btop\.jinso\.tacit\.sync\./.test(source)) violations.push(file);
  }
  expect(violations.sort()).toEqual([]);
});
