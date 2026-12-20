import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { ExtensionSource, SourceRun, StatusSnapshot } from "../backendTypes";
import { ConfirmDialog } from "../ConfirmDialog";
import type { InstalledPlugin, PluginManifest, PluginPreview, PluginValues } from "../extensionTypes";
import { stringsFor, type Lang } from "../i18n";
import { dateTime, Message, Row, Section, Switch } from "./controls";
import { settingsWords } from "../words";

function readScope(manifest: PluginManifest | undefined, key: string) {
  if (manifest?.access?.readFiles?.includes(key)) return "file";
  if (manifest?.access?.readDirectories?.includes(key)) return "directory";
}

export function pluginResult(run: SourceRun, lang: Lang) {
  const { l } = settingsWords(lang);
  const count = run.accepted?.toLocaleString(lang);
  const failure = run.error == null ? undefined : run.error || l("运行失败", "Couldn't run");
  const head = failure ?? (run.accepted == null ? run.lastRunAt ? l("完成", "Done") : undefined : run.accepted === 0
    ? l("没有新记录", "No new records")
    : l(`新增 ${count} 条`, `${count} new ${run.accepted === 1 ? "record" : "records"}`));
  const elapsed = run.elapsedSeconds ?? 0;
  const minutes = Math.floor(elapsed / 60), seconds = elapsed % 60;
  const took = elapsed < 60 ? l(`，用时 ${seconds} 秒`, `, took ${seconds} sec`)
    : l(seconds ? `，用时 ${minutes} 分 ${seconds} 秒` : `，用时 ${minutes} 分钟`, `, took ${minutes} min`);
  const warnings = run.warnings ?? (run.warning ? [run.warning] : []);
  return [head ? head + (elapsed > 0 ? took : "") : undefined, ...warnings].filter(Boolean).join(l("；", ", "));
}

