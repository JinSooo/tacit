import { expect, test } from "bun:test";

if (process.env.RA_WINDOWS_CANCEL_ASK_TEST === "1") {
  await registerTests();
} else {
  // This process has other tests that mock the API.
  test("leaving a question ends it in the backend too", () => {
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
  let begin: (id: string) => void;
  mockIPC(async (command, raw) => {
    if (command === "hub_cancel_ask") return void cancelled.push((raw as { id: string }).id);
    const { cancelChannel } = raw as { cancelChannel?: { onmessage: (id: string) => void } };
    if (!cancelChannel) return { status: 200, body: {} };
    begin = id => cancelChannel.onmessage(id);
    return new Promise(() => {});
  });
  const { api } = await import("../api");
  const question = { question: "When is the seed exchange?", language: "en" as const, history: [] };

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
