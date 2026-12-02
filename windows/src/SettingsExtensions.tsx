import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { ExtensionSource, StatusSnapshot } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import type { InstalledPlugin, PluginPreview, PluginValues } from "./extensionTypes";
import { stringsFor, type Lang } from "./i18n";
import { dateTime, Row, Section, Switch } from "./SettingsControls";
import { settingsWords } from "./words";

export function extensionStatus(item: ExtensionSource, paused: boolean, lang: Lang) {
  const s = stringsFor(lang);
  const result = item.error ?? item.warning ?? (item.accepted != null
    ? item.accepted ? s.addedRecords(item.accepted) : s.noNewRecords : undefined);
  return !item.enabled ? s.disabled : paused ? s.paused : item.running ? s.syncing : result ?? s.notRunYet;
}

export function SettingsExtensions({ lang, snapshot, source, update, close, open }: {
  lang: Lang;
  snapshot?: StatusSnapshot;
  source?: ExtensionSource;
  update: (snapshot: StatusSnapshot) => void;
  close: () => void;
  open: (id: string) => void;
}) {
  const t = settingsWords(lang);
  const s = stringsFor(lang);
  const { l } = t;
  const id = source?.id;
  const [plugin, setPlugin] = useState<InstalledPlugin>();
  const [preview, setPreview] = useState<PluginPreview>();
  const [draft, setDraft] = useState<PluginValues>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uninstall, setUninstall] = useState(false);
  const ticket = useRef<string | undefined>(undefined);
  const mounted = useRef(false);
  const available = snapshot?.extensionSources?.available === true;
  const ready = snapshot?.hub.state === "running";
  const canDelete = ready && snapshot?.remote?.mode !== "remote" && !snapshot?.remote?.binding_error;
  const unavailable = l("第三方数据源隔离暂不可用。", "The third-party source sandbox is unavailable.");
  const operationFailed = l("插件操作失败，请检查清单、权限和文件路径后重试。", "Could not manage the plugin. Check the manifest, permissions, and file paths, then try again.");

  function explain(value: unknown) {
    const message = typeof value === "string" ? value : value instanceof Error ? value.message : "";
    if (message === "plugin_unavailable") return unavailable;
    if (message === "background_unavailable") return l("后台服务还没准备好，请稍后再试。", "The background service isn’t ready yet. Try again shortly.");
    if (message === "source_inactive") return l("数据源尚未开启或记录已暂停。", "The source is off or recording is paused.");
    return message && (lang === "zh" || !/[\u3400-\u9fff]/.test(message)) ? message : operationFailed;
  }

  useEffect(() => {
    mounted.current = true;
    if (id) {
      let loading = true;
      api.manageExtension({ action: "get", id }).then(({ plugin }) => {
        if (loading && plugin) {
          setPlugin(plugin);
          setDraft(plugin.values);
        }
      }, causal => { if (loading) setError(explain(causal)); });
      return () => { loading = false; discardOnExit(); };
    }
    return discardOnExit;

    function discardOnExit() {
      mounted.current = false;
      if (ticket.current) void api.manageExtension({ action: "discard", ticket: ticket.current }).catch(() => {});
    }
  }, [id, lang]);

  async function work(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (causal) { setError(explain(causal)); }
    finally { setBusy(false); }
  }

  async function prepare() {
    const origin = plugin?.origin ?? await api.pickExtensionPath(true);
    if (!origin || !mounted.current) return;
    const { preview: next } = await api.manageExtension({ action: "prepare", source: origin, id });
    if (!next) throw new Error(operationFailed);
    if (!mounted.current) {
      await api.manageExtension({ action: "discard", ticket: next.ticket });
      return;
    }
    ticket.current = next.ticket;
    setDraft(next.values);
    setPreview(next);
  }

  async function discard() {
    if (!preview) { close(); return; }
    await api.manageExtension({ action: "discard", ticket: preview.ticket });
    ticket.current = undefined;
    setPreview(undefined);
    setDraft(plugin?.values ?? {});
    if (!plugin) close();
  }

  const shown = preview ?? plugin;
  const manifest = shown?.manifest;
  const grants = (key: string) => manifest?.access?.readDirectories?.includes(key) ? "directory"
    : manifest?.access?.readFiles?.includes(key) ? "file" : undefined;
  const values: PluginValues = {};
  let valid = true;
  for (const field of manifest?.config ?? []) {
    const raw = draft[field.key];
    if (raw === "" || raw === undefined) {
      if (field.required) valid = false;
      continue;
    }
    if (field.type === "number") {
      const number = Number(raw);
      if (!String(raw).trim() || !Number.isFinite(number)) valid = false;
      else values[field.key] = number;
    } else values[field.key] = raw;
  }
  const changed = JSON.stringify(values) !== JSON.stringify(plugin?.values);
  const fieldChange = (key: string, value: PluginValues[string]) => setDraft(current => ({ ...current, [key]: value }));

  if (!id && !preview) return <>
    <Section>
      <Row title={l("本地文件插件", "Local file plugin")}
        detail={l("选择包含 plugin.json 的目录。", "Choose a folder containing plugin.json.")}>
        <button type="button" className="text-button" disabled={busy || !available}
          onClick={() => void work(prepare)}>{l("选择插件目录…", "Choose plugin folder…")}</button>
      </Row>
    </Section>
    {error && <p role="alert" className="settings-message attention">{error}</p>}
    {!available && <p className="settings-message">{unavailable}</p>}
  </>;

  return <>
    {!preview && source && <Section>
      <Row title={source.name} detail={extensionStatus(source, Boolean(snapshot?.paused), lang)}>
        <Switch label={source.name} checked={source.enabled} disabled={busy || !available && !source.enabled}
          change={() => void work(async () => {
            await api.manageExtension({ action: "enable", id: source.id, enabled: !source.enabled });
            update(await api.status());
          })} />
      </Row>
      {source.enabled && <Row title={t.lastRun} detail={dateTime(source.lastRunAt, lang) || s.notRunYet}>
        <button type="button" className="text-button" disabled={busy || source.running || snapshot?.paused || !ready || !available}
          onClick={() => void work(async () => update(await api.runExtension(source.id)))}>{source.running ? s.syncing : t.run}</button>
      </Row>}
    </Section>}

    {manifest && shown && <>
      <Section title={preview ? l("安装预览", "Installation preview") : undefined}>
        <Row title={`${manifest.name} ${manifest.version}`} detail={manifest.description} />
        <Row title={l("安装来源", "Installation source")} detail={shown.origin} />
        {shown.revision && <Row title={l("固定提交", "Pinned commit")} detail={shown.revision} />}
        {preview?.previousRevision && <Row title={l("原提交", "Previous commit")} detail={preview.previousRevision} />}
        {!!manifest.permissions.length && <Row title={l("插件声明的用途", "Declared purpose")}
          detail={manifest.permissions.map((permission, index) => <div key={index}>{permission}</div>)} />}
        <Row title={l("只读权限", "Read-only access")}
          detail={l("可读取自己的安装快照、游标和下方选定的文件或目录。无法联网、写文件或启动其他程序。",
            "The plugin can read its installed snapshot, checkpoint, and the files or folders selected below. Network access, file writes, and subprocesses are blocked.")} />
      </Section>
      {!!manifest.config.length && <Section title={l("配置", "Configuration")}>
        {manifest.config.map(field => {
          const name = field.label + (field.required ? " *" : "");
          const grant = grants(field.key);
          return <Row key={field.key} title={name} detail={grant
            ? <>{grant === "directory" ? l("读取此目录及其子目录", "Read this folder and its subfolders") : l("读取此文件", "Read this file")}
              <div>{String(draft[field.key] || l("尚未选择", "No path selected"))}</div></>
            : field.description}>
            {grant ? <>
              <button type="button" className="text-button" aria-label={name} disabled={busy || !available}
                onClick={() => void work(async () => {
                  const path = await api.pickExtensionPath(grant === "directory");
                  if (path) fieldChange(field.key, path);
                })}>{grant === "directory" ? l("选择目录…", "Choose folder…") : l("选择文件…", "Choose file…")}</button>
              {!field.required && Boolean(draft[field.key]) && <button type="button" className="text-button neutral" disabled={busy}
                onClick={() => fieldChange(field.key, "")}>{l("清除", "Clear")}</button>}
            </> : field.type === "boolean" ? <Switch label={name} checked={draft[field.key] === true}
              disabled={busy} change={() => fieldChange(field.key, draft[field.key] !== true)} />
              : <input className="settings-picker" aria-label={name} value={String(draft[field.key] ?? "")}
                type={field.type === "number" ? "number" : "text"} step={field.type === "number" ? "any" : undefined}
                disabled={busy} onChange={event => fieldChange(field.key, event.currentTarget.value)} />}
          </Row>;
        })}
      </Section>}
      <Section>
        <Row title={preview ? l("确认读取权限", "Confirm read access") : l("管理插件", "Manage plugin")}>
          {preview ? <>
            <button type="button" className="text-button neutral" disabled={busy} onClick={() => void work(discard)}>{l("取消", "Cancel")}</button>
            <button type="button" className="text-button" disabled={busy || !valid || !available}
              onClick={() => void work(async () => {
                const { plugin: installed } = await api.manageExtension({ action: "install", id: manifest.id, ticket: preview.ticket, values });
                if (!installed) throw new Error(operationFailed);
                ticket.current = undefined;
                const next = await api.status();
                update(next);
                if (!mounted.current) return;
                setPreview(undefined);
                setPlugin(installed);
                setDraft(installed.values);
                open(installed.manifest.id);
              })}>{preview.updating ? l("确认更新", "Confirm update") : l("确认安装", "Confirm install")}</button>
          </> : <>
            {!!manifest.config.length && <button type="button" className="text-button" disabled={busy || !valid || !changed || !available}
              onClick={() => void work(async () => {
                const { plugin: saved } = await api.manageExtension({ action: "configure", id: manifest.id, values });
                if (saved) { setPlugin(saved); setDraft(saved.values); }
              })}>{l("确认权限并保存", "Confirm and save")}</button>}
            <button type="button" className="text-button neutral" disabled={busy || !available} onClick={() => void work(prepare)}>
              {l("检查更新…", "Check for updates…")}
            </button>
            <button type="button" className="text-button attention" disabled={busy} onClick={() => setUninstall(true)}>
              {l("卸载…", "Uninstall…")}
            </button>
          </>}
        </Row>
      </Section>
    </>}
    {uninstall && id && <ConfirmDialog title={l(`卸载 ${source.name}？`, `Uninstall ${source.name}?`)} close={() => !busy && setUninstall(false)}>
      <p>{canDelete
        ? l("如果同时删除已保存的记录，相关整理会重新生成。删除无法撤销。", "Deleting saved records also regenerates affected summaries. This cannot be undone.")
        : l("已保存的记录会保留。", "Saved records will be kept.")}</p>
      <div className="settings-actions">
        <button type="button" className="text-button neutral" disabled={busy} onClick={() => setUninstall(false)}>{l("取消", "Cancel")}</button>
        <button type="button" className="text-button" disabled={busy} onClick={() => void remove(id, false)}>{l("卸载并保留记录", "Uninstall and keep records")}</button>
        {canDelete && <button type="button" className="text-button attention" disabled={busy}
          onClick={() => void remove(id, true)}>{l("卸载并删除记录", "Uninstall and delete records")}</button>}
      </div>
      {error && <p role="alert" className="attention">{error}</p>}
    </ConfirmDialog>}
    {error && !uninstall && <p role="alert" className="settings-message attention">{error}</p>}
    {!available && <p className="settings-message">{unavailable}</p>}
  </>;

  async function remove(id: string, deleteRecords: boolean) {
    await work(async () => {
      await api.manageExtension({ action: "uninstall", id, deleteRecords });
      update(await api.status());
      close();
    });
  }
}
