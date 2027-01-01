import { mount, signal, View } from "nsh";
import { logos } from "#artwork";
import { SourceIcon } from "../src/SourceIcons";
import { connect } from "../src/bridge";
import { Button, Label } from "../src/ui/Controls";
import { testHost } from "./fixture";

const requests = signal<string[]>([]);
const source = signal("watch.audio");
let corrupt = false;
const host = testHost("timeline", {
  app_icon: ({ exe }) => {
    requests.update((names) => [...names, String(exe)]);
    // A bundled PNG stands in for an icon that only the second
    // executable supplies. Never ask Windows about installed software.
    if (exe !== "wechat.exe") return null;
    return corrupt ? "data:image/png;base64,AA==" : logos.doubaowork;
  },
});
connect(host.transport);

function Probe() {
  return (
    <View>
      <View testID="mark" style={{ alignSelf: "flex-start" }}>
        <SourceIcon app={{ source: source() }} lang="zh" size={28} />
      </View>
      <Button label="微信" id="wechat" onPress={() => source.set("windows.wechat")} />
      <Button
        label="损坏的图标"
        id="broken"
        onPress={() => {
          corrupt = true;
          source.set("windows.wechat");
        }}
      />
      <Button label="录音" id="recording" onPress={() => source.set("watch.audio")} />
      <Label>{requests().join(",")}</Label>
    </View>
  );
}
mount(Probe);
