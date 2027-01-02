import { batch, cleanup, computed, effect, signal } from "nsh";
import { api } from "../api";
import type { ExtensionSource, SourceRun } from "../backendTypes";
import type { InstalledPlugin, PluginManifest, PluginPreview, PluginValues } from "../extensionTypes";
import { stringsFor, type Lang } from "../i18n";
import {
  applyStatus,
  back,
  changed as invalidate,
  lang as language,
  ready,
  remote,
  status,
  subpage,
  t as l,
} from "../session";
import { Button, Disclosure, Field, Group, Hint, Label, Modal, Row, Setting, Space, Toggle } from "../ui/Controls";
import { action } from "../useResource";
import { settingsWords } from "../words";
import { dateTime } from "./controls";

function readScope(manifest: PluginManifest | undefined, key: string) {
  if (manifest?.access?.readFiles?.includes(key)) return "file";
  if (manifest?.access?.readDirectories?.includes(key)) return "directory";
}

export function pluginResult(run: SourceRun, lang: Lang) {
  const { l } = settingsWords(lang);
  const count = run.accepted?.toLocaleString(lang);
  const failure = run.error == null ? undefined : run.error || l("运行失败", "Couldn't run");
  const head =
    failure ??
    (run.accepted == null
      ? run.lastRunAt
        ? l("完成", "Done")
        : undefined
      : run.accepted === 0
        ? l("没有新记录", "No new records")
        : l(`新增 ${count} 条`, `${count} new ${run.accepted === 1 ? "record" : "records"}`));
  const elapsed = run.elapsedSeconds ?? 0;
  const minutes = Math.floor(elapsed / 60),
    seconds = elapsed % 60;
  const took =
    elapsed < 60
      ? l(`，用时 ${seconds} 秒`, `, took ${seconds} sec`)
      : l(seconds ? `，用时 ${minutes} 分 ${seconds} 秒` : `，用时 ${minutes} 分钟`, `, took ${minutes} min`);
  const warnings = run.warnings ?? (run.warning ? [run.warning] : []);
  return [head ? head + (elapsed > 0 ? took : "") : undefined, ...warnings].filter(Boolean).join(l("；", ", "));
}

export function extensionStatus(item: ExtensionSource, paused: boolean, lang: Lang) {
  const s = stringsFor(lang),
    { l } = settingsWords(lang);
  if (!item.enabled) return item.description || s.disabled;
  if (item.error != null) return pluginResult(item, lang);
  if (paused) return l("记录暂停中", "Recording paused");
  if (item.running) return l("正在运行", "Running");
  return pluginResult(item, lang) || item.description || s.notRunYet;
}

function formState(plugin: InstalledPlugin | undefined, preview: PluginPreview | undefined, draft: PluginValues) {
  const shown = preview ?? plugin;
  const manifest = shown?.manifest;
  const values: PluginValues = {};
  const issues: Record<string, string> = {};
  for (const field of manifest?.config ?? []) {
    const raw = draft[field.key];
    if (raw === "" || raw === undefined || (typeof raw === "string" && field.required && !raw.trim())) {
      if (field.required && field.type !== "boolean")
        issues[field.key] = l(`请填写${field.label}`, `Enter ${field.label}`);
      else if (raw === "" || ("default" in field && field.default !== undefined)) values[field.key] = "";
      continue;
    }
    if (field.type === "number") {
      const number = Number(raw);
      if (!String(raw).trim() || !Number.isFinite(number))
        issues[field.key] = l("请输入有效数字", "Enter a valid number");
      else values[field.key] = number;
    } else values[field.key] = raw;
  }
  const valid = Object.keys(issues).length === 0;
  const changed = manifest?.config.some((field) => {
    const raw = draft[field.key],
      saved = plugin?.values[field.key];
    return String(raw ?? "") !== String(saved ?? "");
  });
  const codeUnchanged =
    preview?.updating &&
    plugin &&
    "contentHash" in plugin &&
    "contentHash" in preview &&
    typeof preview.contentHash === "string" &&
    preview.contentHash === plugin.contentHash;

  return { shown, manifest, values, issues, valid, changed, codeUnchanged };
}

