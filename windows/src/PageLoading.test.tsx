import { expect, mock, test } from "bun:test";
import { act } from "react";
import type { WindowTarget } from "./panel/target";

if (process.env.RA_WINDOWS_PAGE_LOAD === "1") {
  await register();
} else {
  // The module cache and Tauri bridge must start empty, independent of other component tests.
  test("cold reader navigation", () => {
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, RA_WINDOWS_PAGE_LOAD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }, 30_000);
}

async function register() {
  const { byText, click, deferred, render, waitForPage } = await import("./testing");
  const { mockIPC, clearMocks } = await import("@tauri-apps/api/mocks");
  const { emit } = await import("@tauri-apps/api/event");
  const { toDayKey } = await import("./dates");
  const { pageModule } = await import("./ui/pageModule");
  (globalThis as typeof globalThis & { isTauri?: boolean }).isTauri = true;

  // Pause only the import. Render the real pages and run their effects against synthetic data.
  let gate = deferred<void>();
  let pending: Promise<object>;
  const load = mock((read: () => Promise<object>) => pending = gate.promise.then(read));
  mock.module("./ui/pageModule", () => ({ pageModule: (read: () => Promise<object>) => pageModule(() => load(read)) }));
  const { default: App } = await import("./App");
  const { mockCommand } = await import("./mock");

  test("cold pages keep the reader visible, follow the latest tray request and allow retry and cancellation", async () => {
    const firstTarget = deferred<WindowTarget>();
    let target: WindowTarget | Promise<WindowTarget> | null = firstTarget.promise;
    let checks = 0;
    const open = async (next: WindowTarget) => {
      target = next;
      await act(async () => emit("window-target"));
    };
    mockIPC((command, args) => {
      if (command === "take_window_target") { const next = target; target = null; return next; }
      if (command === "take_agent_link" || command === "set_reader_title") return null;
      if (command === "check_update") checks++;
      return mockCommand(command, args);
    }, { shouldMockEvents: true });
    const { container, unmount } = await render(<App />);
    try {
      const reader = () => container.querySelector("[data-reader-active] .timeline");
      const initial = reader()!;
      expect(initial.querySelector(".date-button")).toBeTruthy();
      expect(load).not.toHaveBeenCalled();
      const button = container.querySelector<HTMLButtonElement>(".settings-entry")!;
      button.focus();
      expect(load).toHaveBeenCalledTimes(1);
      expect(container.querySelector("main[aria-busy]")).toBeNull();
      await act(async () => firstTarget.resolve({ page: "update" }));
      expect(container.querySelector(".settings-groups [aria-current]")?.textContent).toBe("General");
      expect(container.querySelector("main[aria-busy=true]")).toBeTruthy();
      expect(reader()).toBeNull();
      expect(checks).toBe(1);
      await act(async () => gate.reject(new Error("fixture import error")));
      expect(container.querySelector(".settings-page .load-failed")?.textContent).toContain("Retry");
      gate = deferred<void>();
      await click(container.querySelector(".settings-page .load-failed button"));
      await click(container.querySelector(".settings-back"));
      expect(document.activeElement).toBe(button);
      await click(button);
      expect(document.activeElement).toBe(button);
      expect(reader()).toBe(initial);
      expect(container.querySelector("main[aria-busy=true]")).toBeTruthy();
      await open({ page: "timeline" });
      expect(container.querySelector("main[aria-busy]")).toBeNull();
      expect(reader()).toBe(initial);
      await act(async () => {
        target = { page: "backend" };
        await emit("window-target");
        target = { page: "timeline" };
        await emit("window-target");
      });
      expect(container.querySelector("main")?.hasAttribute("aria-busy")).toBe(false);
      await open({ page: "update" });
      await open({ page: "agentReads" });
      expect(reader()).toBe(initial);
      expect(container.querySelector(".settings-groups")).toBeNull();
      expect(load).toHaveBeenCalledTimes(2);
      await act(async () => gate.resolve());
      await waitForPage(container, '.settings-page[aria-label="What AI has read"]');
      const selected = container.querySelector('.settings-groups [aria-current="page"]');
      expect(selected?.textContent).toBe("Privacy");
      expect(document.activeElement).toBe(selected);
      expect(container.querySelector("main[aria-busy]")).toBeNull();
      expect(reader()).toBeNull();
      await click(byText(container, ".settings-groups button", "General"));
      expect(checks).toBe(2);
      expect(container.textContent).not.toContain("Up to date");
      await click(container.querySelector(".settings-back"));
      expect(document.activeElement).toBe(button);
      expect(reader()).toBe(initial);

      gate = deferred<void>();
      const all = initial.querySelector<HTMLButtonElement>(".timeline-footer button.link")!;
      all.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      expect(load).toHaveBeenCalledTimes(3);
      await click(all);
      expect(initial.getAttribute("aria-busy")).toBe("true");
      expect(all.isConnected).toBe(true);
      await open({ page: "record", id: "today-seed", date: toDayKey() });
      expect(reader()).toBe(initial);
      expect(initial.getAttribute("aria-busy")).toBe("true");
      expect(initial.querySelector(".date-button")).toBeTruthy();
      expect(initial.querySelector(".timeline-content")).toBeNull();
      await act(async () => gate.reject(new Error("fixture import error")));
      expect(initial.querySelector(".load-failed")?.textContent).toContain("Retry");
      expect(initial.textContent).not.toContain("fixture import error");
      gate = deferred<void>();
      await click(initial.querySelector(".load-failed button"));
      await open({ page: "timeline" });
      await act(async () => {
        gate.resolve();
        await pending;
      });
      expect(initial.hasAttribute("aria-busy")).toBe(false);
      expect(container.querySelector(".is-detailed")).toBeNull();
      await open({ page: "record", id: "today-seed", date: toDayKey() });
      await waitForPage(container, ".detailed-day .history-inspector h2");
      expect(container.querySelector(".history-inspector h2")?.textContent).toContain("seed exchange");
      await click(container.querySelector('button[aria-label="Back to Simple"]'));
      expect(container.querySelector(".is-detailed")).toBeNull();
      expect(load).toHaveBeenCalledTimes(4);
    } finally {
      gate.resolve();
      await unmount();
      clearMocks();
    }
  });
}
