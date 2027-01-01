import "unicode-segmenter/intl-polyfill";
import { mount, signal, View } from "nsh";
import { connect } from "../src/bridge";
import { initialize, overlays } from "../src/session";
import { testHost } from "./fixture";
import { VisionAccess, VisualUpgrade, VisualSettings } from "../src/settings/Visual";
import { VisualPreview } from "../src/record/VisualPreview";
import { Transcription } from "../src/settings/Transcription";
import { AudioDetail } from "../src/settings/AudioSource";
import { ExclusionSettings } from "../src/settings/ExclusionSettings";
import { Button, Label, Row } from "../src/ui/Controls";
import { logos } from "../.nsh/artwork";

const state = {
  revision: 0,
  local: true,
  models: [
    { id: "chart", provider: "openai-compatible", model: "Chart-VL", base: "https://example.org/v1" },
    { id: "account", provider: "codex-cli", model: "Vision", base: "" },
  ],
  selected: "off",
  save: null,
  days: 30,
};
const stamp = signal("untouched"),
  frame = signal("active");
let settings = { mode: "local", workspaceID: "", model: "", preset: "dashscope", quality: "fast", baseURL: "" };
let hasKey = false,
  active: { kind: unknown; value: unknown }[] = [];
const transcription = () => ({
  settings,
  qualities: ["fast", "precise", "high"],
  installed: ["fast", "high"],
  hasKey,
  keyUnavailable: false,
  canTest: !!settings.workspaceID && hasKey,
});
let stop: () => void;
connect(
  testHost("timeline", {
    visual_settings: () => ({ ...state }),
    visual_update: (args) => {
      if (args.revision !== state.revision) throw "changed";
      const change = args.change as { model?: string; save?: boolean; days?: number } | "clear";
      if (change !== "clear" && "model" in change) state.selected = change.model ?? "off";
      else if (change !== "clear") Object.assign(state, change);
      state.revision++;
      stamp.set(state.revision + " / " + state.days + " / " + state.selected + " / " + state.save);
      return { ...state };
    },
    visual_preview: (args) => (args.id === "active" ? logos.tacit : null),
    screen_exclusions: () => ({ active, recentApps: ["Example.exe"] }),
    set_screen_exclusion: (args) => {
      if (args.value === "invalid") throw "invalid_site";
      active = args.excluded
        ? [...active, { kind: args.kind, value: args.value }]
        : active.filter((i) => i.value !== args.value);
      stamp.set("rules " + active.length);
    },
    pick_exclusion_app: () => "Fixture.exe",
    audio_transcription_status: transcription,
    audio_transcription_save: (args) => {
      settings = args.update as typeof settings;
      stamp.set(settings.mode + " " + settings.workspaceID);
      return transcription();
    },
    audio_transcription_key: (args) => {
      hasKey = !!args.key;
      stamp.set("key saved " + hasKey);
      return transcription();
    },
    audio_transcription_test: () => {
      stamp.set("test called");
    },
    audio_transcription_quality: (args) => {
      if (args.quality === "precise")
        return new Promise((_, reject) => {
          stop = () => {
            stamp.set("cancelled " + settings.quality);
            reject("transcription_cancelled");
          };
        });
      settings = { ...settings, quality: String(args.quality) };
      stamp.set("chosen " + settings.quality);
      return transcription();
    },
    audio_transcription_cancel: () => stop(),
    hub_request: (args) => {
      if (args.path === "/v1/audio/purge") stamp.set("scheduled purge");
      return { status: 200, body: args.path === "/v1/audio/settings" ? { retention_days: 7 } : [] };
    },
  }).transport,
);
function App() {
  const ready = initialize(false),
    page = signal("start");
  return (
    <View style={{ flex: 1, padding: 24, gap: 10 }}>
      <Row>
        {["start", "upgrade", "images", "vision", "codex", "frame", "audio", "asr", "rules"].map((v) => (
          <Button label={v} onPress={() => page.set(v)} />
        ))}
      </Row>
      {ready() ? (
        page() === "upgrade" ? (
          <VisualUpgrade />
        ) : page() === "images" ? (
          <VisualSettings />
        ) : page() === "vision" ? (
          <VisionAccess
            config={{ provider: "openai-compatible", model: "Chart-VL", base_url: "https://example.org/v1" }}
          />
        ) : page() === "codex" ? (
          <VisionAccess config={{ provider: "codex-cli", model: "Vision" }} />
        ) : page() === "audio" ? (
          <AudioDetail paused={false} />
        ) : page() === "asr" ? (
          <Transcription />
        ) : page() === "rules" ? (
          <ExclusionSettings />
        ) : page() === "frame" ? (
          <>
            <VisualPreview id={frame()} />
            <Button label="expire" onPress={() => frame.set("expired")} />
          </>
        ) : null
      ) : null}
      <Label>{stamp()}</Label>
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
