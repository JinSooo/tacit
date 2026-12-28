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
  }, 60_000);
}

async function registerSetupTest() {
  const { byText, click, installDom, removeDom, render, settle, waitForPage } = await import("./testing");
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
      await waitForPage(container, ".settings-groups, .settings-picker");
      expect(selectedPanel()).toBe("General");
      await click(byText(container, ".settings-groups button", "Privacy"));
      await click(backToReading());

      for (const [action, panel, content] of [
        ["Model settings…", "AI", "Test connection"],
        ["Connect…", "AI", "Other AI tools"],
      ]) {
        await settle();
        const checklist = container.querySelector(".setup-steps");
        const button = checklist && [...checklist.querySelectorAll("button")].find(item => item.textContent === action);
        expect(button?.tabIndex).toBe(0);
        button?.focus();
        expect(document.activeElement).toBe(button);
        await click(button);
        await settle();
        expect(selectedPanel()).toBe(panel);
        expect([...container.querySelectorAll(".settings-page")].at(-1)?.textContent).toContain(content);
        await click(backToReading());
      }

      await click(sidebarSettings());
      await waitForPage(container, ".settings-groups, .settings-picker");
      expect(selectedPanel()).toBe("Privacy");
    } finally {
      await unmount();
    }
  });
}
