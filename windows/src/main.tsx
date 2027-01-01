import { SegmentCutLayer } from "./segment-delete/SegmentCutSheet";
import { connect, type Transport } from "./bridge";
import { ErrorBoundary, mount, Text, View } from "nsh";
import { initialize, lang, locked, overlays, t } from "./session";
import { palette } from "./appearance";
import { Loading, Button } from "./ui/Controls";
import { App } from "./App";
import { PanelApp } from "./panel/PanelApp";

export function Root(p: { panel: boolean }) {
  const panel = p.panel;
  const started = initialize(panel);
  return (
    <View style={{ flex: 1, backgroundColor: palette().bg }}>
      <ErrorBoundary
        fallback={(_, reset) => (
          <View style={{ padding: 24, gap: 12 }}>
            <Text style={{ color: palette().attention }}>{t("暂时打不开这个页面", "Couldn’t open this page")}</Text>
            <Button label={t("重试", "Retry")} onPress={reset} />
          </View>
        )}
      >
        {!started() ? (
          <View style={{ padding: 24 }}>
            <Loading />
          </View>
        ) : locked() ? null : (
          <Each of={[lang()]}>{() => (panel ? <PanelApp /> : <App />)}</Each>
        )}
        {!panel ? <SegmentCutLayer /> : null}
        <Each of={overlays()}>{(entry) => entry().render()}</Each>
      </ErrorBoundary>
    </View>
  );
}
export function start(host: Transport, panel: boolean) {
  connect(host);
  mount(Root, { panel });
}