export function extensionStatus(item: ExtensionSource, paused: boolean, lang: Lang) {
  const s = stringsFor(lang), { l } = settingsWords(lang);
  if (!item.enabled) return item.description || s.disabled;
  if (item.error != null) return pluginResult(item, lang);
  if (paused) return l("记录暂停中", "Recording paused");
  if (item.running) return l("正在运行", "Running");
  return pluginResult(item, lang) || item.description || s.notRunYet;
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
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState<"saved" | "installed">();
  const [uninstall, setUninstall] = useState(false);
  const ticket = useRef<string | undefined>(undefined);
  const mounted = useRef(false);
  const available = snapshot?.extensionSources?.available === true;
  const ready = snapshot?.hub.state === "running";
  const canDelete = ready && snapshot?.remote?.mode !== "remote" && !snapshot?.remote?.binding_error;
  const unavailable = l("第三方数据源隔离暂不可用。", "The third-party source sandbox is unavailable.");
  const operationFailed = l("插件操作失败，请重试。", "Couldn't complete the plugin operation. Try again.");

  function explain(value: unknown) {
    const message = typeof value === "string" ? value : value instanceof Error ? value.message : "";
    if (message === "plugin_unavailable") return unavailable;
    if (message === "install_folder_missing") return l("找不到安装目录，请重新安装应用。", "Reinstall Tacit to restore the installation folder.");
    if (message === "background_unavailable") return l("后台设备连接不可用", "Device connection to the background service is unavailable");
    if (message === "Git 地址需使用 https:// 或 ssh://") return l(message, "Use an https:// or ssh:// Git URL.");
    if (message === "Git 地址需使用 HTTPS 或 SSH，不能包含密码或令牌") return l(message, "Use an HTTPS or SSH Git URL without a password or access credential.");
    if (message === "目录中缺少有效的 plugin.json 清单") return l(message, "The folder is missing a valid plugin.json manifest.");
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

  useEffect(() => {
    if (!busy) return;
    const timer = window.setTimeout(() => setProcessing(true), 350);
    return () => window.clearTimeout(timer);
  }, [busy]);

  async function work(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    setFeedback(undefined);
    try { await operation(); }
    catch (causal) { setError(explain(causal)); }
    finally { setBusy(false); setProcessing(false); }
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
    const nextDraft = { ...next.values };
    if (plugin) {
      for (const field of next.manifest.config) {
        const scope = readScope(next.manifest, field.key);
        if (scope && (scope !== readScope(plugin.manifest, field.key) || plugin.values[field.key] === undefined)) {
          delete nextDraft[field.key];
        }
      }
    }
    setDraft(nextDraft);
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
  const values: PluginValues = {};
  const issues: Record<string, string> = {};
  for (const field of manifest?.config ?? []) {
    const raw = draft[field.key];
    if (raw === "" || raw === undefined || (typeof raw === "string" && field.required && !raw.trim())) {
      if (field.required && field.type !== "boolean") issues[field.key] = l(`请填写${field.label}`, `Enter ${field.label}`);
      else if (raw === "" || "default" in field && field.default !== undefined) values[field.key] = "";
      continue;
    }
    if (field.type === "number") {
      const number = Number(raw);
      if (!String(raw).trim() || !Number.isFinite(number)) issues[field.key] = l("请输入有效数字", "Enter a valid number");
      else values[field.key] = number;
    } else values[field.key] = raw;
  }
  const valid = Object.keys(issues).length === 0;
  const changed = manifest?.config.some(field => {
    const raw = draft[field.key], saved = plugin?.values[field.key];
    return String(raw ?? "") !== String(saved ?? "");
  });
  const codeUnchanged = preview?.updating && plugin && "contentHash" in plugin && "contentHash" in preview &&
    typeof preview.contentHash === "string" && preview.contentHash === plugin.contentHash;
  const fieldChange = (key: string, value: PluginValues[string]) => {
    setFeedback(undefined);
    setDraft(current => ({ ...current, [key]: value }));
  };

  if (!id && !preview) return <>
    <Section>
      <Row title={l("本地文件插件", "Local file plugin")}
        detail={l("选择包含 plugin.json 的目录。", "Choose a folder containing plugin.json.")}>
        <button type="button" className="button" disabled={busy || !available}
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
      {source.enabled && <Row title={t.lastRun} detail={snapshot?.paused
        ? [dateTime(source.lastRunAt, lang), s.paused].filter(Boolean).join(" · ")
        : source.running ? s.sourceRunning : dateTime(source.lastRunAt, lang) || s.notRunYet}>
        {!snapshot?.paused && <button type="button" className="button" disabled={busy || source.running || !ready || !available}
          onClick={() => void work(async () => update(await api.runExtension(source.id)))}>{t.run}</button>}
      </Row>}
    </Section>}

    {manifest && shown && <>
      {preview && <Section title={preview.updating ? l("更新数据源插件", "Update source plugin") : l("安装预览", "Installation preview")}>
        <Row title={`${manifest.name} ${manifest.version}`} detail={manifest.description} />
        <Row title={l("安装来源", "Installation source")} detail={shown.origin} />
        {shown.revision && <Row title={l(`固定提交：${shown.revision}`, `Pinned commit: ${shown.revision}`)} />}
        {preview.previousRevision && <Row title={l(`原提交：${preview.previousRevision}`, `Previous commit: ${preview.previousRevision}`)} />}
        <Row title={l("只读权限", "Read-only access")}
          detail={l("可读取自己的安装快照、游标和下方选定的文件或目录。无法联网、写文件或启动其他程序。",
            "The plugin can read its installed snapshot, checkpoint, and the files or folders selected below. Network access, file writes, and subprocesses are blocked.")} />
      </Section>}
      <Section title={l("读取范围与配置", "Read access and settings")} footer={!preview && l(
        "插件只能读取获准的内容，不能联网、改写文件或启动其他程序。",
        "Plugins can only read approved content and can’t go online, change files or launch other apps.")}>
        {!!manifest.permissions.length && <Row title={l("插件用途说明", "Plugin purpose")}
          detail={manifest.permissions.map(permission => <div key={permission}>{permission}</div>)} />}
        {!manifest.config.some(field => readScope(manifest, field.key)) && <Message>{l(
          "仅插件自身代码与上次读取进度。旧插件需要更新读取范围声明后才能读取其他文件。",
          "Access is limited to plugin code and its saved progress until the plugin declares what else it needs to read.")}</Message>}
        {manifest.config.map(field => {
          const name = field.label + (field.required ? l("（必填）", " (required)") : "");
          const grant = readScope(manifest, field.key);
          const oldScope = readScope(plugin?.manifest, field.key);
          const newScope = preview?.updating && grant !== oldScope;
          const saved = oldScope ? String(plugin?.values[field.key] ?? "") : "";
          const path = String(draft[field.key] ?? "");
          const edited = path !== saved;
          const unspecified = l("尚未指定", "Unspecified");
          return <Row key={field.key} title={name} detail={<>
            {grant && <>{newScope ? <div>{l("新版新增", "New in this version")}</div>
              : !preview && edited && <div>{l("待保存", "Unsaved")}</div>}
              {grant === "directory" ? l("只读，含子文件夹", "Read only, including subfolders") : l("只读此文件", "Read only this file")}
              {edited && plugin && <div className="row-path" title={saved}>{oldScope === "directory"
                ? l(`当前允许读取（含子目录）：${saved || unspecified}`, `Currently allowed (including subfolders): ${saved || unspecified}`)
                : l(`当前允许读取：${saved || unspecified}`, `Currently allowed: ${saved || unspecified}`)}</div>}
              </>}
            {field.description && <div>{field.description}</div>}
            {issues[field.key] && (!preview || Boolean(path)) && <span role="alert" className="attention">{issues[field.key]}</span>}
          </>}>
            {grant ? <>
              <input className="settings-picker" aria-label={name} aria-invalid={!!issues[field.key]} placeholder={unspecified}
                value={path} disabled={busy} onChange={event => fieldChange(field.key, event.currentTarget.value)} />
              <button type="button" className="button" aria-label={grant === "directory" ? l(`为${field.label}选择文件夹`, `Choose a folder for ${field.label}`)
                : l(`为${field.label}选择文件`, `Choose a file for ${field.label}`)} disabled={busy || !available}
                onClick={() => void work(async () => {
                  const selected = await api.pickExtensionPath(grant === "directory");
                  if (selected) fieldChange(field.key, selected);
                })}>{grant === "directory" ? l("选择文件夹…", "Choose folder…") : l("选择文件…", "Choose file…")}</button>
              {!field.required && Boolean(draft[field.key]) && <button type="button" className="button" disabled={busy}
                onClick={() => fieldChange(field.key, "")}>{l("清除", "Clear")}</button>}
            </> : field.type === "boolean" ? <Switch label={name} checked={draft[field.key] === true}
              disabled={busy} change={() => fieldChange(field.key, draft[field.key] !== true)} />
              : <input className="settings-picker" aria-label={name} value={String(draft[field.key] ?? "")}
                inputMode={field.type === "number" ? "decimal" : undefined} aria-invalid={!!issues[field.key]}
                disabled={busy} onChange={event => fieldChange(field.key, event.currentTarget.value)} />}
          </Row>;
        })}
      </Section>
      {preview?.updating && <div className="footer">
        {codeUnchanged && <p>{l("插件代码没有变化，重新安装仍会关闭插件。", "The code is unchanged. Reinstalling will still turn off the plugin.")}</p>}
        <p>{l("更新后保留读取进度，需手动重新开启。", "Updates keep your progress. Turn the plugin back on when ready.")}</p>
      </div>}
      {!preview && changed && <Section>
        <Row title="">
          <button type="button" className="button" disabled={busy} onClick={() => setDraft(plugin?.values ?? {})}>
            {l("撤销修改", "Revert changes")}
          </button>
          <button type="button" className="button" disabled={busy || !valid || !available}
            onClick={() => void work(async () => {
              const { plugin: saved } = await api.manageExtension({ action: "configure", id: manifest.id, values });
              if (saved) { setPlugin(saved); setDraft(saved.values); setFeedback("saved"); }
            })}>{l("确认范围并保存", "Confirm scope and save")}</button>
        </Row>
      </Section>}
      {feedback && !changed && <Message>{feedback === "installed"
        ? l("已安装，确认配置后可开启。", "Installed. Confirm the configuration before enabling it.")
        : l("已保存，下次运行时生效。", "Saved. Changes apply on the next run.")}</Message>}
      <Section>
        <Row title={preview ? l("确认读取权限", "Confirm read access") : l("版本", "Version")}>
          {preview ? <>
            <button type="button" className="button" disabled={busy} onClick={() => void work(discard)}>{l("取消", "Cancel")}</button>
            <button type="button" className="button" disabled={busy || !valid || !available}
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
                setFeedback("installed");
                if (!id) open(installed.manifest.id);
              })}>{preview.updating ? l("确认更新并停用", "Confirm update and disable") : l("确认权限并安装", "Confirm permissions and install")}</button>
          </> : <>
            <span className="settings-value">{manifest.version}</span>
            <button type="button" className="button" disabled={busy || changed || !available} onClick={() => void work(prepare)}>
              {l("检查并更新…", "Check for updates…")}
            </button>
          </>}
        </Row>
        {!preview && <>
          <div className="row"><details>
            <summary>{l("插件信息", "Plugin information")}</summary>
            <p>{manifest.description}</p>
            <p className="row-path">{l("安装来源", "Install source")} · {shown.origin}</p>
            {shown.revision && <p>{l(`固定提交：${shown.revision}`, `Pinned commit: ${shown.revision}`)}</p>}
          </details></div>
          <Row title="">
            <button type="button" className="link attention" disabled={busy} onClick={() => setUninstall(true)}>
            {l("卸载…", "Uninstall…")}
          </button></Row>
        </>}
      </Section>
    </>}
    {uninstall && id && <ConfirmDialog title={l(`卸载“${source.name}”？`, `Uninstall “${source.name}”?`)} close={() => !busy && setUninstall(false)}>
      <p>{canDelete
        ? l("插件会先停用。删除记录不能恢复，相关事项与总结会按剩余记录重新整理。", "The plugin is disabled first. Deleting its records is permanent, and affected summaries are rebuilt from the remaining records.")
        : l("远端模式下可以卸载这个插件，已保存的记录会保留。", "You can uninstall this plugin in remote mode and keep its saved records.")}</p>
      <div className="settings-actions">
        <button type="button" className="button" disabled={busy} onClick={() => setUninstall(false)}>{l("取消", "Cancel")}</button>
        <button type="button" className="button" disabled={busy} onClick={() => void remove(id, false)}>{l("卸载，保留记录", "Uninstall and keep records")}</button>
        {canDelete && <button type="button" className="button attention" disabled={busy}
          onClick={() => void remove(id, true)}>{l("卸载并删除它的全部记录", "Uninstall and delete all its records")}</button>}
      </div>
      {processing && <Message>{l("正在处理…", "Processing…")}</Message>}
      {error && <p role="alert" className="attention">{error}</p>}
    </ConfirmDialog>}
    {processing && !uninstall && <Message>{l("正在处理…", "Processing…")}</Message>}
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
