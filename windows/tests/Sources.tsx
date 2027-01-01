import "unicode-segmenter/intl-polyfill";
import { mount, View, signal } from "nsh";
import { connect } from "../src/bridge";
import { initialize, overlays, settings, settingsRoute, back, route, search } from "../src/session";
import { fixture } from "../src/mock";
import { testHost } from "./fixture";
import { Sources, SourcePage, ScreenSources } from "../src/settings/Sources";
import { CatchUp } from "../src/settings/CatchUp";
import { Button, Label, Page, Row } from "../src/ui/Controls";

const mock = fixture(new URLSearchParams({ lang: "zh", mock: "settings-sources" }));
const message = signal("no writes");
const source = {
  id: "fiction",
  name: "样例插件",
  enabled: true,
  description: "读取样例",
  running: false,
  origin: "local",
};
const manifest = {
  id: "fiction",
  name: "样例插件",
  version: "1",
  description: "样例",
  permissions: ["虚构内容"],
  config: [
    { key: "path", label: "读取路径", type: "string", required: true },
    { key: "size", label: "间隔", type: "number", default: 5 },
  ],
  access: { readFiles: ["path"] },
};
const plugin = { manifest, origin: "D:/Fiction", values: { path: "D:/sample.txt", size: 5 } };
const preview = {
  ...plugin,
  updating: true,
  ticket: "sample",
  manifest: { ...manifest, version: "2", access: { readDirectories: ["path"] } },
};
const get = () => ({ ...(mock("get_status") as object), extensionSources: { available: true, items: [source] } });
const host = testHost("settings-sources", {
  get_status: get,
  extension_manage: (args) => {
    const request = args.request as {
      action: string;
      ticket?: string;
      values?: { path?: string; size?: string };
      deleteRecords?: boolean;
    };
    switch (request.action) {
      case "get":
        return { plugin };
      case "prepare":
        return { preview };
      case "discard":
        message.set("discarded");
        return {};
      case "configure":
        message.set(request.values?.size === "" ? "saved empty" : "not cleared");
        return { plugin: { ...plugin, values: request.values } };
      case "install":
        if (request.values?.path !== "D:/new" || request.ticket !== "sample") throw "invalid_preview";
        source.enabled = false;
        message.set("installed disabled");
        return { plugin: { ...preview, values: request.values } };
      case "uninstall":
        message.set(request.deleteRecords ? "removed records" : "kept records");
        return {};
    }
  },
  audio_transcription_status: () => ({ settings: { mode: "local" } }),
  visual_settings: () => ({ save: true, revision: 3, days: 30, local: true, models: [] }),
  set_source_enabled: (args) => {
    mock("set_source_enabled", args);
    message.set(args.source + " " + args.enabled);
    return get();
  },
  set_session_tool_enabled: (args) => {
    message.set(args.source + " " + args.enabled);
    return mock("set_session_tool_enabled", args);
  },
  session_tools: () => mock("session_tools"),
  import_recent_session: (args) => {
    message.set("import " + args.source);
    return mock("import_recent_session", args);
  },
  settings_import_history: (args) => {
    message.set("import " + args.range);
    return mock("settings_import_history", args);
  },
});
connect(host.transport);
function App() {
  const ready = initialize(false);
  settings("sources");
  const page = () => settingsRoute()?.sub;
  return (
    <View style={{ flex: 1, padding: 18 }}>
      <Row>
        <Button label="back" onPress={back} />
        <Label>{message()}</Label>
      </Row>
      {ready() ? (
        route().page === "search" ? (
          <Label>{"search " + search().source}</Label>
        ) : (
          <Page id="sources-test" width={830}>
            {page()?.page === "source" ? (
              <SourcePage id={page()?.id} />
            ) : page()?.page === "screenSources" ? (
              <ScreenSources />
            ) : page()?.page === "catchUp" ? (
              <CatchUp />
            ) : (
              <Sources />
            )}
          </Page>
        )
      ) : null}
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
