import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { connect } from "../src/bridge";
import { useConversationPlayback } from "../src/record/useConversationPlayback";
import { withdrawCutOwners } from "../src/segment-delete/withdrawal";
import { visible } from "../src/useResource";
import { Button } from "../src/ui/Controls";
import { testHost } from "./fixture";
const requests = signal(0),
  last = signal(""),
  errors = signal(0);
const pending = new Map<number, (finished: boolean) => void>();
const host = testHost("timeline", {
  conversation_audio_range: (args) => {
    requests.update((n) => n + 1);
    const { playback, id, revision, range } = args as {
      playback: number;
      id: string;
      revision: string;
      range: { from: number; to: number };
    };
    if (id !== "record" || revision !== "original") throw Error("missing revision");
    last.set([playback, range.from, range.to].join("/"));
    return new Promise<boolean>((resolve) => pending.set(playback, resolve));
  },
  control_playback: (args) => {
    last.set(args.action + " " + args.playback);
  },
});
connect(host.transport);
const part = { id: "record", revision: "original", from: 1000, to: 2300 };
function App() {
  const player = useConversationPlayback(
    () => true,
    () => errors.update((n) => n + 1),
    ["record"],
    ["origin"],
  );
  const tick = (playback: number) => host.send("playback-progress", { playback, ms: 500, duration: 1300 });
  cleanup(
    keymap.bind({
      "alt+1": () => tick(1),
      "alt+2": () => tick(2),
      "alt+a": () => pending.get(1)?.(true),
      "alt+b": () => pending.get(2)?.(true),
      "alt+x": () => withdrawCutOwners({ all: false, roots: [], origins: ["origin"], playback_only: true }),
      "alt+h": () => visible.set(false),
    }),
  );
  return (
    <View style={{ flex: 1 }}>
      <Button label="play" onPress={() => void player.play(2, [part, { ...part, from: 2300, to: 2800 }])} />
      <Button label="switch" onPress={() => void player.play(7, [part])} />
      <Text>{last()}</Text>
      <Text>{requests() + " reads, " + errors() + " failures"}</Text>
      <Text>{player.playing() ? player.playing()!.key + " at " + (player.playing()!.time ?? 0) : "idle"}</Text>
    </View>
  );
}
mount(App);
