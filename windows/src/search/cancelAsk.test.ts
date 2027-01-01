import { expect, test } from "bun:test";
import { connect } from "../bridge";
import { api } from "../api";

const cancelled: unknown[] = [],
  searches: Record<string, string>[] = [];
let connected = true,
  denied = false;
let begin: (id: string) => void;
const listeners = new Set<(data: unknown) => void>();
connect({
  on<T>(name: string, receive: (data: T) => void) {
    expect(name).toBe("ask-registered");
    const handle = (event: unknown) => receive(event as T);
    listeners.add(handle);
    return () => {
      listeners.delete(handle);
    };
  },
  async call<T>(_name: string, raw: unknown): Promise<T> {
    const { command, args } = raw as {
      command: string;
      args: { id?: string; path?: string; query: Record<string, string>; cancelChannel?: number };
    };
    if (command === "hub_cancel_ask") {
      cancelled.push(args.id);
      return undefined as T;
    }
    if (args.path === "/v1/records") {
      searches.push(args.query);
      if (denied) return { status: 403, body: {} } as T;
      const local = !connected || args.query.sync_search === "1";
      return {
        status: 200,
        body: { offline: local, records: [{ id: local ? "copy" : "live" }], next_cursor: null },
      } as T;
    }
    begin = (id) => listeners.forEach((receive) => receive({ channel: args.cancelChannel, id }));
    return new Promise<T>(() => {});
  },
});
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
  expect(searches).toEqual([
    { ...query, sync_search: "1" },
    recheck,
    recheck,
    { ...query, cursor: "offline.12", sync_search: "1" },
    recheck,
  ]);
});

test("a question is ended by its number, also when it was abandoned before it had one", async () => {
  const early = new AbortController(),
    late = new AbortController();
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
