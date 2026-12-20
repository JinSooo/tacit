import { useEffect, useRef, useState } from "react";
import { api, RequestError } from "../api";
import { captureStatus } from "../captureStatus";
import type { Lang } from "../i18n";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { Help, Message, Row } from "./controls";
import { useSettings } from "./pages";
import { SettingsRemoteBackend } from "./RemoteBackend";
import { remoteWords } from "./remoteWords";

export function Backend({ id }: { id?: string }) {
  const { lang, snapshot, update, ready, generation, show } = useSettings();
  async function refresh() {
    try { update(await api.status()); } catch { /* The status poll will recover. */ }
  }
  return <SettingsRemoteBackend key={generation} lang={lang} remote={snapshot?.remote} openModels={() => show("ai", { page: "models" })}
    startWithInvite={id === "invite"} onChanged={refresh}>
    <LocalBackend lang={lang} ready={ready} failure={snapshot?.hub.state === "failed" ? snapshot.hub.message : undefined}
      saveProblem={snapshot?.deliveryProblem ?? (snapshot?.delivery?.issue ? captureStatus(snapshot, lang).detail : undefined)}
      generation={generation} refresh={refresh} />
  </SettingsRemoteBackend>;
}

export function LocalBackend({ lang, ready, failure, saveProblem, generation, refresh }: {
  lang: Lang; ready: boolean; failure?: string; saveProblem?: string; generation: number; refresh: () => Promise<void>;
}) {
  const { l } = settingsWords(lang);
  const words = remoteWords(lang);
  const offline = Boolean(failure) && !ready;
  const loadPort = offline ? api.offlineHubPort : api.hubPort;
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [revision, setRevision] = useState(0);
  const applying = useRef<AbortController | null>(null);
  useEffect(() => () => applying.current?.abort(), []);
  const { data: config, error } = useResource("hub-port:" + generation + ":" + offline, loadPort, 5000, ready || offline, revision);
  const { data: waiting } = useResource("waiting-records", api.waitingRecords, 5000);
  // Keep the edit visible while the backend is between processes.
  const baseline = config && String(config.port);
  const port = draft ?? baseline ?? "";
  const edited = draft !== undefined && (busy || (baseline !== undefined && draft !== baseline));
  const parsed = /^\d+$/.test(port) ? Number(port) : 0;
  const valid = parsed >= 1024 && parsed <= 65535;

  async function apply() {
    if (!valid || busy || !edited) return;
    const controller = new AbortController();
    applying.current = controller;
    setBusy(true);
    setNotice(undefined);
    setProblem(undefined);
    try {
      const restarting = offline
        ? (await api.setOfflineHubPort(parsed), true)
        : (await api.setHubPort(parsed)).restarting;
      if (restarting) {
        setNotice(l("后台服务正在重启…", "Restarting the background service…"));
        const deadline = Date.now() + 30_000;
        let updated = false;
        while (!controller.signal.aborted && Date.now() < deadline) {
          await new Promise(resolve => window.setTimeout(resolve, 1000));
          if (controller.signal.aborted) return;
          const current = await api.hubPort().catch(() => undefined);
          if (current?.port === parsed) { updated = true; break; }
        }
        if (controller.signal.aborted) return;
        if (!updated) {
          setNotice(undefined);
          setProblem(l("30 秒内没连上后台服务，可以在「数据与维护」里复制诊断信息排查。",
            "The background service didn't respond within 30 seconds. Copy diagnostics from Data & Maintenance to investigate."));
          return;
        }
      }
      setDraft(undefined);
      setRevision(n => n + 1);
      setNotice(l("端口已更新。", "Port updated."));
      await refresh();
    } catch (error) {
      setProblem(error instanceof RequestError && error.status === 409 || error === "port_in_use"
        ? l(`端口 ${parsed} 已被占用，请换一个。`, `Port ${parsed} is in use. Choose another one.`)
        : offline ? l("端口没能保存，请检查数据文件夹的访问权限。", "The port couldn't be saved. Check access to the data folder.")
        : l("保存端口设置失败，请重试。", "Couldn't save the port setting. Try again."));
    } finally {
      setBusy(false);
    }
  }

  const title = l("后台端口", "Backend port");
  return <>
    <Row title={<>{title} <Help lang={lang} label={title}>{words.localPortNote}</Help></>}>
      <input className="backend-port" aria-label={title} inputMode="numeric" value={port}
        disabled={!config || config.locked || busy} onChange={event => {
          setDraft(event.target.value);
          setNotice(undefined);
          setProblem(undefined);
        }} />
      {edited && <>
        <button type="button" className="button" disabled={busy} onClick={() => {
          setDraft(undefined); setNotice(undefined); setProblem(undefined);
        }}>{l("撤销修改", "Revert changes")}</button>
        <button type="button" className="button" disabled={!valid || busy} onClick={() => void apply()}>
          {busy ? l("正在重启…", "Restarting…") : offline ? l("重新准备", "Prepare again") : l("保存并重启", "Save and restart")}
        </button>
      </>}
    </Row>
    {edited && !valid && <Message attention>{l("端口必须是 1024–65535 之间的整数。", "Enter a whole number from 1024 to 65535.")}</Message>}
    <Row title={words.webView}>
      <button type="button" className="button" onClick={() => {
        void api.openStatus().catch(() => setProblem(words.backendNotReady));
      }}>{l("在浏览器中打开", "Open in browser")}</button>
    </Row>
    {waiting !== undefined && waiting !== 0 && <Row title={l("等待保存", "Waiting to save")}>
      <span>{waiting === null ? l("有待保存的记录", "Records queued") : l(`${waiting} 条记录`, `${waiting} ${waiting === 1 ? "record" : "records"}`)}</span>
    </Row>}
    {!busy && (failure || saveProblem || !config || error) &&
      <Row title={l("状态", "Status")}><span className={failure || saveProblem || error ? "attention" : "muted"}>
        {failure || saveProblem || (error ? l("暂时无法读取后台端口。", "Can't read the backend port right now.") : l("正在检查…", "Checking…"))}
      </span></Row>}
    {config?.locked && <Message>{l("端口由环境变量 RA_PORT 固定，这里不能改。", "The RA_PORT environment variable sets the port.")}</Message>}
    {notice && <Message>{notice}</Message>}
    {problem && <Message attention>{problem}</Message>}
  </>;
}
