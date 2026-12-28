import { CpuIcon, DatabaseIcon, FolderIcon, ListBulletsIcon, PulseIcon } from "@phosphor-icons/react";
import { useRef, useState, type MouseEvent } from "react";
import { api } from "../api";
import { DiagnosticsPreview } from "../report/DiagnosticsPreview";
import { OperationReport } from "../report/OperationReport";
import { reportWords } from "../report/words";
import { settingsWords } from "../words";
import { Actions, LinkRow, Row, Section } from "./controls";
import { useSettings } from "./pages";
import { TextRecords } from "./TextRecords";

export function Advanced() {
  const { lang, remote, open, snapshot } = useSettings();
  const t = settingsWords(lang), { l } = t;
  return <>
    <Section title={l("数据管理", "Data management")}>
      <LinkRow icon={<DatabaseIcon size={19} />} title={l("数据库备份与验证", "Database backup and verification")} open={() => open({ page: "fullBackup" })} />
      {!remote && <TextRecords />}
      <Actions lang={lang}>{(run, busy) => <Row icon={<FolderIcon size={19} />} title={remote ? l("本机数据存储位置", "Data folder on this computer") : l("数据存储位置", "Data folder")}>
        <button type="button" className="button" disabled={busy} onClick={() => void run(api.openDataFolder)}>{l("在资源管理器中显示", "Show in File Explorer")}</button>
      </Row>}</Actions>
    </Section>
    <Section title={l("服务与诊断", "Services and diagnostics")}>
      <LinkRow icon={<CpuIcon size={19} />} title={t.background} open={() => open({ page: "backend" })}
        detail={snapshot?.hub.state === "failed" ? snapshot.hub.message : undefined} attention="detail" />
      <LinkRow icon={<ListBulletsIcon size={19} />} title={t.runLog} open={() => open({ page: "runLog" })} />
      <Diagnostics />
    </Section>
  </>;
}

function Diagnostics() {
  const { lang, snapshot, ready, generation } = useSettings();
  const t = reportWords(lang);
  const [shown, show] = useState<{ kind: "report" | "details"; generation: number }>();
  const trigger = useRef<HTMLButtonElement>(null);
  function open(kind: "report" | "details", event: MouseEvent<HTMLButtonElement>) {
    trigger.current = event.currentTarget;
    show({ kind, generation });
  }
  function close() {
    show(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  const canReport = !snapshot?.remote?.frozen && !snapshot?.remote?.recovery;
  return <>
    <Row icon={<PulseIcon size={19} />} title={t.diagnostics} detail={t.diagnosticsNote}>
      {canReport && <button type="button" className="button" onClick={event => open("report", event)}>{t.reportProblem}</button>}
      <button type="button" className="button" onClick={event => open("details", event)}>{t.previewAndCopy}</button>
    </Row>
    {shown?.kind === "report" && shown.generation === generation && canReport && <OperationReport lang={lang} generation={generation} close={close} />}
    {shown?.kind === "details" && <DiagnosticsPreview lang={lang} ready={ready} close={close} />}
  </>;
}
