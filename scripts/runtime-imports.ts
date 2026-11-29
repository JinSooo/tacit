import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
// Tests can exercise several applications together. The website is independently
// built static HTML, so its browser scripts are a separate entry here.
const roots = ["hub/src", "web/src", "plugins", "packages", "relay/src", "site/src/scripts"];
const loaders = {
  js: new Bun.Transpiler({ loader: "js" }),
  ts: new Bun.Transpiler({ loader: "ts" }),
  jsx: new Bun.Transpiler({ loader: "jsx" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

export function runtimeImports() {
  const graph = new Map<string, string[]>();
  for (const root of roots) {
    for (const name of new Bun.Glob("**/*.{ts,tsx,js,jsx,cjs,cts,mjs,mts}").scanSync(join(repo, root))) {
      if (/\.(test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/.test(name)) continue;
      const file = join(root, name);
      const ext = name.slice(name.lastIndexOf(".") + 1).replace(/^[cm]/, "") as keyof typeof loaders;
      const edges = loaders[ext].scan(readFileSync(join(repo, file), "utf8")).imports
        .filter(entry => entry.path.startsWith("."))
        .map(entry => relative(repo, Bun.resolveSync(entry.path, dirname(join(repo, file)))));
      graph.set(file, edges);
    }
  }
  return graph;
}

// Graphviz DOT, including nodes that have no runtime dependencies.
if (import.meta.main) {
  console.log("digraph Tacit {");
  for (const [file, deps] of [...runtimeImports()].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${JSON.stringify(file)};`);
    for (const dep of [...new Set(deps)].sort()) console.log(`  ${JSON.stringify(file)} -> ${JSON.stringify(dep)};`);
  }
  console.log("}");
}
