import "unicode-segmenter/intl-polyfill";
import { mount, signal, View } from "nsh";
import { connect } from "../src/bridge";
import { initialize, settings, settingsRoute, overlays, back } from "../src/session";
import { createMockSettings } from "../src/mockSettings";
import type { ModelSettings, ModelConfig } from "../src/settingsTypes";
import { testHost } from "./fixture";
import { Ai } from "../src/settings/Ai";
import { ModelPage } from "../src/settings/Models";
import { Schedule } from "../src/settings/Schedule";
import { AgentTool, AgentInstructions } from "../src/settings/AgentTools";
import { Button, Label, Page, Row } from "../src/ui/Controls";

const mock = createMockSettings("timeline", "2026-01-10T00:00:00Z");
const result = signal("no writes");
let tests = 0,
  grant: string | undefined;
const host = testHost("timeline", {
  hub_request: (args) => {
    const { path, method, body = {} } = args as { path: string; method: string; body?: Record<string, unknown> };
    const value = mock.request(path, method, body);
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
connect(host.transport);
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
