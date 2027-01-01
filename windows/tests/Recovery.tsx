import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { fixture } from "../src/mock";
import { testHost } from "./fixture";
import { connect } from "../src/bridge";
import { changed, initialize, overlays } from "../src/session";
import { recoveryState, RecoveryNotice } from "../src/timeline/RecordingRecovery";
import { PendingPage } from "../src/timeline/PendingNotice";
import type { RecoverySelection } from "../src/api";

const iso = (seconds: number) => new Date(Date.UTC(2026, 5, 9, 1, 0, seconds)).toISOString();
const result = signal(""),
  tag = signal("old");
const recording = () => ({
  id: "sample",
  start: iso(0),
  end: iso(24),
  version: "v1",
  reason: "failed",
  clips: [0, 1].map((i) => ({
    segment: { file: "part-" + i, track: "mic", t_start: iso(i * 12), t_end: iso((i + 1) * 12), dbfs: -28 },
    fingerprint: tag() + "-" + i,
  })),
});
const sample = fixture(new URLSearchParams({ mock: "pending", lang: "zh" }));
let reply: (() => void) | undefined;
const host = testHost("pending", {
  hub_request: async (args) => {
    if (
      args.method === "POST" &&
      args.path === "/v1/pending/pending-seeds" &&
      (args.body as { action: string }).action === "rename"
    ) {
      await new Promise<void>((done) => {
        reply = done;
      });
      result.set("saved " + (args.body as { name: string }).name);
    }
    return sample("hub_request", args);
  },
  audio_recovery_day: () => ({
    scope: "synthetic",
    recordings: [recording(), { ...recording(), id: "skipped", reason: "skipped" }],
  }),
  audio_recovery_play: (args) => {
    const selection = args.selection as RecoverySelection;
    result.set("playing " + selection.clips.map((clip) => clip.fingerprint).join(","));
    return new Promise<boolean>((done) => {
      reply = () => done(true);
    });
  },
  control_playback: (args) => result.set(args.action + " " + args.playback),
  audio_recovery_retry: (args) => {
    result.set((args.selection as RecoverySelection).clips.map((c) => c.fingerprint).join(","));
  },
});
connect(host.transport);
function App() {
  const ready = initialize(false),
    state = recoveryState(() => undefined);
  cleanup(
    keymap.bind(
      {
        "mod+shift+u": () => {
          tag.set("new");
          changed();
        },
        "alt+j": () => reply?.(),
      },
      { forFocus: true, when: "always" },
    ),
  );
  return (
    <View style={{ flex: 1, padding: 20 }}>
      {ready() ? (
        <>
          <RecoveryNotice state={state} />
          <Text>{result()}</Text>
          <PendingPage projects={[]} />
        </>
      ) : null}
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
