import "unicode-segmenter/intl-polyfill";
import { mount, View, signal } from "nsh";
import { connect } from "../src/bridge";
import { initialize, overlays } from "../src/session";
import { testHost } from "./fixture";
import { AudioRetention } from "../src/settings/AudioRetention";
import { SpaceCleanup } from "../src/settings/SpaceCleanup";
import { TextRecords } from "../src/settings/TextRecords";
import { General } from "../src/settings/General";
import { Button, Label, Row } from "../src/ui/Controls";

const receipt = signal(""),
  policy = signal(7);
const selected = { snapshot: "fictional", count: 2 };
let auto = false,
  deletes = 0;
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
    settings_local_space: (args) => {
      if (!args.reclaim) return { bytes: 2048, selection: selected, freedBytes: 0, incomplete: false };
      if (args.kind === "originalAudio") {
        if (JSON.stringify(args.selection) !== JSON.stringify(selected)) throw "bad_selection";
        if (++deletes === 1) throw "local_space_changed";
        receipt.set("deleted confirmed selection");
        return { bytes: 1024, freedBytes: 1024, incomplete: true };
      }
      receipt.set("cache cleaned");
      return { bytes: 0, freedBytes: 2048, incomplete: false };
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
      <Label>{receipt()}</Label>
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
