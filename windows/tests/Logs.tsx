import "unicode-segmenter/intl-polyfill";
import { mount, View } from "nsh";
import { connect } from "../src/bridge";
import { initialize, overlays } from "../src/session";
import { testHost } from "./fixture";
import { RunLogPage } from "../src/settings/RunLog";

const at = "2026-10-13T11:22:33Z";
const call = (id: string) => ({
  id,
  at,
  task: "connection_test",
  model: "样例模型 " + id,
  ms: 1256,
  application_state: "applied",
  provider_state: "returned",
  validation_state: "passed",
  content_state: "available",
  input_tokens: 60,
  output_tokens: 20,
});
const audit = (id: string, tool: string) => ({
  id,
  at,
  tool,
  kind: "search",
  args: { q_length: 3 },
  result_ids: [],
  ok: true,
});
connect(
  testHost("timeline", {
    hub_request: (args) => {
      const { path, query } = args as { path: string; query?: { cursor?: string } };
      const response = (body: unknown) => ({ status: 200, body });
      if (path === "/v1/runtime/models")
        return response(
          query?.cursor
            ? { calls: [call("y"), call("z")], next_cursor: null }
            : { calls: [call("x"), call("y")], next_cursor: "y" },
        );
      if (path === "/v1/runtime/background") return response({ events: [{ at, step: "sync", ok: true }] });
      if (path.startsWith("/v1/runtime/calls/"))
        return response({
          content_state: path.endsWith("/x") ? "deleted" : path.endsWith("/y") ? "expired" : "available",
          kind: "call",
          transport: "cli",
          request: { text: "模型请求样例" },
          response: "返回内容样例",
          redactions: 2,
        });
      if (path === "/v1/audit")
        return response({ reads: [audit("a", "cli"), audit("b", "cli"), audit("c", "mcp")], next_cursor: null });
      return { status: 404, body: null };
    },
  }).transport,
);
function App() {
  const ready = initialize(false);
  return (
    <View style={{ flex: 1, padding: 24 }}>
      {ready() ? <RunLogPage /> : null}
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
