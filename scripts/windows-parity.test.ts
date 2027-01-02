import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspectParity, reconcile } from "./windows-parity.ts";
import registry from "./windows-parity.json";

const mac = "collector/Sources/Collector/Viewer/HubAPI.swift";
const macTests = "collector/Tests/CollectorTests/SeedTests.swift";
const win = "windows/src/api.ts";
const winTests = "windows/src/Seed.test.ts";
const rust = "windows/src-tauri/src/hub_api.rs";
const dispatch = `async fn remote_request() {
  match (method, segments) {
    (Method::GET, ["seeds", id]) => send_op(&session, "seeds.get", fields, timeout).await,
    _ => Err("unsupported_remote_route"),
  }
}`;

async function withRepo(changes: Record<string, string>, run: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "tacit-parity-"));
  try {
    const sources = {
      "schema/fixtures/seed.json": "[]",
      "schema/fixtures/extra.json": "[]",
      "schema/fixtures/ignored.json": "[]",
      "hub/src/devices/permissions.ts": 'export function auditOp(op: string) { return op === "seeds.get" ? op : "unknown_op"; }',
      [mac]: 'func seed() async throws { try await request("/v1/seeds/\\(id)") }',
      [macTests]: '@Test func seed() { load("schema/fixtures/seed.json") }',
      [win]: 'export const seed = (id: string) => hubRequest(entry("/v1/seeds", id));',
      [winTests]: 'test("seed", () => load("schema/fixtures/seed.json"));',
      [rust]: dispatch,
      ...changes,
    };
    for (const [path, source] of Object.entries(sources)) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source);
    }
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const empty = { gaps: {}, exceptions: {} };

test("a Mac request and new enabled test need entries when Windows lacks them", async () => {
  await withRepo({
    [mac]: 'func add() async throws { try await request("/v1/seeds", method: "POST") }',
    [macTests]: '@Test func extra() { load("schema/fixtures/extra.json") }',
    [winTests]: `
      test("seed", () => load("schema/fixtures/seed.json"));
      // test("comment", () => load("schema/fixtures/extra.json"));
      test.skip("extra", () => load("schema/fixtures/extra.json"));
      test.skipIf(process.platform === "win32")("extra", () => load("schema/fixtures/extra.json"));
      test.runIf(false)("extra", () => load("schema/fixtures/extra.json"));
      test.skip.each([1])("extra", () => load("schema/fixtures/extra.json"));
      describe.skip("disabled group", () => {
        test("extra", () => load("schema/fixtures/extra.json"));
      });
    `,
    "windows/src/production.ts": 'const path = "schema/fixtures/extra.json";',
    "windows/src-tauri/src/other.rs": `
      fn production() { include_str!("schema/fixtures/extra.json"); }
      #[cfg(test)]
      mod tests {
        #[test]
        #[ignore = "example"]
        fn ignored() { include_str!("schema/fixtures/extra.json"); }
        #[test]
        fn enabled() { assert!(true); }
      }
    `,
  }, async root => {
    const facts = await inspectParity(root);
    expect(reconcile(facts.observed, empty).missing).toEqual(["fixture extra.json", "hub POST /v1/seeds"]);
  });
});

test("a request Windows sends to whichever backend is in use counts", async () => {
  await withRepo({
    [mac]: 'func test() async throws { try await request("/v1/settings/models/test", method: "POST") }',
    [rust]: dispatch.replace("_ =>", '(Method::POST, ["settings", "models", "test"]) => send_op(&session, "settings.models.test", fields, timeout).await,\n    _ =>'),
    "windows/src-tauri/src/openrouter.rs": `async fn send_model_test() {
      send_once(state, &binding, "settings.models.test", Method::POST, "/v1/settings/models/test", body, lang, limit).await
    }`,
  }, async root => {
    const facts = await inspectParity(root);
    expect(reconcile(facts.observed, empty).missing).toEqual([]);
  });
});

test("comments and disabled native tests do not count", async () => {
  await withRepo({
    [macTests]: `
      // @Test func comment() { load("schema/fixtures/extra.json") }
      @Test(.disabled("example"))
      func disabled() { load("schema/fixtures/extra.json") }
      @Suite(.serialized, .disabled("example")) struct Disabled {
        @Test func disabledBySuite() { load("schema/fixtures/ignored.json") }
      }
      @Test func enabled() { load("schema/fixtures/seed.json") }
    `,
    [mac]: '/* request("/v1/comment", method: "POST") */\nfunc seed() { request("/v1/seeds/\\(id)") }',
  }, async root => {
    const facts = await inspectParity(root);
    expect([...facts.usage.Mac]).toEqual(["seed.json"]);
    expect(facts.observed).toEqual([]);
  });
});

