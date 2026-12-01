import { afterAll, beforeAll, expect, test } from "bun:test";
import { installDom, removeDom, render } from "./testing";
import { Sidebar } from "./Sidebar";

beforeAll(installDom);
afterAll(removeDom);

test("the selected older project stays in view and exposes its pending confirmation", async () => {
  const ui = await render(<Sidebar route={{ page: "project", id: "old" }}
    projects={[{ id: "old", name: "种子图书馆", confirmed: 0, last_ms: 1 }]}
    lang="zh" collapsed={false} go={() => {}} toggle={() => {}} remove={() => {}} pause={() => {}} />);
  try {
    const project = ui.container.querySelector(".project-nav[aria-current='page']");
    expect(project?.textContent).toBe("种子图书馆");
    expect(project?.getAttribute("title")).toContain("还没确认");
  } finally {
    await ui.unmount();
  }
});

test("the settings toolbar leaves space above and below its full-size sidebar button", async () => {
  const styles = document.createElement("style");
  styles.textContent = await Bun.file(new URL("./styles.css", import.meta.url)).text();
  document.head.append(styles);
  const ui = await render(<div className="shell"><Sidebar route={{ page: "timeline" }} projects={[]} settings={{ panel: "sources", select() {}, back() {} }}
    lang="zh" collapsed={false} go={() => {}} toggle={() => {}} remove={() => {}} pause={() => {}} /></div>);
  try {
    const toolbar = ui.container.querySelector(".window-toolbar")!;
    const button = getComputedStyle(toolbar.querySelector("button")!);
    const toolbarHeight = parseFloat(getComputedStyle(toolbar.parentElement!).gridTemplateRows);
    expect(ui.container.querySelector("aside .settings-groups [aria-current]")?.textContent).toBe("数据源");
    expect(ui.container.querySelectorAll("nav")).toHaveLength(1);
    expect(parseFloat(button.blockSize)).toBeGreaterThanOrEqual(32);
    expect(toolbarHeight - parseFloat(button.blockSize)).toBeGreaterThanOrEqual(12);
  } finally {
    styles.remove();
    await ui.unmount();
  }
});
