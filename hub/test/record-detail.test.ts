import { expect, test } from "bun:test";
import { DeviceClient } from "../src/devices/client.ts";
import { suite } from "../src/devices/envelope.ts";
import { recordDetailFixture, sentence } from "./record-detail-fixture.ts";

test("real HTTP scopes exact quotes and minimal read history to the public record family", async () => {
  const hub = await recordDetailFixture();
  try {
    const { id } = hub.original, version = hub.old.id, start = hub.old.body.indexOf(sentence);
    const quote = { record_id: id, version_id: version, start, end: start + sentence.length };
    const quotePath = "/v1/records/" + id + "/quote";
    const getQuote = (changes: Record<string, unknown> = {}, token?: string) => hub.call(quotePath + "?" +
      new URLSearchParams(Object.entries({ ...quote, ...changes }).map(([key, value]) => [key, String(value)])), token);
    const audit = "/v1/records/" + id + "/agent-reads";
    const response = await getQuote();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ record_id: id, version_id: version, text: sentence, source: hub.original.source,
      t_start: hub.original.t_start, version_source: hub.old.source, version_time: hub.old.t_start });
    expect((await getQuote({ start: start + 1 })).status).toBe(400); // splits the emoji's surrogate pair
    expect((await getQuote({ end: start + 4097 })).status).toBe(400);
    expect((await getQuote({ version_id: hub.unrelated.id })).status).toBe(404);
    expect((await getQuote({}, hub.agentToken)).status).toBe(403);
    expect((await hub.call(audit, hub.agentToken)).status).toBe(403);
    expect((await hub.call(audit, "expired-synthetic-token")).status).toBe(401);
    expect((await hub.call(audit + "?limit=51")).status).toBe(400);
    const first = await (await hub.call(audit + "?limit=1")).json();
    expect(first.reads).toEqual([{ tool: "current-read", kind: "get", at: expect.any(String) }]);
    const next = await (await hub.call(audit + "?cursor=" + first.next_cursor)).json();
    expect(next).toEqual({ reads: [
      { tool: "claude-code", kind: "get", at: expect.any(String) },
      { tool: "codex", kind: "search", at: expect.any(String) },
    ], next_cursor: null });
    const full = await (await hub.call(audit)).json();
    expect(await (await hub.call("/v1/records/" + version + "/agent-reads")).json()).toEqual(full);
    for (const record of [hub.unrelated.id, hub.appended]) {
      const other = "/v1/records/" + record + "/agent-reads";
      expect(await (await hub.call(other)).json()).toEqual({ reads: [], next_cursor: null });
      expect((await hub.call(other + "?cursor=" + first.next_cursor)).status).toBe(400);
    }

    const admin = await hub.pair("admin"), viewer = await hub.pair("view"), collect = await hub.pair("collect");
    const keys = await suite.kem.generateKeyPair();
    const agentPk = Buffer.from(await suite.kem.serializePublicKey(keys.publicKey)).toString("base64url");
    const enrolled = await admin.send<{ device_id: string }>("agent.enroll", { agent_pk: agentPk });
    expect(enrolled.status).toBe(200);
    expect(admin.origin).not.toBe(hub.origin);
    expect(viewer.origin).toBe(admin.origin);
    const agent = new DeviceClient(admin.hub, keys, admin.origin);
    agent.device = enrolled.body.device_id;
    const readHistory = (device: DeviceClient) => device.send("records.agent-reads", { record_id: id });
    expect(await readHistory(admin)).toEqual({ status: 200, body: full });
    expect((await viewer.send("records.quote", quote)).status).toBe(200);
    for (const device of [viewer, collect, agent]) expect((await readHistory(device)).status).toBe(403);
    for (const device of [collect, agent]) expect((await device.send("records.quote", quote)).status).toBe(403);

    await hub.pair("admin"); // The hub keeps at least one paired administrator.
    expect((await hub.call("/v1/settings/devices/" + admin.device + "/role", undefined, "PUT", { role: "view" })).status).toBe(200);
    expect((await readHistory(admin)).status).toBe(403);
    expect((await hub.call("/v1/records/" + version, undefined, "DELETE")).status).toBe(200);
    expect((await admin.send("records.quote", quote)).status).toBe(404);
    expect((await getQuote()).status).toBe(404);
    await hub.makePrivate();
    expect((await getQuote({ version_id: id, start: 0, end: 5 })).status).toBe(404);
    expect((await viewer.send("records.quote", { ...quote, version_id: id, start: 0, end: 5 })).status).toBe(404);
    expect((await hub.call(audit)).status).toBe(404);
  } finally { await hub.stop(); }
});
