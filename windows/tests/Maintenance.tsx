import "unicode-segmenter/intl-polyfill";
import { mount, View, signal } from "nsh";
import { connect } from "../src/bridge";
import { initialize, local, overlays } from "../src/session";
import { testHost } from "./fixture";
import { AudioRetention } from "../src/settings/AudioRetention";
import { SpaceCleanup } from "../src/settings/SpaceCleanup";
import { TextRecords } from "../src/settings/TextRecords";
import { General } from "../src/settings/General";
import { Button, Label, Row } from "../src/ui/Controls";

const receipt = signal(""),
  reads = signal(0),
  policy = signal(7);
let selected = { scope: "fictional", files: ["first", "second"] };
const cleared = new Set<string>();
const checks = signal(0);
let auto = false,
  hold = false,
  slow = false,
  busy = false,
  cleaned = false,
  modelAttempts = 0,
  deletes = 0;
let finish: () => void;
connect(
  testHost("update", {
    settings_local: () => ({ version: "0.1.0", language: "zh", updaterConfigured: true }),
    settings_incremental_backup_status: () => null,
    autostart_is_enabled: () => auto,
    autostart_set: (args) => {
      auto = !!args.enabled;
      receipt.set("startup " + auto);
    },
    install_update: () => {
      receipt.set("asked to install");
    },
    settings_pick_folder: (args) => {
      const text = args.text as { note: string; option?: string };
      if (text.option && !text.note.includes("没有加密")) throw Error("missing privacy warning");
      return { path: "X:/fiction", option: !!text.option };
    },
    settings_export_records: (args) => {
      receipt.set("export " + args.folder + " " + args.includePrivate);
    },
    settings_import_records: () => ({ imported: 3, skipped: 2, rejected: 1 }),
    hub_request: (args) => {
      if (args.path === "/v1/audio/settings") {
        if (args.method === "PUT") policy.set((args.body as { retention_days: number }).retention_days);
        return { status: 200, body: { retention_days: policy() } };
      }
      return { status: 404, body: null };
    },
    settings_local_usage: () => {
      reads.update((n) => n + 1);
      const groups = { history: 10240000, audio: 20480000, remoteAudio: 10240000 };
      if (cleaned) return { total: 40960000, groups };
      if (hold) return { total: 1610960000, groups: { ...groups, models: 1570000000 } };
      return { total: 46080000, groups: { ...groups, imports: 5120000, frames: 0 } };
    },
    settings_idle_models: () => cleaned || modelAttempts >= 2 ? [] : [
      { quality: "precise", bytes: 1570000000, incomplete: modelAttempts === 1, token: "revision-" + modelAttempts },
    ],
    settings_remove_idle_model: async (args) => {
      const value = args.selection as { quality: string; token: string; bytes: number; incomplete: boolean };
      if (value.quality !== "precise" || value.bytes !== 1570000000 || value.incomplete !== (modelAttempts === 1) ||
        value.token !== "revision-" + modelAttempts)
        throw new Error("bad_selection");
      if (busy) throw new Error("local_space_busy");
      if (hold) {
        await new Promise<void>((resolve) => {
          finish = resolve;
          receipt.set("cleaning");
        });
      } else if (++modelAttempts === 1) throw new Error("local_space_changed");
      cleaned = true;
      receipt.set("removed confirmed model");
    },
    settings_local_space: async (args) => {
      const kind = String(args.kind), audio = kind === "originalAudio";
      const bytes = cleared.has(kind) ? 0 : audio ? selected.files.length * 1024 : 2048;
      if (!args.reclaim) {
        const selection = audio && bytes ? selected : undefined;
        if (slow) {
          if (audio) checks.update((n) => n + 1);
          await new Promise((resolve) => setTimeout(resolve, 16_000));
        }
        return { bytes, selection, freedBytes: 0, incomplete: false };
      }
      if (audio && JSON.stringify(args.selection) !== JSON.stringify(selected)) throw new Error("bad_selection");
      if (busy) throw new Error("local_space_busy");
      if (hold) {
        await new Promise<void>((resolve) => {
          finish = resolve;
          receipt.set("clearing " + args.kind);
        });
      } else if (audio && ++deletes === 1) {
        selected = { scope: "fictional", files: ["third", "fourth"] };
        throw new Error("local_space_changed");
      } else if (audio && deletes === 2) {
        selected = { scope: "fictional", files: ["fourth"] };
        receipt.set("deleted confirmed selection");
        return { bytes: 1024, freedBytes: 1024, incomplete: true, selection: selected };
      }
      cleared.add(kind);
      receipt.set(audio ? "recordings cleaned" : "cache cleaned");
      return { bytes: 0, freedBytes: bytes, incomplete: false };
    },
  }).transport,
);

function App() {
  const ready = initialize(false),
    page = signal("general");
  return (
    <View style={{ flex: 1, padding: 24, gap: 12 }}>
      <Row>
        {["general", "retention", "cleanup", "transfer"].map((value) => (
          <Button label={value} onPress={() => page.set(value)} />
        ))}
        <Button label="hold" onPress={() => { hold = true; }} />
        <Button label="slow" onPress={() => { slow = true; }} />
        <Button label="busy" onPress={() => { busy = true; }} />
        <Button label="English" onPress={() => local.update((value) => value && { ...value, language: "en" })} />
        <Button label="finish" onPress={() => finish()} />
      </Row>
      {ready() ? (
        page() === "general" ? (
          <General />
        ) : page() === "retention" ? (
          <AudioRetention />
        ) : page() === "cleanup" ? (
          <SpaceCleanup />
        ) : (
          <TextRecords />
        )
      ) : null}
      <Label>{"saved days " + policy()}</Label>
      <Label>{"usage reads " + reads()}</Label>
      <Label>{"slow audio checks " + checks()}</Label>
      <Label>{receipt()}</Label>
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
