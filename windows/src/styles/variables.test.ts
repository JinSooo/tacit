import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Glob } from "bun";

// A variable that is never set is no error in CSS: the declaration is dropped and the text quietly takes another size.
test("every CSS variable in use has a value", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const set = new Set<string>(), used: [name: string, file: string][] = [];
  for (const file of new Glob("**/*.{css,ts,tsx}").scanSync(root)) {
    const text = readFileSync(root + file, "utf8");
    for (const [, name] of text.matchAll(file.endsWith(".css") ? /(--[\w-]+)\s*:/g : /["'`](--[\w-]+)["'`]/g)) set.add(name!);
    for (const [, name] of text.matchAll(/var\((--[\w-]+)\)/g)) used.push([name!, file]);
  }
  expect(used.length).toBeGreaterThan(100);
  expect(used.filter(([name]) => !set.has(name))).toEqual([]);
});
