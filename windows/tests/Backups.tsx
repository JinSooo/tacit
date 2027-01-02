import "unicode-segmenter/intl-polyfill";
import { mount, signal, View } from "nsh";
import media from "../../schema/fixtures/backup-media.json";
import scopes from "../../schema/fixtures/backup-scopes.json";
import recovery from "../../schema/fixtures/backup-recovery.json";
import transfer from "../../schema/fixtures/drive-transfer.json";
import cleanup from "../../schema/fixtures/backup-cleanup.json";
import retained from "../../schema/fixtures/backup-archive-space.json";
import { connect } from "../src/bridge";
import { initialize, lang, local, overlays } from "../src/session";
import { testHost } from "./fixture";
import { BackupPage } from "../src/settings/AutomaticBackup";
import { FullBackup } from "../src/settings/FullBackup";
import { RestoreBackupDialog } from "../src/settings/RestoreBackup";
import { Button, Label, Row } from "../src/ui/Controls";

const receipt = signal(""),
  points = [
    { id: "p2", created_at: "2026-11-06T11:00:00Z", sealed: true },
    { id: "p1", created_at: "2026-02-20T11:00:00Z", sealed: false },
  ];
const token = "0af7".repeat(16),
  drive = "D:/Fiction/Cloud Drive",
  localFolder = "D:/Fiction/Local",
  file = drive + "/Example.tacit-backup",
  broken = "D:/Unavailable";
