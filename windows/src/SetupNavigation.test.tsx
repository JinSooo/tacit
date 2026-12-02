import { afterAll, beforeAll, expect, test } from "bun:test";

if (process.env.RA_WINDOWS_SETUP_TEST === "1") {
  await registerSetupTest();
} else {
  // Isolate App and its demo backend from other component tests' process-wide API mocks.
  test("Windows setup checklist navigation through the app", () => {
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, RA_WINDOWS_SETUP_TEST: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });
}

async function registerSetupTest() {
  const { byText, click, installDom, removeDom, render, settle } = await import("./testing");
  window.history.replaceState(null, "", "/?mock=setup&lang=en");
  const { default: App } = await import("./App");
  await import("./mock");

  beforeAll(installDom);
  afterAll(removeDom);

  test("each unfinished item opens its own settings panel and the sidebar still reopens the last selected panel", async () => {
    localStorage.clear();
    const { container, unmount } = await render(<App />);
    const sidebarSettings = () => container.querySelector('.sidebar button[aria-label="Settings"]');
    const backToReading = () => container.querySelector(".settings-groups .settings-back");
    const selectedPanel = () => container.querySelector('.settings-groups [aria-current="page"]')?.textContent;
    try {
      await settle();
      await click(sidebarSettings());
      expect(selectedPanel()).toBe("General");
      await click(byText(container, ".settings-groups button", "Privacy"));
      await click(backToReading());

      for (const [action, panel, content] of [
        ["Connect a summary model", "AI models", "Test connection"],
        ["Connect an AI tool", "AI tools", "Other AI tools"],
      ]) {
        await settle();
        const checklist = container.querySelector(".checklist");
        expect(checklist?.closest("details")?.open).toBe(true);
        expect(checklist?.querySelectorAll("li")).toHaveLength(2);
        const button = checklist && [...checklist.querySelectorAll("button")].find(item => item.textContent === action);
        expect(button?.tabIndex).toBe(0);
        button?.focus();
        expect(document.activeElement).toBe(button);
        await click(button);
        await settle();
        expect(selectedPanel()).toBe(panel);
        expect(container.querySelector(".settings-page")?.textContent).toContain(content);
        await click(backToReading());
      }

      await click(sidebarSettings());
      expect(selectedPanel()).toBe("Privacy");
    } finally {
      await unmount();
    }
  });
}
