import { expect, test } from "bun:test";
import { recordDetailFixture, sentence } from "../../../hub/test/record-detail-fixture.ts";
import { api } from "../api";
import { connect } from "../bridge";
import { loadRecord } from "./recordData";

const generation = 7;
type Request = {
  command: string;
  args: { path: string; method: string; query?: Record<string, string>; body?: object };
};
// Only replace the native transport, and use the same in-process test Hub as
// the other desktop readers. The real loader must recheck old marks even if
// the bridge can still serve a previously read record.
async function reader() {
  const hub = await recordDetailFixture();
  const id = hub.original.id;
  let invalidations = 0,
    cached: unknown;
  connect({
    async call<T>(name: string, data: unknown): Promise<T> {
      const { command, args } = data as Request;
      if (name !== "invoke") throw Error("unexpected host method");
      if (command === "panel_invalidate_reads") {
        invalidations++;
        return undefined as T;
      }
      if (command !== "hub_request") throw Error("not a Hub request");
      const { path, method, body, query } = args;
      const { backend_generation: bound, ...params } = query ?? {};
      if (path.startsWith("/v1/quote-marks") || /\/(quote|agent-reads)$/.test(path) || method === "DELETE") {
        if (bound !== String(generation)) throw Error("request did not pin the active backend");
      }
      if (cached && path === "/v1/records/" + id && method === "GET") return { status: 200, body: cached } as T;
      const search = new URLSearchParams(params).toString();
      const response = await hub.call(path + (search ? "?" + search : ""), undefined, method, body);
      return { status: response.status, body: await response.json() } as T;
    },
    on() {
      throw Error("unexpected listener");
    },
  });
  return {
    hub,
    id,
    cache: (record: unknown) => {
      cached = record;
    },
    invalidations: () => invalidations,
  };
}
const signal = () => new AbortController().signal;
test("a mark on an older revision resolves its exact text and cannot reopen after a private correction, even over a cached record", async () => {
  const { id, hub, cache } = await reader();
  try {
    const start = hub.old.body.indexOf(sentence);
    const range = { record_id: id, version_id: hub.old.id, start, end: start + sentence.length };
    const quote = () => api.recordQuote(id, hub.old.id, start, range.end, generation);
    expect((await quote()).text).toBe(sentence);
    expect((await api.recordAgentReads(id, generation)).reads.map((r) => r.tool)).toEqual([
      "current-read",
      "claude-code",
      "codex",
    ]);
    expect(await api.quoteMarkSelection(range, generation)).toEqual({ marked: false, can_mark: true });
    expect(await api.setQuoteMark(range, true, generation)).toEqual({ marked: true });
    const { marks } = await api.listQuoteMarks({ q: "violet" }, generation);
    expect(marks).toHaveLength(1);
    const open = () => loadRecord({ page: "record", id, mark: { id: marks[0]!.id, generation } }, signal());
    const result = await open();
    expect(result?.mark).toMatchObject({ ...range, text: sentence });
    cache(result!.record);
    expect((await api.setQuoteMark(range, false, generation)).marked).toBe(false);
    await expect(open()).rejects.toMatchObject({ status: 404 });
    await api.setQuoteMark(range, true, generation);
    const current = (await api.listQuoteMarks({ q: "" }, generation)).marks[0]!;
    await hub.makePrivate();
    await expect(
      loadRecord({ page: "record", id, mark: { id: current.id, generation } }, signal()),
    ).rejects.toMatchObject({ status: 404 });
    await expect(quote()).rejects.toMatchObject({ status: 404 });
    await expect(api.recordAgentReads(id, generation)).rejects.toMatchObject({ status: 404 });
    expect((await api.listQuoteMarks({ q: "" }, generation)).marks).toEqual([]);
  } finally {
    await hub.stop();
  }
});
test("a stale Windows delete fails, only the reviewed version is removed, and the tray is invalidated around both writes", async () => {
  const { hub, id, invalidations } = await reader();
  try {
    const open = () => loadRecord({ page: "record", id }, signal());
    await expect(api.deleteRecord(id, hub.old.id, generation)).rejects.toMatchObject({ status: 409 });
    expect(invalidations()).toBe(2);
    const fresh = (await open())!.record.corrections!.at(-1)!;
    expect(fresh.id).toBe(hub.latest.id);
    await api.deleteRecord(id, fresh.id, generation);
    expect(invalidations()).toBe(4);
    expect(await open()).toBeNull();
    expect((await api.record(hub.unrelated.id))?.body).toBe(hub.unrelated.body);
  } finally {
    await hub.stop();
  }
});
