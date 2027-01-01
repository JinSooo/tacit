import { connect } from "../src/bridge";
import { testHost } from "./fixture";
connect(testHost().transport);
import "unicode-segmenter/intl-polyfill";
import { mount, View, signal } from "nsh";
import { Button, Label, Page, Row, Field, Choose, Group, Setting, Toggle } from "../src/ui/Controls";
import { initialize, status, lang } from "../src/session";
function Probe() {
  const started = initialize(false);
  const word = signal("");
  const on = signal(true);
  const choice = signal("a");
  return (
    <View style={{ flex: 1 }}>
      <Page title="时间线" id="probe">
        <Row>
          <Label>{started() ? lang() : "waiting"}</Label>
          <Label>{status()?.lang}</Label>
          <Button label="开始" icon="gear-six" id="button" onPress={() => word.set("开始")} />
        </Row>
        <Group title="设置">
          <Setting title="示例" detail="能看到这条说明">
            <Toggle label="示例" value={on()} change={on.set} />
          </Setting>
          <Setting title="选择">
            <Choose
              label="选择"
              id="pick"
              value={choice()}
              items={[
                { value: "a", title: "模型" },
                { value: "b", title: "工具" },
              ]}
              change={choice.set}
            />
          </Setting>
        </Group>
        <Field label="中文" value={word()} change={word.set} />
        <Label>{[...new Intl.Segmenter().segment("中👨‍👩‍👦‍👦")].length}</Label>
      </Page>
    </View>
  );
}
mount(Probe);