let profile: object | null = { ...media, path: "D:/Fiction", cloud: false, requires_cut_key: true };
let picker = "ok";
let allowed = false, audioOnly = false;
function pick(path: string) {
  const result = picker;
  picker = "ok";
  if (result === "cancel") {
    receipt.set("cancelled");
    return null;
  }
  return result === "fail" ? broken : path;
}
let deletions = 0;
const verify = (args: { request?: unknown }) => {
  const r = args.request as { folder?: string; point: string; format: string; cloud?: unknown; secret: string };
  if (!r.secret) throw "backup_key_invalid";
  if (r.point === "recordings") return {
    recordings_only: true, key_verified: true, database: { records: 0 }, media_check: "verified", deletions: "unknown",
    media: { recordings: 3, frames: 0, pending: 2 },
  };
  if (r.secret === "bad") return { ...recovery.local, key_verified: false };
  if (r.secret === "stale") throw "backup_revocation_unverified";
  if (r.point === "archive" && (r.folder !== file || r.cloud)) throw "backup_bundle_invalid";
  receipt.set("verified " + r.point + " " + r.format);
  if (r.secret === "mixed") return {
    warning: "这份备份无法核对摘录。",
    ...recovery.local, records_by_platform: { mac: 1000, windows: 200, android: 32, agent: 0, watch: 0, other: 2 },
    recording_review: { ...recovery.local.recording_review, source: "file" },
  };
  if (r.point === "archive") return { ...recovery.local, recording_review: { ...recovery.local.recording_review, source: "file" } };
  return r.cloud ? recovery.cloud : r.point === "p1" ? recovery.damaged_media : recovery.local;
};
connect(
  testHost("timeline", {
    settings_incremental_backup_status: () => profile,
    settings_archive_status: () => null,
    settings_local_usage: () => ({ total: 2048, groups: { remoteAudio: 2048 } }),
    hub_request: ({ path, method, query, body }) => {
      if (path === "/v1/settings/devices/phone/backup") {
        const action = body as { selection?: string; enabled?: boolean };
        if (method !== "PUT" || action.selection !== (allowed ? "second" : "first") ||
            typeof (query as Record<string, unknown>)?.backend_generation !== "string") throw "stale grant";
        allowed = !!action.enabled;
        receipt.set(allowed ? "phone allowed" : "phone stopped");
        return { status: 200, body: { ok: true } };
      }
      if (path !== "/v1/settings/devices") return { status: 200, body: {} };
      const drive = !!profile && "drive" in profile && profile.drive;
      return { status: 200, body: {
        library_backup: profile ? { target: drive ? "drive" : "folder", last: media.last.created_at } : { target: "off" },
        current_device_id: "desk",
        devices: [
          { id: "desk", name: "Desk", platform: "windows", role: "admin", main_computer: true },
          { id: "phone", name: "Phone", platform: "android", role: "view", records: 12,
            drive_backup: drive ? allowed ? { selection: "second", join: transfer.join } : { selection: "first" } : undefined,
            backup_records: profile ? drive ? 12 : 10 : undefined, phone_backup: { mode: "text", last: media.last.created_at, observed: media.last.created_at } },
        ],
      } };
    },
    settings_pick_folder: (args) => {
      const { note } = args.text as { note: string };
      if (!note.includes("私密记录") && !note.includes("private records")) throw "missing privacy notice";
      const path = pick(profile && "drive" in profile && profile.drive ? localFolder : drive);
      return path && { path, option: false };
    },
    settings_pack_backup: (args) => {
      if (args.parent !== drive) throw new Error("backup_output_invalid");
      receipt.set("packed");
      return { ...media.last, written_bytes: 42000000, path: file };
    },
    settings_disconnect_drive_backup: () => {
      if (!profile || !("drive" in profile) || !profile.drive) throw "backup_not_configured";
      profile = null;
      receipt.set("stopped drive");
      return true;
    },
    settings_save_incremental_backup: (args) => {
      if (args.drive) {
        if (!args.parent || args.expand || args.cloud) throw "backup_output_invalid";
        if (args.parent === broken) throw "backup_destination_unavailable";
        profile = { ...media, path: args.parent, cloud: false, drive: true };
        receipt.set("drive " + args.parent);
        return profile;
      }
      if (args.parent) {
        profile = { ...media, path: args.parent, cloud: false };
        receipt.set("local " + args.parent);
        return profile;
      }
      if (profile && "drive" in profile && profile.drive) {
        if (args.cloud || args.expand) throw "backup_selection_changed";
        receipt.set("reused drive");
        return profile;
      }
      if (args.expand != null && args.expand !== token) throw new Error("backup_selection_changed");
      if (args.expand === token) profile = media;
      receipt.set(args.expand === token ? "expanded" : "kept scope");
      return profile;
    },
    settings_estimate_backup: () => ({ estimated_bytes: 950000000 }),
    settings_backup_space: async (args) => {
      const keep = Number(args.keep);
      if (keep === retained.keep) return retained;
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
      if (args.keep === retained.keep && args.plan === retained.plan) {
        receipt.set("archive retained");
        return { removed_points: retained.removable_points, removed_bytes: retained.reclaimable_bytes, incomplete: false };
      }
      if (args.keep !== 3 || args.plan !== token) throw "backup_cleanup_unsafe";
      receipt.set("confirmed " + ++deletions);
      return deletions === 1 ? cleanup.partial : cleanup.complete;
    },
    settings_list_backup_points: (args) => {
      if (args.folder === broken) throw "backup_bundle_invalid";
      if (args.folder === file && !args.cloud) {
        receipt.set("listed file");
        return audioOnly ? [{ ...points[0], id: "recordings", sealed: false }] : [{ ...points[0], id: "archive" }];
      }
      const target = args.cloud as { endpoint?: string } | undefined;
      if (target?.endpoint === "https://webdav.123pan.cn/webdav/") {
        receipt.set("listed 123");
        return points;
      }
      receipt.set(args.cloud ? "listed cloud" : "listed folder");
      return points;
    },
    settings_pick_backup_file: () => pick(file),
    settings_pick_backup_destination: () => "D:/Fiction",
    settings_list_backup_recordings: (args) => {
      const r = args.request as { folder?: string; point?: string; output?: string; secret: string };
      if (r.output || r.point !== (audioOnly ? "recordings" : "archive") || r.folder !== file || !r.secret) throw "backup_bundle_invalid";
      if (r.secret === "no-audio") return [];
      return [
        { token: "c".repeat(64), day: "2026-11-05", time: "17:20:05", bytes: 35000 },
        { token: "d".repeat(64), day: "2026-11-05", time: "09:10:00", bytes: 21000 },
        { token: "a".repeat(64), day: "2026-11-01", bytes: 15200 },
      ];
    },
    settings_verify_backup_recovery: verify,
    settings_restore_local_backup: (args) => {
      const r = args.request as { folder?: string; output?: string; recording?: string; point?: string; cloud?: unknown; secret: string };
      const archive = r.point === "archive", recordings = r.point === "recordings";
      if ((archive || recordings) && (recordings !== audioOnly || r.folder !== file || r.cloud || !r.secret)) throw "backup_bundle_invalid";
      if (recordings && !r.output) throw "backup_bundle_invalid";
      if (r.output) {
        if (r.recording) {
          if ((!archive && !recordings) || r.recording !== "d".repeat(64)) throw "backup_selection_changed";
          receipt.set(recordings ? "single audio-only clip" : "single clip");
          return { folder: "Fiction/Selected" };
        }
        receipt.set(archive ? "extracted file" : "extracted");
        return { folder: "Fiction/Media" };
      }
      receipt.set(archive ? "restored file" : "restored");
      if (archive) return { database: { records: 15, warning: "待核对的摘录已隐藏。" } };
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
      <Row wrap gap={4}>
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
        <Button label="off" onPress={() => { profile = null; page.set("auto"); }} />
        <Button label="audio only" onPress={() => { audioOnly = true; }} />
        <Button label="cancel pick" onPress={() => { picker = "cancel"; }} />
        <Button label="fail pick" onPress={() => { picker = "fail"; }} />
        <Button label="English" onPress={() => local.update((value) => value && { ...value, language: "en" })} />
      </Row>
      {ready() ? (
        page() === "auto" ? (
          <Each of={[lang()]}>{() => <BackupPage />}</Each>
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