test("removing a remote arm or using an undeclared operation fails the check", async () => {
  await withRepo({ [rust]: '// ' + dispatch.replaceAll("\n", "\n// ") }, async root => {
    const facts = await inspectParity(root);
    expect(reconcile(facts.observed, empty).missing).toEqual(["device seeds.get", "remote GET /v1/seeds/{}"]);
  });
  await withRepo({ [rust]: dispatch.replace("seeds.get", "seeds_missing_v2") }, async root => {
    const facts = await inspectParity(root);
    expect(facts.unknown).toEqual(["seeds_missing_v2"]);
  });
});

test("record reads through the offline cache still need an explicit device operation", async () => {
  const cached = dispatch.replace('send_op(&session, "seeds.get", fields, timeout)',
    'read_records(state, &session, &proj, "seeds.get", fields, timeout)');
  await withRepo({ [rust]: cached }, async root => {
    const facts = await inspectParity(root);
    expect(reconcile(facts.observed, empty).missing).toEqual([]);
    expect(facts.unknown).toEqual([]);
  });
  await withRepo({ [rust]: cached.replace("seeds.get", "seeds.typo") }, async root => {
    const facts = await inspectParity(root);
    expect(facts.unknown).toEqual(["seeds.typo"]);
    expect(reconcile(facts.observed, empty).missing).toEqual(["device seeds.get"]);
  });
});

test("a backend operation needs a Windows mapping or a reason even before the UI calls it", async () => {
  const permissions = "hub/src/devices/permissions.ts";
  await withRepo({
    [permissions]: 'const adminOps = new Set(["seeds.get", "seeds.rename"]); export function auditOp(op: string) { return adminOps.has(op) ? op : "unknown_op"; }',
    [rust]: "",
    "windows/src-tauri/src/remote_ops.rs": dispatch,
  }, async root => {
    const facts = await inspectParity(root);
    expect(reconcile(facts.observed, empty).missing).toEqual(["device seeds.rename"]);
    expect(reconcile(facts.observed, { gaps: {}, exceptions: { "device seeds.rename": "Only the seed CLI may rename entries." } }))
      .toEqual({ missing: [], stale: [], invalid: [] });
  });
});

test("a resolved route exception or gap must be removed", async () => {
  await withRepo({}, async root => {
    const facts = await inspectParity(root);
    expect(facts.observed).toEqual([]);
    expect(reconcile(facts.observed, {
      gaps: { "fixture seed.json": "Run the shared seed examples." },
      exceptions: { "remote GET /v1/seeds/{}": "A different transport makes this request." },
    }).stale).toEqual(["fixture seed.json", "remote GET /v1/seeds/{}"]);
  });
});

test("Rust test functions can exercise fixtures outside an inline test module", async () => {
  await withRepo({
    [macTests]: '@Test func extra() { load("schema/fixtures/extra.json") }',
    "windows/src-tauri/src/seeds.rs": `
      #[tokio::test]
      async fn load_seeds() { include_str!("schema/fixtures/extra.json"); }
      fn production() { include_str!("schema/fixtures/ignored.json"); }
    `,
  }, async root => {
    const facts = await inspectParity(root);
    expect([...facts.usage.Windows].sort()).toEqual(["extra.json", "seed.json"]);
    expect(facts.observed).toEqual([]);
  });
});

test("NSH component tests count shared fixtures while untested app and helper files do not", async () => {
  await withRepo({
    [macTests]: '@Test func extra() { load("schema/fixtures/extra.json") }',
    "windows/tests/Reader.test.tsx": `import { test } from "nsh/test";
      test("reader", async () => load("schema/fixtures/extra.json"));
      test.skip("disabled", async () => load("schema/fixtures/ignored.json"));`,
    "windows/tests/Reader.tsx": 'load("schema/fixtures/ignored.json");',
    "windows/App.tsx": 'load("schema/fixtures/ignored.json");',
  }, async root => {
    const facts = await inspectParity(root);
    expect([...facts.usage.Windows].sort()).toEqual(["extra.json", "seed.json"]);
    expect(facts.observed).toEqual([]);
  });
});

test("the repository accounts for every detected Windows parity gap and operation", async () => {
  const facts = await inspectParity(join(import.meta.dir, ".."));
  expect(reconcile(facts.observed, registry)).toEqual({ missing: [], stale: [], invalid: [] });
  expect(facts.unknown).toEqual([]);
  // Both desktops manage the same local endpoints. Pairing never grants these operations.
  const mcp = (routes: ReadonlySet<string>) => [...routes].filter(route => / \/v1\/settings\/mcp(?:\/|$)/.test(route)).sort();
  expect(mcp(facts.mac)).toEqual(mcp(facts.win));
  expect(mcp(facts.remote.routes)).toEqual([]);
});
