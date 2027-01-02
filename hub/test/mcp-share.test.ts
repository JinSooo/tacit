import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as files from "../src/file-operations.ts";
import { McpAccess } from "../src/mcp-access.ts";
import { McpShare, windowsServiceCLI } from "../src/mcp-share.ts";
import { networkDenied, setup } from "./helpers.ts";

test("Windows finds the CLI beside the registered service, never from a command argument or relative path", () => {
  expect(windowsServiceCLI('"D:\\自选 程序\\Tailscale\\tailscaled.exe" --state=default'))
    .toBe("D:\\自选 程序\\Tailscale\\tailscale.exe");
  expect(windowsServiceCLI("C:\\Apps\\TAILSCALED.EXE")).toBe("C:\\Apps\\tailscale.exe");
  for (const bad of ["tailscaled.exe", "D:tools\\tailscaled.exe", "\\\\network\\app\\tailscaled.exe",
    "C:\\tools\\other.exe D:\\apps\\tailscaled.exe", "C:\\%USERPROFILE%\\tailscaled.exe",
    '"..\\bin\\tailscaled.exe"', "D:\\work\\..\\tools\\tailscaled.exe", '"D:\\bin\\tailscaled.exe"other']) {
    expect(windowsServiceCLI(bad)).toBeUndefined();
  }
});

