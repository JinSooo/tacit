import "unicode-segmenter/intl-polyfill";
import { cleanup, host, keymap, mount, signal, View } from "nsh";
import samples from "../../schema/fixtures/desktop-archive-settings.json";
import type { ArchiveStatus, IncrementalBackupState } from "../src/api";
import { palette } from "../src/appearance";
import { connect } from "../src/bridge";
import { initialize, local, overlays } from "../src/session";
import { BackupPage } from "../src/settings/AutomaticBackup";
import { Label, Page } from "../src/ui/Controls";
import { readerFocused } from "../src/useResource";
import { testHost } from "./fixture";

const options = host.params;
let backup = options.profile as IncrementalBackupState | null;
let row = options.initial as ArchiveStatus | null;
const calls = signal<string[]>([]);
let statusError = options.statusError, release: (() => void) | undefined;
function note(name: string) { calls.update(list => [...list, name]); }
function original(plan: unknown, generation: unknown) {
  if (!row || row.plan !== plan || generation !== 0) throw "backup_plan_changed";
  return row;
}
const fake = testHost(options.remote ? "settings-linked" : "timeline", {
  hub_request: () => ({ status: 200, body: { current_device_id: "desk", devices: [] } }),
  settings_local_usage: () => ({ total: 0, groups: {} }),
  settings_incremental_backup_status: () => backup,
  settings_save_incremental_backup: () => {
    note("save");
    if (row?.enabled) row = { ...row, recordings: 3, frames: 1, saved_at: samples.check.reply.saved_at };
    return backup;
  },
  settings_archive_status: ({ generation, plan }) => {
    note("status");
    if (generation !== 0 || plan !== undefined) throw "backup_selection_changed";
    if (statusError) { statusError = false; throw "backup_failed"; }
    return row;
  },
  settings_archive_enable: ({ generation, plan }) => {
    note("enable");
    const { target } = original(plan, generation);
    if (options.stale) throw "backup_plan_changed";
    return row = { ...samples.enable.reply, target };
  },
  settings_archive_check: async ({ generation, plan }) => {
    note("check");
    const before = original(plan, generation);
    if (options.pending) await new Promise<void>(resolve => { release = resolve; });
    if (options.checkError) throw "backup_file_missing";
    return row = { ...before, ...samples.check.reply, target: before.target, ...options.receipt as Partial<ArchiveStatus> };
  },
  settings_archive_disable: ({ generation, plan }) => {
    note("stop");
    const { target } = original(plan, generation);
    return row = { ...samples.disable.reply, target };
  },
});
connect({ ...fake.transport, params: options });

function App() {
  cleanup(keymap.bind({
    "alt+p": () => { if (row) row = { ...row, plan: "a".repeat(64) }; readerFocused(); },
    "alt+m": () => { if (backup) backup = { ...backup, path: "D:/Fiction/Replacement" }; },
    "alt+v": () => release?.(),
  }));
  const ready = initialize(false, undefined, () => {
    if (options.english) local.update(s => s && { ...s, language: "en" });
  });
  return (
    <View style={{ flex: 1, backgroundColor: palette().bg }}>
      <Page id="settings-backup" gap={10}>{ready() ? <BackupPage /> : null}</Page>
      {options.trace ? <Label id="calls">{calls().join(" ") || "none"}</Label> : null}
      <Each of={overlays()}>{entry => entry().render()}</Each>
    </View>
  );
}
mount(App);
