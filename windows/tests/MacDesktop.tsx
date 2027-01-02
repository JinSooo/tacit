import "unicode-segmenter/intl-polyfill";
import { mount, signal, View } from "nsh";
import { connect } from "../src/bridge";
import { MacForm } from "../src/MacForm";
import { loadPreferences } from "../src/appearance";
import { local } from "../src/session";
import { MacBackend } from "../src/settings/MacBackend";
import { Button, Label, Row } from "../src/ui/Controls";
import { testHost } from "./fixture";

const page = signal<"form" | "remote">();
const result = signal("无操作");
let confirmed = false;
let version = 10;
function form() {
  return {
    title: "验证备份",
    revision: version,
    busy: false,
    rows: [
      { type: "select", id: "point", label: "恢复点", titles: ["一月一日", "十二月三十一日"], selected: version === 10 ? 0 : 1 },
      { type: "note", id: "summary", text: version === 10 ? "第一份" : "第二份" },
    ],
    footer: [
      { type: "button", id: "close", label: "取消", enabled: true },
      { type: "button", id: "delete", label: "删除备份", enabled: true, danger: true },
    ],
  };
}
const host = testHost("timeline", {
  form_ready: form,
  form_action: ({ id, revision, index }) => {
    if (revision !== version) throw new Error("changed");
    result.set([id, revision, index].filter(value => value != null).join(" "));
    if (id === "point") {
      version++;
      host.send("form-state", form());
    }
  },
  mac_service_page: () => ({
    revision: version, local: false, backup: [],
    rows: [
      { type: "toggle", id: "phones", title: "已了解手机需要重新配对", enabled: true, on: confirmed },
      { type: "action", id: "switch", title: "", label: "切换到测试后台", enabled: confirmed, style: "primary" },
    ],
  }),
  mac_service_action: ({ action, revision }) => {
    if (version !== revision) throw new Error("changed");
    result.set([action, revision].join(" "));
    version++;
    if (action === "phones") confirmed = !confirmed;
  },
});
connect({ ...host.transport, params: { mac: true, preferences: { "tacit.textSize": "19" } } });
void loadPreferences();
local.set({ language: "zh", port: 0, version: "" });

function App() {
  return (
    <View style={{ flex: 1 }}>
      <Row>
        <Button label="表单" onPress={() => page.set("form")} />
        <Button label="连接" onPress={() => page.set("remote")} />
        <Label>{result()}</Label>
      </Row>
      {page() === "form" ? <MacForm initial={form()} /> : null}
      {page() === "remote" ? <MacBackend local={() => <Label>本机设置</Label>} /> : null}
    </View>
  );
}
mount(App);
