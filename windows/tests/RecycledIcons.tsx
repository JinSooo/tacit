import { mount, signal, View } from "nsh";
import { logos } from "#artwork";
import type { TimelineItem } from "../src/backendTypes";
import { connect } from "../src/bridge";
import { SourceIcon, SourceIcons } from "../src/SourceIcons";
import { Button, Label } from "../src/ui/Controls";
import { testHost } from "./fixture";

const mode = signal<"recording" | "wechat" | "group">("recording");
const lang = signal<"zh" | "en">("zh");
const reads = signal(0);
const settled = signal(false);
let reply: ((value: string | null) => void) | undefined;

// Keep the first lookup in flight until the test decides which row is on screen.
// A bundled PNG stands in for the native response. Group rows use only fallback icons.
const host = testHost("timeline", {
  app_icon: ({ exe }) => {
    if (mode() === "group" || exe !== "weixin.exe") return null;
    reads.update((n) => n + 1);
    if (reads() > 1) return logos.doubaowork;
    return new Promise<string | null>((resolve) => {
      reply = resolve;
    });
  },
});
connect(host.transport);

function release(image: string | null) {
  if (!reply) throw new Error("No icon lookup in flight");
  reply(image);
  reply = undefined;
  // Observe the row on the next event loop turn, after the lookup promise has settled.
  setTimeout(() => settled.set(true), 0);
}

const group: TimelineItem = {
  id: "group",
  title: "花圃记录",
  t_start: "2026-12-01T08:00:00+08:00",
  t_end: "2026-12-01T08:01:00+08:00",
  active_seconds: 60,
  apps: [
    { source: "windows.wechat", app: "Weixin.exe" },
    { source: "android.wechat", app: "com.tencent.mm" },
    { source: "windows.screen", app: "wxwork.exe" },
    { source: "codex.session" },
  ],
  sources: ["windows.wechat", "android.wechat", "windows.screen", "codex.session", "mac.wechat"],
};

function Probe() {
  return (
    <View>
      <View testID="slot" style={{ alignSelf: "flex-start" }}>
        {mode() === "group" ? (
          <SourceIcons item={group} lang={lang()} size={16} />
        ) : (
          <SourceIcon app={{ source: mode() === "wechat" ? "windows.wechat" : "watch.audio" }} lang={lang()} size={28} />
        )}
      </View>
      <Label>{"reads " + reads()}</Label>
      <Label>{settled() ? "settled" : "pending"}</Label>
      <Label>{lang()}</Label>
      <Button id="wechat" label="微信" onPress={() => mode.set("wechat")} />
      <Button id="other" label="录音" onPress={() => mode.set("recording")} />
      <Button id="resolve" label="返回图标" onPress={() => release(logos.doubaowork)} />
      <Button id="absent" label="未找到" onPress={() => release(null)} />
      <Button id="group" label="混合来源" onPress={() => mode.set("group")} />
      <Button id="language" label="English" onPress={() => lang.set("en")} />
    </View>
  );
}
mount(Probe);
