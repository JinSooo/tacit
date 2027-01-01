import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { RequestError } from "../src/api";
import { clearCutResources } from "../src/segment-delete/withdrawal";
import { foreground, read, readerFocused, visible } from "../src/useResource";

const shown = signal(true),
  identity = signal("first"),
  version = signal(0),
  enabled = signal(true);
const requests: { ok: () => void; fail: (code: number) => void }[] = [];
const aborted = signal(0),
  count = signal(0);
function Reader() {
  const result = read<string>(
    async (abort) =>
      new Promise((resolve, reject) => {
        const value = identity() + "-" + (requests.length + 1);
        requests.push({ ok: () => resolve(value), fail: (code) => reject(new RequestError(code)) });
        count.set(requests.length);
        abort.addEventListener("abort", () => aborted.update((n) => n + 1));
      }),
    { key: identity, enabled, revision: version, interval: 60000 },
  );
  return (
    <View>
      <Text>{result.value() ?? "empty"}</Text>
      <Text>{result.busy() ? "loading" : "idle"}</Text>
      <Text>{result.error() ? "failed" : "no failure"}</Text>
    </View>
  );
}
function Test() {
  cleanup(
    keymap.bind({
      "alt+w": () => {
        for (let i = 0; i < 4; i++) readerFocused();
      },
      "alt+s": readerFocused,
      "alt+i": () => identity.set("next"),
      "alt+f": () => shown.update((v) => !v),
      "alt+v": () => visible.update((v) => !v),
      "alt+e": () => enabled.update((v) => !v),
      "alt+r": () => version.update((v) => v + 1),
      "alt+d": () => clearCutResources(),
      "alt+1": () => requests[0]?.ok(),
      "alt+2": () => requests[1]?.ok(),
      "alt+k": () => requests.at(-1)?.ok(),
      "alt+p": () => requests.at(-1)?.fail(403),
      "alt+b": () => requests.at(-1)?.fail(500),
    }),
  );
  return (
    <View>
      <Text>{"count " + count()}</Text>
      <Text>{"aborted " + aborted()}</Text>
      <foreground.Provider value={shown}>
        <Reader />
      </foreground.Provider>
    </View>
  );
}
mount(Test);
