import { test, open, expect } from "nsh/test";
const size = { platform: "windows", width: 1200, height: 910 } as const;

test("a failed model test masks the new key, a retry writes one tested credential and reopening is blank", async () => {
  const a = await open("./Models.tsx", size);
  await a.waitFor("id:settings-models");
  await a.press("id:settings-models");
  await a.waitFor("id:model-minute");
  await a.clear("id:model-minute");
  await a.type("id:model-minute", "example-failure");
  await a.press("id:edit-key");
  await a.type("id:model-key", "synthetic-placeholder");
  await a.press("id:accept-key");
  await a.waitFor("待测试");
  await a.press("id:apply-models");
  await a.waitFor("rejected 1");
  await a.press("id:model-reason");
  expect(a.texts().join("")).not.toContain("synthetic-placeholder");
  expect(a.texts().join("")).toContain("ignored ••••");
  await a.clear("id:model-minute");
  await a.type("id:model-minute", "example-retry");
  await a.press("id:apply-models");
  await a.waitFor("saved 2 / 1 / example-retry,example-retry,example-retry,example-retry");
  await a.press("id:edit-key");
  expect(a.value("id:model-key")).toBe("");
});
test("changing a model destination drops pending credentials and cannot reuse the old server key", async () => {
  const a = await open("./Models.tsx", size);
  await a.waitFor("id:settings-models");
  await a.press("id:settings-models");
  await a.waitFor("id:edit-key");
  await a.press("id:edit-key");
  await a.type("id:model-key", "invalid");
  await a.press("id:accept-key");
  expect(a.texts().join("")).toContain("8–1024");
  await a.clear("id:model-key");
  await a.type("id:model-key", "synthetic-placeholder");
  await a.press("id:accept-key");
  await a.waitFor("待测试");
  await a.clear("id:model-endpoint");
  await a.type("id:model-endpoint", "https://other.example.org/v1");
  expect(a.value("id:model-endpoint")).toBe("https://other.example.org/v1");
  expect(a.texts()).not.toContain("待测试");
  expect(a.texts()).not.toContain("已设置");
  expect(a.texts()).toContain("no writes");
  await a.press("id:undo-models");
  await a.waitFor("已设置");
});
test("vision can be configured independently and shared models are checked only once", async () => {
  const a = await open("./Models.tsx", size);
  await a.waitFor("id:ai-tasks");
  await a.press("id:ai-tasks");
  await a.press("id:settings-modelTask-vision");
  await a.waitFor("id:model-vision");
  await a.clear("id:model-vision");
  await a.type("id:model-vision", "new-image");
  await a.press("id:apply-models");
  await a.waitFor("saved 0 / 0 / example-notebook,example-notebook,example-notebook,new-image");
  await a.press("id:toggle-group");
  await a.press("id:apply-models");
  await a.waitFor("saved 1 / 0 / new-image,new-image,new-image,new-image");
});
test("provider search spans categories and leaving cancels a pending authorization", async () => {
  const a = await open("./Models.tsx", size);
  await a.waitFor("id:change-service");
  await a.press("id:change-service");
  await a.waitFor("id:find-provider");
  await a.type("id:find-provider", "OpenRouter");
  await a.press("id:provider-openrouter");
  await a.waitFor("id:edit-key");
  await a.press("id:edit-key");
  await a.press("id:authorize-router");
  await a.waitFor("authorized");
  await a.press("back");
  await a.waitFor("cancelled draft");
});
test("removing a stored key is cancellable and pauses the affected tasks", async () => {
  const a = await open("./Models.tsx", size);
  await a.waitFor("id:settings-models");
  await a.press("id:settings-models");
  await a.waitFor("id:remove-key");
  await a.press("id:remove-key");
  expect(a.texts().join("")).toContain("任务会暂停整理");
  await a.press("取消");
  expect(a.texts()).toContain("no writes");
  await a.press("id:remove-key");
  await a.press("id:confirm-remove-key");
  await a.waitFor("deleted stored key");
});
test("agent setup explains non-private access before connection, then requires confirmation to disconnect", async () => {
  const a = await open("./Models.tsx", size);
  await a.waitFor("id:settings-agentTool-claude-code");
  await a.press("id:settings-agentTool-claude-code");
  await a.waitFor("id:connect-agent");
  expect(a.texts().join("")).toContain("非私密记录");
  await a.press("id:connect-agent");
  await a.waitFor("connected true");
  await a.waitFor("id:disconnect-agent");
  await a.press("id:disconnect-agent");
  expect(a.texts()).toContain("connected true");
  await a.press("id:confirm-agent");
  await a.waitFor("connected false");
  await a.waitFor("id:settings-agentInstructions");
  await a.press("id:settings-agentInstructions");
  await a.waitFor("id:manual-command");
  expect(a.texts().join("")).toContain("mcpServers");
  await a.press("id:manual-command");
  expect(a.texts().join("")).toContain("参数");
});
test("MCP URL access separates local, Tailscale and SSH and confirms individual revocation", async () => {
  const a = await open("./Models.tsx", size);
  await a.waitFor("id:settings-mcpAccess");
  await a.press("id:settings-mcpAccess");
  await a.waitFor("id:mcp-create");
  expect(a.texts().join("")).not.toContain("127.0.0.1");
  expect(a.texts().join("")).not.toContain("ts.net");
  await a.press("id:mcp-create");
  await a.waitFor("id:mcp-name");
  expect(a.texts().join("")).toContain("非私密记录");
  await a.type("id:mcp-name", "Tablet");
  await a.press("id:mcp-confirm-create");
  await a.waitFor("id:mcp-done");
  expect(a.texts()).toContain("密钥已复制");
  await a.press("id:mcp-done");
  await a.waitFor("id:mcp-copy-local");
  expect(a.texts()).toContain("Tablet");
  expect(a.texts().join("")).not.toContain("ts.net");
  expect(a.texts().join("")).toContain("所有有效密钥");
  expect(a.texts().join("")).toContain("公开设备域名");
  expect(a.texts().join("")).toContain("自动恢复");
  await a.press("id:mcp-share");
  await a.waitFor("id:mcp-copy-shared");
  expect(a.texts()).toContain("https://orchard.example.ts.net:49155/mcp");
  await a.press("id:mcp-help");
  expect(a.texts().join("")).toContain("MagicDNS");
  expect(a.texts().join("")).toContain("example.ts.net");
  await a.press("id:mcp-stop");
  await a.waitFor("id:mcp-share");
  expect(a.texts().join("")).not.toContain("ts.net");
  expect(a.texts()).toContain("http://127.0.0.1:49155/mcp");
  await a.press("id:mcp-ssh");
  expect(a.texts().join("")).toContain("-L 127.0.0.1:49155:127.0.0.1:49155");
  await a.press("id:mcp-revoke-1");
  await a.press("取消");
  expect(a.texts()).toContain("Tablet");
  await a.press("id:mcp-revoke-1");
  await a.press("id:mcp-confirm-revoke");
  await a.waitFor("创建密钥后生成地址");
  expect(a.texts()).not.toContain("Tablet");
  expect(a.texts().join("")).not.toContain("127.0.0.1");
});
test("an unavailable agent list does not hide local URL management", async () => {
  const a = await open("./Models.tsx", { ...size, host: { params: { agentFailure: true } } });
  await a.waitFor("id:settings-mcpAccess");
  await a.press("id:settings-mcpAccess");
  await a.waitFor("id:mcp-create");
});
test("MCP shows the live route without a stale connection error after a failed manual retry", async () => {
  const a = await open("./Models.tsx", {
    ...size, host: { params: { restoreError: "share_offline", recoverAfterRetry: true } },
  });
  await a.waitFor("id:settings-mcpAccess");
  await a.press("id:settings-mcpAccess");
  await a.waitFor("id:mcp-reconnect");
  await a.press("id:mcp-reconnect");
  await a.waitFor("id:mcp-copy-shared");
  expect(a.texts().join("")).not.toContain("请在这台电脑上连接 Tailscale");
});
test("English recovery on a narrow screen offers retry and stop while the network is offline", async () => {
  const a = await open("./Models.tsx", { platform: "windows", width: 665, height: 610,
    host: { params: { english: true, restoreError: "share_offline" } } });
  await a.waitFor("id:settings-mcpAccess");
  await a.press("id:settings-mcpAccess");
  await a.waitFor("id:mcp-reconnect");
  expect(a.texts()).toContain("Connect to Tailscale on this computer.");
  expect(a.texts()).toContain("Stop sharing");
  await a.press("id:mcp-stop");
  await a.waitFor("id:mcp-share");
  expect(a.texts().join("")).toContain("Sharing resumes after a restart");
});
for (const platform of ["macos", "windows"] as const) {
  test(platform + " remote connections show where to manage keys without calling a local-only API", async () => {
    const a = await open("./Models.tsx", { ...size, platform, host: { params: { remote: true, mac: platform === "macos" } } });
    await a.waitFor("id:settings-mcpAccess");
    await a.press("id:settings-mcpAccess");
    await a.waitFor("请在保存记录的电脑上打开「设置 → AI → MCP 服务地址」。");
    expect(a.texts()).not.toContain("unexpected local call");
    expect(a.texts()).not.toContain("创建密钥");
  });
  test(platform + " a failed automatic start can be disabled without a working URL", async () => {
    const a = await open("./Models.tsx", { platform, width: 710, height: 640,
      host: { params: { mac: platform === "macos", restoreError: "share_host_changed" } } });
    await a.waitFor("id:settings-mcpAccess");
    await a.press("id:settings-mcpAccess");
    await a.waitFor("id:mcp-stop");
    expect(a.texts().join("")).toContain("域名已更改");
    expect(a.texts().join("")).not.toContain("https://");
    await a.press("id:mcp-stop");
    await a.waitFor("id:mcp-share");
    expect(a.texts().join("")).toContain("127.0.0.1");
  });
}

