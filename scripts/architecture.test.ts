import { expect, test } from "bun:test";
import { join, sep } from "node:path";
import { runtimeImports } from "./runtime-imports.ts";

const graph = runtimeImports();

function owner(file: string) {
  const [area, name] = file.split(sep);
  return area === "plugins" || area === "packages" ? join(area, name!) : area;
}

test("runtime imports stay inside each application or point to shared packages", () => {
  const violations: string[] = [];
  for (const [file, dependencies] of graph) {
    for (const dependency of dependencies) {
      if (owner(dependency) !== owner(file) && !dependency.startsWith("packages" + sep)) {
        violations.push(`${file} -> ${dependency}`);
      }
    }
  }
  expect(violations.sort()).toEqual([]);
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
