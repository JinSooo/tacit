import "unicode-segmenter/intl-polyfill";
import { mount, signal, Text, View } from "nsh";
import { Root } from "../src/main";
import { connect } from "../src/bridge";
import { testHost } from "./fixture";
const cleared = signal(false),
  state = signal("idle");
let wake: (() => void) | undefined;
const host = testHost("voice", {
  audio_voice_resolved: () => cleared.set(true),
  voice_sample_play: (args) => {
    wake?.();
    state.set("play " + args.id);
    if (args.id === "sample-2") throw Error("fixture failure");
    return new Promise<boolean>((done) => {
      wake = () => done(false);
    });
  },
  control_playback: (args) => {
    state.set(args.action + " " + args.playback);
    if (args.action === "stop") wake?.();
  },
});
connect(host.transport);
function App() {
  return (
    <View style={{ flex: 1 }}>
      <Text>{state()}</Text>
      <Text>{cleared() ? "speaker choice saved" : "no choice"}</Text>
      <Root panel={false} />
    </View>
  );
}
mount(App);