test("failed MCP clipboard writes explain recovery and leave the new key revocable", async () => {
  const a = await open("./Models.tsx", { ...size, width: 710, height: 640 });
  await a.waitFor("id:settings-mcpAccess");
  await a.press("id:settings-mcpAccess");
  await a.waitFor("id:mcp-create");
  await a.press("id:mcp-create");
  await a.type("id:mcp-name", "Blocked clipboard");
  await a.press("id:mcp-confirm-create");
  await a.waitFor("id:mcp-done");
  expect(a.texts()).toContain("密钥未复制");
  expect(a.texts().join("")).toContain("撤销后重新创建");
  await a.press("id:mcp-done");
  await a.waitFor("id:mcp-revoke-1");
  await a.press("id:mcp-revoke-1");
  await a.press("id:mcp-confirm-revoke");
  await a.waitFor("创建密钥后生成地址");
});

for (const platform of ["macos", "windows"] as const) {
  test(platform + " shows the actual MCP key state after an unconfirmed save without resubmitting", async () => {
    const a = await open("./Models.tsx", { platform, width: 710, height: 640 });
    await a.waitFor("id:settings-mcpAccess");
    await a.press("id:settings-mcpAccess");
    await a.waitFor("id:mcp-create");
    await a.press("id:mcp-create");
    await a.type("id:mcp-name", "Unconfirmed");
    await a.press("id:mcp-confirm-create");
    await a.waitFor("id:mcp-done");
    expect(a.texts()).toContain("密钥未复制");
    expect(a.texts().join("")).toContain("撤销后重新创建");
    expect(a.texts()).not.toContain("创建并复制");
    await a.press("id:mcp-done");
    await a.waitFor("id:mcp-revoke-1");
    await a.press("id:mcp-revoke-1");
    await a.press("id:mcp-confirm-revoke");
    await a.waitFor("id:mcp-done");
    expect(a.texts()).toContain("密钥已停用");
    expect(a.texts().join("")).toContain("重启后台后");
    expect(a.texts()).not.toContain("撤销密钥？");
    await a.press("id:mcp-done");
    await a.waitFor("创建密钥后生成地址");
    expect(a.texts()).not.toContain("Unconfirmed");
  });
}

test("token limits validate decimals and save as whole tokens", async () => {
  const a = await open("./Models.tsx", size);
  await a.waitFor("id:settings-schedule");
  await a.press("id:settings-schedule");
  await a.waitFor("id:usage-limit");
  expect(a.texts().join("")).toContain("近 7 天日均");
  await a.press("id:usage-limit");
  await a.press("自定义");
  await a.type("id:limit", "2.14001");
  expect(a.value("id:limit")).toBe("2.14001");
  await a.press("id:save-limit");
  await a.waitFor("用量上限请填大于 0 的数字，最多四位小数。");
  await a.clear("id:limit");
  await a.type("id:limit", "2.1401");
  expect(a.value("id:limit")).toBe("2.1401");
  await a.press("id:save-limit");
  await a.waitFor("limit 21401");
});
