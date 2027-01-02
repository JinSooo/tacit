import { SegmentCutLayer } from "./segment-delete/SegmentCutSheet";
import { connect, type Transport } from "./bridge";
import { ErrorBoundary, mount, Text, View } from "nsh";
import { initialize, lang, locked, overlays, t, type ReaderStartup } from "./session";
import { palette } from "./appearance";
import { panelPaper } from "../../packages/tacit-ui/components/Chrome";
import { Loading, Button } from "./ui/Controls";
import { App } from "./App";
import { PanelApp } from "./panel/PanelApp";

export function Root(p: { panel: boolean; startup?: ReaderStartup; openInitial?: () => void }) {
  const panel = p.panel;
  const started = initialize(panel, p.startup, p.openInitial);
  return (
    <View style={{ flex: 1, backgroundColor: !started() || locked() ? palette().bg : panel ? panelPaper() : "transparent" }}>
      <ErrorBoundary
        fallback={(_, reset) => (
          <View style={{ flex: 1, padding: 24, gap: 12, backgroundColor: palette().bg }}>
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