// Exercise a real foreground child, never the developer's Tailscale daemon.
// The script emits the CLI banner and ServeStatus JSON for a fictional node.
describe.skipIf(process.platform === "win32" || await networkDenied())("private MCP sharing", () => {
  let ctx: ReturnType<typeof setup>, service: McpAccess, share: McpShare;
  let url: string, host: string, secret: string, id: string;
  const path = (file: string) => join(ctx.dir, file);
  const manage = async (method: string, suffix: string, body?: unknown) => {
    const route = "/v1/settings/mcp" + suffix;
    const response = await service.manage(new Request("http://127.0.0.1" + route, { method,
      headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), route);
    return await response.json() as any;
  };
  const sharing = (enabled: boolean) => manage("PUT", "/sharing", { enabled });
  const restart = async (mode = "") => {
    await service.stop();
    writeFileSync(path("mode"), mode);
    share = new McpShare(() => path("test-cli"));
    service = new McpAccess(ctx.db, ctx.dir, ctx.config.token, { sharing: share });
  };
  const settled = async () => {
    for (let i = 0; i < 200 && share.status().starting; i++) await Bun.sleep(10);
    expect(share.status().starting).toBeFalse();
    return (await manage("GET", "")).sharing;
  };
  const post = (headers: Record<string, string> = {}) => fetch(url, { method: "POST", headers: {
    "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + secret, ...headers,
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }) });
  const proxy = () => ({ host, "x-forwarded-host": host, "x-forwarded-proto": "https" });
  beforeEach(async () => {
    ctx = setup();
    share = new McpShare(() => path("test-cli"));
    service = new McpAccess(ctx.db, ctx.dir, ctx.config.token, { sharing: share });
    ({ secret, id } = await manage("POST", "/keys", { name: "Study" }));
    url = (await manage("GET", "")).url;
    const port = new URL(url).port;
    host = "orchard.example.ts.net:" + port;
    writeFileSync(path("test-cli"), `#!/bin/sh
exec "${process.execPath}" --no-env-file "${path("fake.ts")}" "$@"
`, { mode: 0o700 });
    writeFileSync(path("fake.ts"), `
      import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2), host = "${host}", port = "${port}";
      const active = existsSync("running");
      const mode = existsSync("mode") ? readFileSync("mode", "utf8") : "";
      // Without a terminal the macOS app may open its GUI and emit no CLI output.
      // Model that for both status checks and the foreground Serve process.
      if (mode === "mac-app" && process.env.TAILSCALE_BE_CLI !== "1") process.exit(0);
      if (args.join(" ") === "status --json --peers=false") {
        console.log(JSON.stringify({ BackendState: mode === "offline" ? "Stopped" : "Running",
          Version: mode === "old" ? "1.50.0" : "1.104.5",
          Self: { DNSName: mode === "changed" ? "orchard.other.ts.net." : host.split(":")[0] + "." } }));
      } else if (args.join(" ") === "serve status --json") {
        const serve = { TCP: { [port]: { HTTPS: true } },
          Web: { [host]: { Handlers: { "/": { Proxy: mode === "wrong" ? "http://127.0.0.1:42" : "http://127.0.0.1:" + port } } } } };
        console.log(JSON.stringify(active ? { Foreground: { own: serve }, AllowFunnel: { [host]: mode === "public" } }
          : mode === "nested" ? { Foreground: { other: serve } } : mode === "busy" ? serve : null));
      } else if (args.join(" ") === "serve --https=" + port + " http://127.0.0.1:" + port) {
        process.on("SIGTERM", () => {
          if (mode === "slow") writeFileSync("stopping", "");
          setTimeout(() => { unlinkSync("running"); writeFileSync("stopped", ""); process.exit(0); }, mode === "slow" ? 250 : 0);
        });
        writeFileSync("starting", String(process.pid));
        renameSync("starting", "running");
        if (mode !== "block") console.log("Available within your tailnet:\\n\\nhttps://" + host + "/\\n|-- proxy http://127.0.0.1:" + port);
        setInterval(() => { if (existsSync("interrupt")) { unlinkSync("running"); process.exit(1); } }, 10);
      } else {
        writeFileSync("unexpected", "unexpected command"); process.exit(1);
      }
    `);
  });
  afterEach(async () => {
    await service.stop();
    try { expect(existsSync(path("unexpected"))).toBeFalse(); }
    finally { ctx.cleanup(); }
  });
  test.skipIf(process.platform !== "darwin")("the Mac app runs Tailscale in CLI mode without a terminal", async () => {
    writeFileSync(path("mode"), "mac-app");
    expect(await sharing(true)).toMatchObject({ sharing: { url: "https://" + host + "/mcp" } });
    expect((await post(proxy())).status).toBe(200);
    expect((await sharing(false)).sharing.url).toBeUndefined();
  });
  test("an explicit share accepts its HTTPS host, rejects Funnel and stale forwarded requests after stop", async () => {
    expect((await post(proxy())).status).toBe(421);
    const state = await sharing(true);
    expect(state.sharing?.url).toBe("https://" + host + "/mcp");
    expect((await post(proxy())).status).toBe(200);
    expect((await post({ ...proxy(), "x-forwarded-proto": "http" })).status).toBe(421);
    expect((await post({ ...proxy(), "tailscale-funnel-request": "?1" })).status).toBe(403);
    expect((await post({ ...proxy(), "x-forwarded-host": "other.example.test" })).status).toBe(421);
    expect((await sharing(false)).sharing.url).toBeUndefined();
    expect((await post(proxy())).status).toBe(421);
    expect((await post({ ...proxy(), host: new URL(url).host })).status).toBe(421);
    expect((await post()).status).toBe(200);
  });
  test("only a successful opt-in restores the same private route, explicit stop survives restart", async () => {
    await restart();
    expect((await settled()).enabled).toBeFalse();
    expect(existsSync(path("running"))).toBeFalse();
    expect((await sharing(true)).sharing.url).toBe("https://" + host + "/mcp");
    const other = await manage("POST", "/keys", { name: "Reader" });
    await manage("DELETE", "/keys/" + other.id);
    await restart();
    expect(await settled()).toMatchObject({ enabled: true, url: "https://" + host + "/mcp" });
    expect((await post(proxy())).status).toBe(200);
    expect((await sharing(false)).sharing.enabled).toBeFalse();
    await restart();
    expect((await settled()).url).toBeUndefined();
    expect((await post(proxy())).status).toBe(421);
    expect((await post()).status).toBe(200);
  });
  test("a different tailnet cannot inherit a share or even start a Serve process", async () => {
    expect((await sharing(true)).sharing.url).toBeTruthy();
    await restart("changed");
    expect(await settled()).toMatchObject({ enabled: true, error: "share_host_changed" });
    expect(existsSync(path("running"))).toBeFalse();
    expect((await post(proxy())).status).toBe(421);
    expect((await sharing(false)).sharing.enabled).toBeFalse();
    await restart();
    expect((await settled()).url).toBeUndefined();
  });
  test("a delayed Tailscale login recovers without blocking local queries", async () => {
    await sharing(true);
    await restart("offline");
    expect(await settled()).toMatchObject({ enabled: true, error: "share_offline" });
    expect((await post()).status).toBe(200);
    expect((await post(proxy())).status).toBe(421);
    writeFileSync(path("mode"), "");
    for (let i = 0; i < 160 && !share.host; i++) await Bun.sleep(20);
    expect(share.host).toBe(host);
    expect((await post(proxy())).status).toBe(200);
  });
  test("last revocation cancels an automatic start and a new key never inherits it", async () => {
    await sharing(true);
    await restart("block");
    for (let i = 0; i < 150 && !existsSync(path("running")); i++) await Bun.sleep(10);
    expect(existsSync(path("running"))).toBeTrue();
    const removed = await manage("DELETE", "/keys/" + id);
    expect(removed.sharing.enabled).toBeFalse();
    expect(removed.url).toBeUndefined();
    await manage("POST", "/keys", { name: "Next" });
    await restart();
    expect((await settled()).enabled).toBeFalse();
    expect(share.host).toBeUndefined();
  });
  test("an incompatible CLI or first failed start does not opt in", async () => {
    writeFileSync(path("mode"), "old");
    expect((await sharing(true)).error).toBe("tailscale_outdated");
    writeFileSync(path("mode"), "offline");
    expect((await sharing(true)).error).toBe("share_offline");
    await restart();
    expect((await settled()).enabled).toBeFalse();
    expect(existsSync(path("running"))).toBeFalse();
  });
  test("failed persistence closes the live route and tells the user when stop needs retry", async () => {
    const replacementError = () => { throw new Error("write denied"); };
    const save = spyOn(files, "replaceFile").mockImplementationOnce(replacementError);
    try { expect((await sharing(true)).error).toBe("share_save_failed"); }
    finally { save.mockRestore(); }
    expect((await post(proxy())).status).toBe(421);
    await restart();
    expect((await settled()).enabled).toBeFalse();
    expect((await sharing(true)).sharing.enabled).toBeTrue();
    const stop = spyOn(files, "replaceFile").mockImplementationOnce(replacementError);
    try { expect((await sharing(false)).error).toBe("share_stop_unconfirmed"); }
    finally { stop.mockRestore(); }
    expect((await post(proxy())).status).toBe(421);
    expect((await sharing(false)).sharing.enabled).toBeFalse();
    await restart();
    expect((await settled()).enabled).toBeFalse();
  });
  test("an unconfirmed opt-in is rolled back, an unconfirmed stop never reopens the current route", async () => {
    const flushError = () => { throw new Error("flush failed"); };
    const enable = spyOn(files, "syncDirectory").mockImplementationOnce(flushError);
    try { expect((await sharing(true)).error).toBe("share_save_failed"); }
    finally { enable.mockRestore(); }
    expect((await post(proxy())).status).toBe(421);
    await restart();
    expect((await settled()).enabled).toBeFalse();
    expect((await sharing(true)).sharing.enabled).toBeTrue();
    const disable = spyOn(files, "syncDirectory").mockImplementationOnce(flushError);
    try { expect((await sharing(false)).error).toBe("share_stop_unconfirmed"); }
    finally { disable.mockRestore(); }
    expect((await post(proxy())).status).toBe(421);
    await restart();
    expect((await settled()).enabled).toBeFalse();
  });
  test("a busy local port cannot start Serve and a user can cancel recovery before the port returns", async () => {
    expect((await sharing(true)).sharing.enabled).toBeTrue();
    await service.stop();
    const busy = Bun.serve({ hostname: "127.0.0.1", port: Number(new URL(url).port), fetch: () => new Response() });
    try {
      await restart();
      expect(await settled()).toMatchObject({ enabled: true, starting: false });
      expect(existsSync(path("running"))).toBeFalse();
      expect((await sharing(false)).sharing.enabled).toBeFalse();
    } finally { await busy.stop(true); }
    expect((await manage("POST", "/retry", {})).url).toBe(url);
    expect((await post(proxy())).status).toBe(421);
    await restart();
    expect((await settled()).enabled).toBeFalse();
  });
  test("changing the library binding never starts an old share", async () => {
    expect((await sharing(true)).sharing.enabled).toBeTrue();
    await service.stop();
    writeFileSync(path("hub-binding.json"), JSON.stringify({ version: 1, phase: "local", target: "local", generation: 1 }));
    await restart();
    const state = await manage("GET", "");
    expect(state.keys).toHaveLength(0);
    expect(state.sharing).toMatchObject({ enabled: false, starting: false });
    expect(existsSync(path("running"))).toBeFalse();
  });
  test("stop rejects requests immediately and rapid restart waits for the old forwarder", async () => {
    writeFileSync(path("mode"), "slow");
    expect((await sharing(true)).sharing.url).toBeTruthy();
    const stopped = sharing(false);
    for (let i = 0; i < 100 && !existsSync(path("stopping")); i++) await Bun.sleep(5);
    expect(existsSync(path("stopping"))).toBeTrue();
    expect(share.host).toBeUndefined();
    expect((await post(proxy())).status).toBe(421);
    const again = sharing(true);
    await stopped;
    expect((await again).sharing?.url).toBe("https://" + host + "/mcp");
    expect((await post(proxy())).status).toBe(200);
    expect((await sharing(false)).sharing.url).toBeUndefined();
    expect(existsSync(path("running"))).toBeFalse();
  });
  for (const mode of ["busy", "nested", "wrong", "public"]) {
    test("refuses " + mode + " routes and never resets existing configuration", async () => {
      writeFileSync(path("mode"), mode);
      const occupied = mode === "busy" || mode === "nested";
      expect((await sharing(true)).error).toBe(occupied ? "share_port_busy" : "share_unavailable");
      expect(existsSync(path("stopped"))).toBe(!occupied);
      expect(existsSync(path("running"))).toBeFalse();
      expect(share.host).toBeUndefined();
      expect((await post(proxy())).status).toBe(421);
    });
  }
  test("a lost forwarder withdraws the URL and reconnects to the authorized host", async () => {
    expect((await sharing(true)).sharing?.url).toBeTruthy();
    writeFileSync(path("interrupt"), "");
    for (let i = 0; i < 150 && share.host; i++) await Bun.sleep(10);
    expect(share.status()).toMatchObject({ interrupted: true, starting: false });
    expect((await post(proxy())).status).toBe(421);
    expect((await post()).status).toBe(200);
    unlinkSync(path("interrupt"));
    for (let i = 0; i < 160 && !share.host; i++) await Bun.sleep(20);
    expect(share.host).toBe(host);
    expect((await post(proxy())).status).toBe(200);
  });
  test("revoking the last key while starting cancels the foreground process", async () => {
    writeFileSync(path("mode"), "block");
    const pending = sharing(true);
    for (let i = 0; i < 150 && !existsSync(path("running")); i++) await Bun.sleep(10);
    expect(readFileSync(path("running"), "utf8")).toMatch(/^\d+$/);
    expect((await manage("DELETE", "/keys/" + id)).keys).toHaveLength(0);
    expect((await pending).error).toBe("share_unavailable");
    for (let i = 0; i < 150 && !existsSync(path("stopped")); i++) await Bun.sleep(10);
    expect(existsSync(path("stopped"))).toBeTrue();
    expect(share.status()).toMatchObject({ starting: false, interrupted: false });
    expect(share.host).toBeUndefined();
    await expect(fetch(url)).rejects.toThrow();
  });
});