export function SettingsExtensions(p: { source?: ExtensionSource }) {
  const lang = language(),
    s = stringsFor(lang),
    t = settingsWords(lang),
    id = p.source?.id;
  const installed = signal<InstalledPlugin>(),
    candidate = signal<PluginPreview>(),
    fields = signal<PluginValues>({});
  const feedback = signal<"saved" | "installed">(),
    uninstall = signal(false),
    processing = signal(false),
    job = action();
  const available = () => status()?.extensionSources?.available === true;
  const canDelete = () => ready() && !remote() && !status()?.remote?.binding_error && status()?.extensionSources?.canDelete !== false;
  const busy = job.busy;
  const form = computed(() => formState(installed(), candidate(), fields()));
  const shown = computed(() => candidate() ?? installed()),
    manifest = computed(() => shown()?.manifest);
  let live = true,
    ticket: string | undefined;
  const unavailable = l("第三方数据源隔离暂不可用。", "The third-party source sandbox is unavailable.");
  const operationFailed = l("插件操作失败，请重试。", "Couldn't complete the plugin operation. Try again.");

  function explain(value: unknown) {
    const message = typeof value === "string" ? value : value instanceof Error ? value.message : "";
    if (message === "plugin_unavailable") return unavailable;
    if (message === "plugin_operation" || message === "invalid_request" || message === "denied") return operationFailed;
    if (message === "changed") return l("插件已变化，请重新打开查看。", "The plugin has changed. Open it again to review.");
    if (message === "install_folder_missing")
      return l("找不到安装目录，请重新安装应用。", "Reinstall Tacit to restore the installation folder.");
    if (message === "background_unavailable")
      return l("后台设备连接不可用", "Device connection to the background service is unavailable");
    if (message === "Git 地址需使用 https:// 或 ssh://") return l(message, "Use an https:// or ssh:// Git URL.");
    if (message === "Git 地址需使用 HTTPS 或 SSH，不能包含密码或令牌")
      return l(message, "Use an HTTPS or SSH Git URL without a password or access credential.");
    if (message === "目录中缺少有效的 plugin.json 清单")
      return l(message, "The folder is missing a valid plugin.json manifest.");
    if (message === "source_inactive")
      return l("数据源尚未开启或记录已暂停。", "The source is off or recording is paused.");
    return message && (lang === "zh" || !/[\u3400-\u9fff]/.test(message)) ? message : operationFailed;
  }

  function work(operation: () => Promise<void>) {
    if (busy()) return;
    feedback.set(undefined);
    void job.run(operation);
  }
  function accept(plugin?: InstalledPlugin) {
    batch(() => {
      installed.set(plugin);
      fields.set(plugin?.values ?? {});
      candidate.set(undefined);
    });
  }
  cleanup(() => {
    live = false;
    if (ticket) void api.manageExtension({ action: "discard", ticket }).catch(() => {});
  });
  effect(() => {
    if (!busy()) {
      processing.set(false);
      return;
    }
    const timer = setTimeout(() => processing.set(true), 350);
    return () => clearTimeout(timer);
  });
  if (id)
    work(async () => {
      const result = await api.manageExtension({ action: "get", id });
      if (live) accept(result.plugin);
    });
  async function prepare() {
    const plugin = installed();
    const origin = plugin?.origin ?? (await api.pickExtensionPath(true));
    if (!origin || !live) return;
    const { preview: next } = await api.manageExtension({ action: "prepare", source: origin, id });
    if (!next) throw new Error(operationFailed);
    if (!live) {
      await api.manageExtension({ action: "discard", ticket: next.ticket });
      return;
    }
    ticket = next.ticket;
    const nextDraft = { ...next.values };
    if (plugin) {
      for (const field of next.manifest.config) {
        const scope = readScope(next.manifest, field.key);
        if (scope && (scope !== readScope(plugin.manifest, field.key) || plugin.values[field.key] === undefined)) {
          delete nextDraft[field.key];
        }
      }
    }
    fields.set(nextDraft);
    candidate.set(next);
  }

  async function discard() {
    const preview = candidate();
    if (!preview) {
      back();
      return;
    }
    await api.manageExtension({ action: "discard", ticket: preview.ticket });
    ticket = undefined;
    accept(installed());
    if (!installed()) back();
  }

  async function save() {
    const { manifest, values, valid } = form(),
      preview = candidate();
    if (!manifest || !valid || !available()) return;
    if (preview) {
      const { plugin } = await api.manageExtension({
        action: "install",
        id: manifest.id,
        ticket: preview.ticket,
        values,
      });
      if (!plugin) throw new Error(operationFailed);
      ticket = undefined;
      if (live) {
        accept(plugin);
        feedback.set("installed");
      }
      applyStatus(await api.status());
      if (live && !id) subpage({ page: "source", id: plugin.manifest.id });
    } else {
      const { plugin } = await api.manageExtension({ action: "configure", id: manifest.id, values });
      if (live && plugin) {
        accept(plugin);
        feedback.set("saved");
      }
    }
  }
  function change(key: string, value: PluginValues[string]) {
    feedback.set(undefined);
    fields.update((prev) => ({ ...prev, [key]: value }));
  }
  function remove(deleteRecords: boolean) {
    if (!id || !uninstall() || (deleteRecords && !canDelete())) return;
    work(async () => {
      await api.manageExtension({ action: "uninstall", id, deleteRecords });
      if (deleteRecords) invalidate(true);
      if (live) back();
      applyStatus(await api.status());
    });
  }
  function detail(field: PluginManifest["config"][number]) {
    const old = installed(),
      grant = readScope(manifest(), field.key),
      scope = readScope(old?.manifest, field.key);
    const saved = scope ? String(old?.values[field.key] ?? "") : "";
    const edited = String(fields()[field.key] ?? "") !== saved;
    const allowed = saved || l("尚未指定", "Unspecified");
    return [
      grant && candidate()?.updating && scope !== grant
        ? l("新版新增", "New in this version")
        : grant && !candidate() && edited
          ? l("待保存", "Unsaved")
          : undefined,
      grant === "directory"
        ? l("只读，含子文件夹", "Read only, including subfolders")
        : grant
          ? l("只读此文件", "Read only this file")
          : undefined,
      grant && edited && old
        ? scope === "directory"
          ? l(`当前允许读取（含子目录）为 ${allowed}`, `Currently allowed including subfolders · ${allowed}`)
          : l(`当前允许读取 ${allowed}`, `Currently allowed · ${allowed}`)
        : undefined,
      field.description,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const cancelRemove = () => {
    if (!busy()) {
      uninstall.set(false);
      job.clear();
    }
  };
  return (
    <>
      {!candidate() && !id ? (
        <Group rows>
          <Setting
            title={l("本地文件插件", "Local file plugin")}
            detail={l("选择包含 plugin.json 的目录。", "Choose a folder containing plugin.json.")}
          >
            <Button
              id="plugin-prepare"
              disabled={busy() || !available()}
              label={l("选择插件目录…", "Choose plugin folder…")}
              onPress={() => work(prepare)}
            />
          </Setting>
        </Group>
      ) : null}
      {!candidate() && p.source ? (
        <Group rows>
          <Setting title={p.source.name} detail={extensionStatus(p.source, !!status()?.paused, lang)}>
            <Toggle
              id="plugin-enable"
              label={p.source.name}
              value={p.source.enabled}
              disabled={busy() || (!available() && !p.source.enabled)}
              change={(enabled) =>
                work(async () => {
                  await api.manageExtension({ action: "enable", id: id!, enabled });
                  applyStatus(await api.status());
                })
              }
            />
          </Setting>
          {p.source.enabled ? (
            <Setting
              title={t.lastRun}
              detail={
                status()?.paused
                  ? [dateTime(p.source.lastRunAt, lang), s.paused].filter(Boolean).join(" · ")
                  : p.source.running
                    ? s.sourceRunning
                    : dateTime(p.source.lastRunAt, lang) || s.notRunYet
              }
            >
              {!status()?.paused ? (
                <Button
                  label={t.run}
                  disabled={busy() || p.source.running || !ready() || !available()}
                  onPress={() => work(async () => applyStatus(await api.runExtension(id!)))}
                />
              ) : null}
            </Setting>
          ) : null}
        </Group>
      ) : null}
      {manifest() && shown() ? (
        <>
          {candidate() ? (
            <Group
              rows
              title={
                candidate()?.updating
                  ? l("更新数据源插件", "Update source plugin")
                  : l("安装预览", "Installation preview")
              }
            >
              <Setting title={manifest()!.name + " " + manifest()!.version} detail={manifest()?.description} />
              <Setting title={l("安装来源", "Installation source")} detail={shown()?.origin} />
              {shown()?.revision ? <Setting title={l("固定提交", "Pinned commit")} detail={shown()?.revision} /> : null}
              {candidate()?.previousRevision ? (
                <Setting title={l("原提交", "Previous commit")} detail={candidate()?.previousRevision} />
              ) : null}
              <Setting
                title={l("只读权限", "Read-only access")}
                detail={l(
                  "可读取自己的安装快照、游标和下方选定的文件或目录。无法联网、写文件或启动其他程序。",
                  "The plugin can read its installed snapshot, checkpoint, and the files or folders selected below. Network access, file writes, and subprocesses are blocked.",
                )}
              />
            </Group>
          ) : null}
          <Group
            title={l("读取范围与配置", "Read access and settings")}
            hint={
              candidate()
                ? undefined
                : l(
                    "插件只能读取获准的内容，不能联网、改写文件或启动其他程序。",
                    "Plugins can only read approved content and can’t go online, change files or launch other apps.",
                  )
            }
          >
            {manifest()!.permissions.length ? (
              <Setting title={l("插件用途说明", "Plugin purpose")} detail={manifest()!.permissions.join("\n")} />
            ) : null}
            {!manifest()!.config.some((f) => readScope(manifest(), f.key)) ? (
              <Hint>
                {l(
                  "仅插件自身代码与上次读取进度。旧插件需要更新读取范围声明后才能读取其他文件。",
                  "Access is limited to plugin code and its saved progress until the plugin declares what else it needs to read.",
                )}
              </Hint>
            ) : null}
            <Each of={manifest()!.config} key={(f) => f.key}>
              {(field) => {
                const key = field().key,
                  grant = () => readScope(manifest(), key),
                  value = () => String(fields()[key] ?? "");
                const name = () => field().label + (field().required ? l("（必填）", " (required)") : "");
                return (
                  <>
                    <Setting title={name()} detail={detail(field())}>
                      {field().type === "boolean" && !grant() ? (
                        <Toggle
                          label={name()}
                          value={fields()[key] === true}
                          disabled={busy()}
                          change={(v) => change(key, v)}
                        />
                      ) : (
                        <Field
                          label={name()}
                          id={"plugin-" + key}
                          value={value()}
                          disabled={busy()}
                          change={(v) => change(key, v)}
                          placeholder={grant() ? l("尚未指定", "Unspecified") : name()}
                          width={grant() ? 190 : 250}
                        />
                      )}
                      {grant() ? (
                        <>
                          <Button
                            label={l("选择…", "Choose…")}
                            disabled={busy()}
                            onPress={() =>
                              work(async () => {
                                const path = await api.pickExtensionPath(grant() === "directory", key);
                                if (path) change(key, path);
                              })
                            }
                          />
                          {value() ? (
                            <Button label={l("清除", "Clear")} disabled={busy()} onPress={() => change(key, "")} />
                          ) : null}
                        </>
                      ) : null}
                    </Setting>
                    {form().issues[key] && (!candidate() || value()) ? <Hint danger>{form().issues[key]}</Hint> : null}
                  </>
                );
              }}
            </Each>
          </Group>
          {candidate()?.updating ? (
            <>
              {form().codeUnchanged ? (
                <Hint>
                  {l(
                    "插件代码没有变化，重新安装仍会关闭插件。",
                    "The code is unchanged. Reinstalling will still turn off the plugin.",
                  )}
                </Hint>
              ) : null}
              <Hint>
                {l(
                  "更新后保留读取进度，需手动重新开启。",
                  "Updates keep your progress. Turn the plugin back on when ready.",
                )}
              </Hint>
            </>
          ) : null}
          {!candidate() && form().changed ? (
            <Row>
              <Space />
              <Button
                label={l("撤销修改", "Revert changes")}
                disabled={busy()}
                onPress={() => fields.set(installed()?.values ?? {})}
              />
              <Button
                id="save-plugin"
                label={l("确认范围并保存", "Confirm scope and save")}
                disabled={busy() || !form().valid || !available()}
                onPress={() => work(save)}
              />
            </Row>
          ) : null}
          {feedback() && !form().changed ? (
            <Hint>
              {feedback() === "installed"
                ? l("已安装，确认配置后可开启。", "Installed. Confirm the configuration before enabling it.")
                : l("已保存，下次运行时生效。", "Saved. Changes apply on the next run.")}
            </Hint>
          ) : null}
          <Group>
            <Setting title={candidate() ? l("确认读取权限", "Confirm read access") : l("版本", "Version")}>
              {candidate() ? (
                <>
                  <Button label={l("取消", "Cancel")} disabled={busy()} onPress={() => work(discard)} />
                  <Button
                    id="install-plugin"
                    label={
                      candidate()?.updating
                        ? l("确认更新并停用", "Confirm update and disable")
                        : l("确认权限并安装", "Confirm permissions and install")
                    }
                    disabled={busy() || !form().valid || !available()}
                    onPress={() => work(save)}
                  />
                </>
              ) : (
                <>
                  <Hint>{manifest()?.version}</Hint>
                  <Button
                    id="update-plugin"
                    label={l("检查并更新…", "Check for updates…")}
                    disabled={busy() || form().changed || !available()}
                    onPress={() => work(prepare)}
                  />
                </>
              )}
            </Setting>
            {!candidate() ? (
              <>
                <Disclosure title={l("插件信息", "Plugin information")}>
                  <Label>{manifest()?.description}</Label>
                  <Hint>{l("安装来源", "Install source") + " · " + shown()?.origin}</Hint>
                  {shown()?.revision ? <Hint>{l("固定提交", "Pinned commit") + " · " + shown()?.revision}</Hint> : null}
                </Disclosure>
                <Row style={{ paddingVertical: 12 }}>
                  <Space />
                  <Button
                    id="remove-plugin"
                    kind="danger"
                    label={l("卸载…", "Uninstall…")}
                    disabled={busy()}
                    onPress={() => uninstall.set(true)}
                  />
                </Row>
              </>
            ) : null}
          </Group>
        </>
      ) : null}
      {uninstall() && id ? (
        <Modal
          width={570}
          danger
          busy={busy()}
          title={l(`卸载“${p.source?.name}”？`, `Uninstall “${p.source?.name}”?`)}
          close={cancelRemove}
          footer={
            <Row wrap>
              <Button label={l("取消", "Cancel")} disabled={busy()} onPress={cancelRemove} />
              <Button
                id="uninstall-keep"
                label={l("卸载，保留记录", "Uninstall and keep records")}
                disabled={busy()}
                onPress={() => remove(false)}
              />
              {canDelete() ? (
                <Button
                  kind="danger"
                  id="uninstall-delete"
                  label={l("卸载并删除它的全部记录", "Uninstall and delete all its records")}
                  disabled={busy()}
                  onPress={() => remove(true)}
                />
              ) : null}
            </Row>
          }
        >
          <Label>
            {canDelete()
              ? l(
                  "插件会先停用。删除记录不能恢复，相关事项与总结会按剩余记录重新整理。",
                  "The plugin is disabled first. Deleting its records is permanent, and affected summaries are rebuilt from the remaining records.",
                )
              : l(
                  "远端模式下可以卸载这个插件，已保存的记录会保留。",
                  "You can uninstall this plugin in remote mode and keep its saved records.",
                )}
          </Label>
          {processing() ? <Hint>{l("正在处理…", "Processing…")}</Hint> : null}
          {job.error() ? <Hint danger>{explain(job.error())}</Hint> : null}
        </Modal>
      ) : null}
      {processing() && !uninstall() ? <Hint>{l("正在处理…", "Processing…")}</Hint> : null}
      {job.error() && !uninstall() ? <Hint danger>{explain(job.error())}</Hint> : null}
      {!available() ? <Hint>{unavailable}</Hint> : null}
    </>
  );
}
