import "unicode-segmenter/intl-polyfill";
import { mount, signal, View } from "nsh";
import media from "../../schema/fixtures/backup-media.json";
import scopes from "../../schema/fixtures/backup-scopes.json";
import recovery from "../../schema/fixtures/backup-recovery.json";
import cleanup from "../../schema/fixtures/backup-cleanup.json";
import { connect } from "../src/bridge";
import { initialize, overlays } from "../src/session";
import { testHost } from "./fixture";
import { BackupPage } from "../src/settings/AutomaticBackup";
import { FullBackup } from "../src/settings/FullBackup";
import { RestoreBackupDialog } from "../src/settings/RestoreBackup";
import { Button, Label, Row } from "../src/ui/Controls";

const receipt = signal(""),
  points = [
    { id: "p2", created_at: "2026-06-22T11:00:00Z", sealed: true },
    { id: "p1", created_at: "2026-02-20T11:00:00Z", sealed: false },
  ];
const token = "0af7".repeat(16);
let profile: object = { ...media, path: "D:/Fiction", cloud: false, requires_cut_key: true };
let deletions = 0;
const verify = (args: { request?: unknown }) => {
  const r = args.request as { point: string; format: string; cloud?: unknown; secret: string };
  if (!r.secret) throw "backup_key_invalid";
  if (r.secret === "bad") return { ...recovery.local, key_verified: false };
  receipt.set("verified " + r.point + " " + r.format);
  return r.cloud ? recovery.cloud : r.point === "p2" ? recovery.local : recovery.damaged_media;
};
connect(
  testHost("timeline", {
    settings_incremental_backup_status: () => profile,
    settings_save_incremental_backup: (args) => {
      if (args.expand != null && args.expand !== token) throw new Error("backup_selection_changed");
      if (args.expand === token) profile = media;
      receipt.set(args.expand === token ? "expanded" : "kept scope");
      return profile;
    },
    settings_estimate_backup: () => ({ estimated_bytes: 950000000 }),
    settings_backup_space: async (args) => {
      const keep = Number(args.keep);
      if (keep === 2) await new Promise((resolve) => setTimeout(resolve, 260));
      return {
        keep,
        points: 6,
        used_bytes: 1e9,
        estimated_bytes: 2e8,
        removable_points: Math.max(0, 6 - keep),
        reclaimable_bytes: keep < 6 ? 7e8 : 0,
        plan: keep === 4 ? null : token,
        warning: "disk",
      };
    },
    settings_prune_backup: (args) => {
      if (args.keep !== 3 || args.plan !== token) throw "backup_cleanup_unsafe";
      receipt.set("confirmed " + ++deletions);
      return deletions === 1 ? cleanup.partial : cleanup.complete;
    },
    settings_list_backup_points: (args) => {
      receipt.set(args.cloud ? "listed cloud" : "listed folder");
      return points;
    },
    settings_pick_backup_destination: () => "D:/Fiction",
    settings_verify_backup_recovery: verify,
    settings_restore_local_backup: (args) => {
      if ((args.request as { output?: string }).output) {
        receipt.set("extracted");
        return { folder: "Fiction/Media" };
      }
      receipt.set("restored");
      return { database: { records: 15 } };
    },
    settings_export_keys: () => "example",
    copy_secret: () => {
      receipt.set("protected copy");
    },
    settings_pick_history_backup: () => "D:/Fiction/history.db",
    settings_verify_history_backup: () => ({ status: "ok", count: 2, first: "2026-10-01", last: "2026-11-10" }),
    settings_create_backup: () => ({ records: 5, path: "Fiction/Export", created_at: "2026-10-11" }),
  }).transport,
);
function App() {
  const ready = initialize(false),
    page = signal("auto");
  return (
    <View style={{ flex: 1, padding: 24, gap: 16 }}>
      <Row>
        {["auto", "full", "welcome"].map((v) => (
          <Button label={v} onPress={() => page.set(v)} />
        ))}
        {scopes.map((item) => (
          <Button label={item.argument} onPress={() => {
            // Last counts can precede a scope change.
            profile = { ...item.status, cloud: true, last: media.last, selection_id: token };
            page.set("auto");
          }} />
        ))}
        <Button label="changed" onPress={() => {
          profile = { path: media.path, cloud: true, selection_id: "7f".repeat(32) };
          page.set("auto");
        }} />
      </Row>
      {ready() ? (
        page() === "auto" ? (
          <BackupPage />
        ) : page() === "full" ? (
          <FullBackup />
        ) : (
          <RestoreBackupDialog
            initial={async () => {
              receipt.set("started");
            }}
            close={() => page.set("auto")}
          />
        )
      ) : null}
      <Label>{receipt()}</Label>
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
