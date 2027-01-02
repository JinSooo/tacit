import "unicode-segmenter/intl-polyfill";
import { host as engine, mount, View } from "nsh";
import { connect } from "../src/bridge";
import { initialize, local, overlays, status } from "../src/session";
import { BackupPage } from "../src/settings/AutomaticBackup";
import { Button, Page, Row } from "../src/ui/Controls";
import { testHost } from "./fixture";

const last = "2026-12-23T13:10:00.000Z", observed = "2026-12-27T10:00:00.000Z";
const slot = "f13c70b4-4e17-4c62-81fe-26fc9dc3888d";
let enabled = false, copied = false, background = engine.params.background;
const archiveSession = "4".repeat(64);
let archived = false, received = false;
let interrupt: (() => void) | undefined;
const host = testHost("settings-linked", {
  settings_linked_recordings: async ({ action, generation, slot: requested, archive_session }) => {
    if (generation !== status()?.remote?.generation) throw "changed";
    if (background && action === "status") throw background;
    if (status()?.remote?.role === "view")
      return { enabled: false, available: false, library_backup: { target: "cloud", last, records: 12 } };
    if ((action === "prepare" || action === "enable") && slot !== requested) throw "changed";
    if (action === "prepare") copied = true;
    if (engine.params.archiveOnly) {
      return { enabled: false, available: false, slot, archive_enabled: false, archive_last: last,
        archive_count: 1, copied: action === "prepare" };
    }
    if (action === "enable") {
      if (!copied) throw "not copied";
      enabled = true;
    }
    if (action === "archive-enable") {
      if (!enabled || !engine.params.archive || archive_session !== archiveSession || requested !== slot) throw "changed";
      archived = true;
      if (engine.params.stalled) await new Promise<void>(resolve => { interrupt = resolve; });
      if (archived) received = true;
    }
    if (action === "archive-disable" || action === "stop") {
      archived = false;
      interrupt?.();
    }
    if (action === "stop") { background = false; enabled = copied = false; }
    return { enabled, available: true, slot, file: "Computer-f13c70b4.tacit-backup", copied: action === "prepare",
      ...(engine.params.archive ? { archive_available: true, archive_enabled: archived, archive_session: archiveSession,
        ...(received ? { archive_count: 2, archive_last: last } : {}) } : {}),
      ...(enabled ? { recordings: 3, pending: 2, last } : {}) };
  },
  hub_request: ({ path }) => {
    if (path !== "/v1/settings/devices") return { status: 404 };
    return { status: 200, body: {
      current_device_id: "win-test",
      library_backup: { target: "drive", last },
      devices: [
        { name: "书房", platform: "mac", role: "admin", id: "mac-test", main_computer: true },
        { name: "另一台", platform: "windows", role: "admin", id: "win-test", backup_records: 21, records: 33 },
        { name: "手机甲", platform: "android", role: "view", id: "android-first", backup_records: 0,
          phone_backup: { mode: "audio", last, observed, has_audio: true } },
        { name: "手机乙", platform: "android", role: "view", id: "android-second", backup_records: 4,
          phone_backup: { mode: "off", observed } },
        { name: "未报告", platform: "android", role: "view", id: "android-legacy" },
        { name: "工具设备", platform: "agent", role: "agent", id: "agent" },
      ],
    } };
  },
  settings_local_usage: () => ({ total: 2048, groups: { remoteAudio: 2048 } }),
});
connect({ ...host.transport, params: engine.params });
function App() {
  const ready = initialize(false);
  return (
    <View style={{ flex: 1, padding: 14 }}>
      <Row>
        <Button label="offline" onPress={() =>
          status.update(value => value && { ...value, remote: { ...value.remote!, channel: { kind: "offline" } } })} />
        <Button label="view only" onPress={() =>
          status.update(value => value && { ...value, remote: { ...value.remote!, role: "view" } })} />
        <Button label="English" onPress={() => local.update(value => value && { ...value, language: "en" })} />
      </Row>
      <Page id="coverage">{ready() ? <BackupPage /> : null}</Page>
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
