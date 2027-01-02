import { invoke, onMac } from "../bridge";
import { View } from "nsh";
import { lang as language, ready } from "../session";
import { Button, Copy, Failure, Footer, Loading, Modal, Prose } from "../ui/Controls";
import { action, read } from "../useResource";
import { api } from "../api";
import { reportWords } from "./words";
import { diagnosticSummary } from "./diagnosticSummary";

export function DiagnosticsPreview() {
  const lang = language(),
    w = reportWords(lang),
    job = action();
  const data = read(async () => {
    if (onMac()) return invoke<string>("mac_diagnostics");
    const [local, service] = await Promise.all([
      api.diagnostics(),
      ready() ? api.serviceStatus().catch(() => null) : null,
    ]);
    return diagnosticSummary(local, service, Array.isArray(local.recent_events) ? local.recent_events : [], lang);
  });
  return (
    <Modal
      title={w.diagnostics}
      id="diagnostics"
      width={670}
      footer={
        <Footer label={w.close}>
          <Button label={w.openLogs} disabled={job.busy()} onPress={() => void job.run(api.logs)} />
          {data.value() ? <Copy id="copy-diagnostics" value={data.value()!} label={w.copy} /> : null}
        </Footer>
      }
    >
      <Failure error={data.error() || job.error()} retry={data.reload} />
      {data.value() ? (
        <View selectable>
          <Prose size={13} id="diagnostic-summary">
            {data.value()}
          </Prose>
        </View>
      ) : data.busy() ? (
        <Loading text={w.loadingDiagnostics} />
      ) : null}
    </Modal>
  );
}
