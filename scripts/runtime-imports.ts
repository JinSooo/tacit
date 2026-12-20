import { readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";

const repo = resolve(import.meta.dir, "..");
// Tests can exercise several applications together. The website is independently
// built static HTML, so its browser scripts are a separate entry here.
const roots = ["hub/src", "web/src", "windows/src", "plugins", "packages", "relay/src", "site/src/scripts"];
const loaders = {
  js: new Bun.Transpiler({ loader: "js" }),
  ts: new Bun.Transpiler({ loader: "ts" }),
  jsx: new Bun.Transpiler({ loader: "jsx" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

const excluded = /(?:^|[/\\])(?:test|tests|__tests__|__fixtures__)(?:[/\\]|$)|\.(?:test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;

export function runtimeRoot(file: string) {
  return excluded.test(file) ? undefined : roots.find(root => file.startsWith(root + "/"));
}

export function runtimeImports(baseDir = repo) {
  baseDir = realpathSync(baseDir);
  const graph = new Map<string, string[]>();
  for (const root of roots) {
    for (const name of new Bun.Glob("**/*.{ts,tsx,js,jsx,cjs,cts,mjs,mts}").scanSync(join(baseDir, root))) {
      const file = join(root, name).split(sep).join("/");
      if (!runtimeRoot(file)) continue;
      const ext = name.slice(name.lastIndexOf(".") + 1).replace(/^[cm]/, "") as keyof typeof loaders;
      // scanImports includes literal require() calls and ignores explicit type imports.
      const source = readFileSync(join(baseDir, file), "utf8").replace(/^#![^\n]*/, "");
      const edges = loaders[ext].scanImports(source)
        .flatMap(({ path }) => {
          if (isBuiltin(path)) return [path];
          if (!path.startsWith(".")) return [];
          const resolved = Bun.resolveSync(path, dirname(join(baseDir, file)));
          return [relative(baseDir, resolved).split(sep).join("/")];
        });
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
    for (const dep of [...new Set(deps.filter(path => !isBuiltin(path)))].sort()) console.log(`  ${JSON.stringify(file)} -> ${JSON.stringify(dep)};`);
  }
  console.log("}");
}
