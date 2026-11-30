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
