import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

// The directories below ship as separate programs. Tools and integration tests
// can exercise several of them together. Shared packages may not load a program.
const repo = resolve(import.meta.dir, "..");
const roots = ["hub/src", "web/src", "plugins", "packages", "relay/src"];
const graph = new Map<string, string[]>();
const boundaries: string[] = [];
const parsers = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };

function owner(file: string) {
  const [area, name] = file.split(sep);
  return area === "plugins" || area === "packages" ? join(area, name!) : area;
}

for (const root of roots) {
  for (const name of new Bun.Glob("**/*.{ts,tsx}").scanSync(join(repo, root))) {
    if (/\.(?:test|spec)\.tsx?$/.test(name)) continue;
    const file = join(root, name);
    const parser = name.endsWith(".tsx") ? parsers.tsx : parsers.ts;
    const dependencies = parser.scan(readFileSync(join(repo, file), "utf8")).imports
      .filter(entry => entry.path.startsWith("."))
      .map(entry => relative(repo, Bun.resolveSync(entry.path, dirname(join(repo, file)))));
    graph.set(file, dependencies);
    for (const dependency of dependencies) {
      if (owner(dependency) !== owner(file) && !dependency.startsWith("packages" + sep)) {
        boundaries.push(`${file} -> ${dependency}`);
      }
    }
  }
}

test("runtime imports stay inside each application or point to shared packages", () => {
  expect(boundaries.sort()).toEqual([]);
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
