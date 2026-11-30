import { useEffect, useState } from "react";
import { api, RequestError } from "./api";
import type { Lang } from "./i18n";
import { dateTime, Row, Section, SettingsError } from "./SettingsControls";
import type { RelaySettings } from "./settingsTypes";
import { useResource } from "./useResource";
import { settingsWords } from "./words";

export function SettingsRelay({ lang, ready, revision }: { lang: Lang; ready: boolean; revision: number }) {
  const t = settingsWords(lang);
  const l = t.l;
  const { data, error } = useResource("relay-settings:" + revision, api.relaySettings, 15_000, ready);
  const [localData, setLocalData] = useState<RelaySettings>();
  const current = localData ?? data;
  const [mode, setMode] = useState<"off" | "custom">("off");
  const [url, setUrl] = useState("");
  const [code, setCode] = useState("");
  const [initialized, setInitialized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testNote, setTestNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setLocalData(undefined);
    setInitialized(false);
    setTestNote(null);
    setSaveError(null);
  }, [revision]);

  useEffect(() => {
    if (!current || initialized) return;
    setMode(current.mode);
    setUrl(current.url ?? "");
    setInitialized(true);
  }, [current, initialized]);

  if (!ready) return null;
  if (error && !current) {
    return <Section title={l("中转信箱", "Relay mailbox")}><SettingsError lang={lang} /></Section>;
  }
  if (!current) return null;

  const dirty = mode !== current.mode || (mode === "custom" && (url.trim() !== (current.url ?? "") || code.trim().length > 0));
  const pausedUntil = current.paused_until ? dateTime(current.paused_until, lang) : null;
  const statusText = current.mode === "off"
    ? l("已关闭", "Off")
    : pausedUntil
      ? l(`已限流，${pausedUntil} 后重试`, `Rate limited, retrying after ${pausedUntil}`)
      : current.connected
        ? l("已连接", "Connected")
        : l("未连接", "Disconnected");

  async function runTest() {
    if (!url.trim()) return;
    setBusy(true);
    setTestNote(null);
    setSaveError(null);
    try {
      const result = await api.testRelay(url.trim());
      const mb = Math.round(result.limits.space_bytes / 1_048_576);
      setTestNote({
        ok: true,
        text: l(
          `连接正常（空间上限 ${mb} MB，保留 ${result.limits.retention_days} 天）。`,
          `Connection OK (${mb} MB space limit, ${result.limits.retention_days}-day retention).`,
        ),
      });
    } catch (err) {
      const status = err instanceof RequestError ? err.status : 0;
      setTestNote({
        ok: false,
        text: status === 400
          ? l("这个地址不是 Tacit 中转信箱。", "That address is not a Tacit relay mailbox.")
          : l("暂时连不上这个中转信箱。", "Could not reach this relay mailbox."),
      });
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setSaveError(null);
    setTestNote(null);
    try {
      const next = mode === "off"
        ? await api.saveRelay({ mode: "off" })
        : await api.saveRelay({ mode: "custom", url: url.trim(), ...(code.trim() ? { code: code.trim() } : {}) });
      setLocalData(next);
      setMode(next.mode);
      setUrl(next.url ?? "");
      setCode("");
    } catch (err) {
      const status = err instanceof RequestError ? err.status : 0;
      setSaveError(
        status === 403
          ? l("开通码无效或无权创建空间。", "Invalid creation code or access denied.")
          : status === 429
            ? l("中转信箱请求过多，请稍后再试。", "Relay rate limit reached. Try again later.")
            : l("保存中转信箱设置失败，请检查地址后重试。", "Failed to save relay settings. Check the URL and try again."),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section
      title={l("中转信箱", "Relay mailbox")}
      footer={
        <span className="muted">
          {l(
            "不在同一局域网时通过中转信箱收发端到端加密消息，中转服务看不到内容；私密记录绝不经过信箱。",
            "When devices are on different networks, end-to-end encrypted envelopes pass through the relay. The relay cannot read content, and private records never cross it.",
          )}
        </span>
      }
    >
      <Row title={l("模式", "Mode")} detail={statusText}>
        <select
          aria-label={l("中转信箱模式", "Relay mode")}
          value={mode}
          disabled={busy}
          onChange={event => {
            setMode(event.target.value as "off" | "custom");
            setSaveError(null);
            setTestNote(null);
          }}
        >
          <option value="off">{l("关闭（仅局域网或直连）", "Off (LAN / direct only)")}</option>
          <option value="custom">{l("自定义中转信箱", "Custom relay")}</option>
        </select>
      </Row>

      {mode === "custom" && (
        <>
          <Row title={l("信箱地址", "Relay URL")}>
            <input
              type="url"
              aria-label={l("信箱地址", "Relay URL")}
              placeholder="https://relay.example.com"
              value={url}
              disabled={busy}
              onChange={event => setUrl(event.target.value)}
            />
          </Row>
          <Row title={l("开通码（可选）", "Creation code (optional)")}>
            <input
              type="password"
              aria-label={l("开通码", "Creation code")}
              placeholder={l("需要时填写", "If required by relay")}
              value={code}
              disabled={busy}
              onChange={event => setCode(event.target.value)}
            />
          </Row>
        </>
      )}

      {current.mode === "custom" && current.usage && (
        <Row title={l("今日请求次数", "Requests today")}>
          <span className="mono-numbers">
            {current.usage.requests.toLocaleString()}
            {current.last_fetch_at ? ` · ${l("上次收信", "Last fetch")} ${dateTime(current.last_fetch_at, lang)}` : ""}
          </span>
        </Row>
      )}

      {current.retiring.length > 0 && (
        <Row
          title={l("旧信箱迁移中", "Retiring relay")}
          detail={l(
            `仍有 ${current.retiring.length} 个旧信箱空间等待设备切换完成。`,
            `${current.retiring.length} retiring relay space(s) waiting for devices to migrate.`,
          )}
        />
      )}

      {(dirty || mode === "custom") && (
        <div className="remote-actions">
          {mode === "custom" && (
            <button type="button" className="text-button neutral" disabled={busy || !url.trim()} onClick={() => void runTest()}>
              {l("测试连接", "Test connection")}
            </button>
          )}
          {dirty && (
            <button
              type="button"
              className="text-button"
              disabled={busy || (mode === "custom" && !url.trim())}
              onClick={() => void save()}
            >
              {busy ? t.working : t.save}
            </button>
          )}
        </div>
      )}

      {testNote && (
        <p className={`settings-message ${testNote.ok ? "muted" : "attention"}`} role="status">
          {testNote.text}
        </p>
      )}
      {saveError && <p className="settings-message attention" role="alert">{saveError}</p>}
    </Section>
  );
}
