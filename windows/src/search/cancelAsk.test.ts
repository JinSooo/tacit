import { expect, test } from "bun:test";

if (process.env.RA_WINDOWS_CANCEL_ASK_TEST === "1") {
  await registerTests();
} else {
  // This process has other tests that mock the API.
  test("the Windows search bridge retries local results and cancels abandoned questions", () => {
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, RA_WINDOWS_CANCEL_ASK_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }, 30_000);
}

async function registerTests() {
  const { installDom } = await import("../testing");
  await installDom();
  const { mockIPC } = await import("@tauri-apps/api/mocks");
  (globalThis as { isTauri?: boolean }).isTauri = true;
  const cancelled: unknown[] = [];
  const searches: Record<string, string>[] = [];
  let connected = true, denied = false;
  let begin: (id: string) => void;
  mockIPC(async (command, raw) => {
    if (command === "hub_cancel_ask") return void cancelled.push((raw as { id: string }).id);
    const request = raw as { path?: string; query: Record<string, string> };
    if (request?.path === "/v1/records") {
      searches.push(request.query);
      if (denied) return { status: 403, body: {} };
      const local = !connected || request.query.sync_search === "1";
      return { status: 200, body: { offline: local, records: [{ id: local ? "copy" : "live" }], next_cursor: null } };
    }
    const { cancelChannel } = raw as { cancelChannel?: { onmessage: (id: string) => void } };
    if (!cancelChannel) return { status: 200, body: {} };
    begin = id => cancelChannel.onmessage(id);
    return new Promise(() => {});
  });
  const { api } = await import("../api");
  const question = { question: "When is the seed exchange?", language: "en" as const, history: [] };

  test("an explicit recheck reaches the service first, retaining local previews only when still offline", async () => {
    const filters = { source: "manual.note", from: "2026-09-01T00:00:00Z", to: "2026-09-06T00:00:00Z" };
    const query = { q: "garden", ...filters, body: "1", limit: "50" };
    const search = (retry: boolean) => api.searchRecords("garden", undefined, filters, retry);
    expect((await search(false)).records[0].id).toBe("copy");
    expect((await search(true)).records[0].id).toBe("live");
    connected = false;
    expect((await search(true)).offline).toBe(true);
    expect((await api.searchRecords("garden", "offline.12", filters, true)).offline).toBe(true);
    denied = true;
    await expect(search(true)).rejects.toMatchObject({ status: 403 });
    const recheck = { ...query, sync_search: "0" };
    expect(searches).toEqual([{ ...query, sync_search: "1" }, recheck, recheck,
      { ...query, cursor: "offline.12", sync_search: "1" }, recheck]);
  });

  test("a question is ended by its number, also when it was abandoned before it had one", async () => {
    const early = new AbortController(), late = new AbortController();
    void api.ask(question, late.signal);
    await Bun.sleep(0);
    begin("7");
    expect(cancelled).toEqual([]);
    late.abort();
    expect(cancelled).toEqual(["7"]);
    void api.ask(question, early.signal);
    await Bun.sleep(0);
    early.abort();
    begin("8");
    await Bun.sleep(0);
    expect(cancelled).toEqual(["7", "8"]);
  });
}
