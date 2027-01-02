import "unicode-segmenter/intl-polyfill";
import { host } from "nsh";
import { start } from "../src/main";
import { testHost } from "./fixture";
// The standalone reader uses the same data as the Windows interaction tests.
// Unconfigured backup and local transcription are valid, readable states.
const reader = testHost("timeline", {
  settings_incremental_backup_status: () => null,
  visual_settings: () => ({
    save: true,
    selected: "off",
    days: 30,
    revision: 1,
    local: true,
    models: [],
    failed: false,
  }),
  audio_transcription_status: () => ({
    settings: { mode: "local", preset: "", workspaceID: "", baseURL: "", model: "", quality: "fast" },
    qualities: ["fast", "precise", "high"],
    installed: ["fast"],
    hasKey: false,
    keyUnavailable: false,
    canTest: false,
  }),
});
// Let tests drive the same preferences and visibility events as AppKit.
start(host.params.mac ? { ...reader.transport, params: host.params, on: host.on } : reader.transport, false);
