import "unicode-segmenter/intl-polyfill";
import { host as engine, mount, signal, View } from "nsh";
import { connect } from "../src/bridge";
import { initialize, settings, settingsRoute, overlays, back } from "../src/session";
import { createMockSettings } from "../src/mockSettings";
import { fixture } from "../src/mock";
import type { StatusSnapshot } from "../src/backendTypes";
import type { ModelSettings, ModelConfig } from "../src/settingsTypes";
import { testHost } from "./fixture";
import { Ai } from "../src/settings/Ai";
import { ModelPage } from "../src/settings/Models";
import { Schedule } from "../src/settings/Schedule";
import { McpAccess } from "../src/settings/McpAccess";
import { AgentTool, AgentInstructions } from "../src/settings/AgentTools";
import { Button, Label, Page, Row } from "../src/ui/Controls";

const mock = createMockSettings("timeline", "2026-01-10T00:00:00Z");
const params = engine.params;
const sample = fixture(new URLSearchParams({ lang: params.english ? "en" : "zh", mock: "timeline" }));
if (params.restoreError) {
  mock.request("/v1/settings/mcp/keys", "POST", { name: "Tablet" });
  mock.request("/v1/settings/mcp/sharing", "PUT", { enabled: true });
}
const result = signal("no writes");
let tests = 0,
  recovered = false,
  unconfirmed = "",
  grant: string | undefined;
const host = testHost("timeline", {
  get_status: async () => {
    const local = await sample("get_status", {}) as StatusSnapshot;
    return params.remote ? { ...local, remote: { ...local.remote, mode: "remote", generation: 7,
      role: "admin", channel: { kind: "direct", origin: "http://fixture.example" } } } : local;
  },
  hub_request: (args) => {
    const { path, method, body = {} } = args as { path: string; method: string; body?: Record<string, unknown> };
    if (path.startsWith("/v1/settings/mcp") && (args.query as Record<string, string>)?.backend_generation === undefined) {
      return { status: 403, body: {} };
    }
    if (params.remote && (path.startsWith("/v1/settings/mcp") || (params.mac && path === "/v1/settings/agents"))) {
      result.set("unexpected local call");
      return { status: 403, body: {} };
    }
    if (params.agentFailure && path === "/v1/settings/agents") return { status: 503, body: {} };
    const value = mock.request(path, method, body);
    if (params.recoverAfterRetry && path === "/v1/settings/mcp/sharing" && body.enabled) {
      // An automatic retry succeeds before the UI refreshes the failed manual attempt.
      recovered = true;
      return { status: 409, body: { error: params.restoreError } };
    }
    if (params.restoreError && !recovered && path === "/v1/settings/mcp" && (value as { sharing: { url?: string } }).sharing.url) {
      return { status: 200, body: { ...value, sharing: { available: true, enabled: true,
        starting: false, interrupted: true, error: params.restoreError } } };
    }
    if (path === "/v1/settings/mcp/keys" && body.name === "Blocked clipboard") {
      return { status: 201, body: { id: "1", copied: false } };
    }
    if (path === "/v1/settings/mcp/keys" && body.name === "Unconfirmed") {
      unconfirmed = path + "/" + (value as { id: string }).id;
      return { status: 500, body: { error: "mcp_created_unconfirmed" } };
    }
    if (method === "DELETE" && path === unconfirmed)
      return { status: 500, body: { error: "mcp_revoked_unconfirmed" } };
    if (path === "/v1/settings/models") {
      const response = value as ModelSettings;
      response.tier_info = { vision: { label: "图片理解", description: "识别窗口截图" } };
      if (method === "PUT") {
        const tiers = body.tiers as Record<string, ModelConfig>;
        result.set(
          "saved " +
            tests +
            " / " +
            Object.keys(body.credentials as object).length +
            " / " +
            Object.values(tiers)
              .map((v) => v.model)
              .join(","),
        );
      }
    }
    if (method === "PUT" && path === "/v1/settings/general") result.set("limit " + body.daily_token_limit);
    if (method === "PUT" && path.startsWith("/v1/settings/agents/")) result.set("connected " + body.connected);
    if (method === "DELETE" && path.startsWith("/v1/settings/keys/")) result.set("deleted stored key");
    return { status: 200, body: value };
  },
  visual_settings: () => ({ local: true, save: true, selected: "off", days: 30, revision: 1, models: [] }),
  settings_test_model: (args) => {
    const body = args.body as { config: ModelConfig; key?: string };
    tests++;
    if (body.config.model === "example-failure") {
      result.set("rejected " + tests);
      return { ok: false, error: "key", detail: "ignored " + body.key };
    }
    result.set("tested " + tests);
    return { ok: true, ms: 155 };
  },
  authorize_openrouter: (args) => {
    grant = String(args.draft);
    result.set("authorized");
  },
  cancel_openrouter: (args) => {
    if (grant === args.draft) result.set("cancelled draft");
  },
});
connect({ ...host.transport, params });
function App() {
  const ready = initialize(false);
  settings("ai");
  const page = () => settingsRoute()?.sub;
  return (
    <View style={{ flex: 1, padding: 20 }}>
      <Row>
        <Button label="back" onPress={back} />
        <Label>{result()}</Label>
      </Row>
      {ready() ? (
        <Page id="ai">
          {!page() ? (
            <Ai />
          ) : page()?.page === "agentTool" ? (
            <AgentTool id={page()?.id} />
          ) : page()?.page === "agentInstructions" ? (
            <AgentInstructions />
          ) : page()?.page === "mcpAccess" ? (
            <McpAccess />
          ) : page()?.page === "schedule" ? (
            <Schedule />
          ) : (
            <ModelPage id={page()?.id} change={page()?.page === "changeModel"} />
          )}
        </Page>
      ) : null}
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
