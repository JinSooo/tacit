import { useEffect, useState, type ReactNode } from "react";
import { api } from "./api";
import type { CheckedTarget, PairedChannel, ParsedInvitation, RemoteBackendSnapshot, RemoteChannel, SwitchPreview } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import type { Lang } from "./i18n";
import { dateTime, Help, Row, Section } from "./SettingsControls";
import { settingsWords } from "./words";

type Step = "choose" | "target" | "confirm";

function channelLabel(channel: RemoteChannel | null | undefined, lang: Lang): string {
  const l = (zh: string, en: string) => (lang === "zh" ? zh : en);
  if (!channel) return l("未连接", "Offline");
  if (channel.kind === "direct") return l("直连", "Direct");
  if (channel.kind === "relay") return l("中转信箱", "Relay");
  return l("未连接", "Offline");
}

function pairedChannelLabel(channel: PairedChannel, lang: Lang): string {
  const l = (zh: string, en: string) => (lang === "zh" ? zh : en);
  if (channel === "relay") return l("中转信箱", "Relay");
  return `${l("直连", "Direct")} (${channel.direct.origin})`;
}

function describeRemoteError(error: unknown, lang: Lang): string {
  const l = (zh: string, en: string) => (lang === "zh" ? zh : en);
  const code = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  switch (code) {
    case "invalid_invite":
      return l("邀请链接格式不对，请完整复制后再试。", "That invitation link is invalid. Copy the full link and try again.");
    case "invite_expired":
      return l("邀请链接已过期，请在另一台电脑重新生成。", "This invitation link has expired. Generate a new one on the other computer.");
    case "requires_admin_invite":
      return l("连接另一台电脑需要使用管理邀请链接。", "Connecting another computer requires an admin invitation link.");
    case "hub_mismatch":
      return l("这个邀请链接属于另一台后台服务，不能用于重新配对当前连接。", "This invitation belongs to a different backend and cannot re-pair the current connection.");
    case "invalid_manual_address":
      return l("地址格式不对，请输入类似 http://192.168.1.10:47824 或 https://tacit.example.com 的地址。", "Invalid address. Enter an origin like http://192.168.1.10:47824 or https://tacit.example.com.");
    case "unreachable":
      return l("连不上远端后台。如果在同一局域网或 Tailscale 下，可以手动填写直连地址重试。", "Could not reach the remote backend. If on the same network or Tailscale, enter its direct address and retry.");
    case "invite_rejected":
      return l("远端后台拒绝了这个邀请链接，可能已被使用或取消。", "The remote backend rejected this invitation. It may have been used or cancelled.");
    case "relay_timeout":
      return l("通过中转信箱等待响应超时，请确认远端后台在线后重试。", "Timed out waiting via relay. Make sure the remote backend is online and try again.");
    case "reconcile_failed":
    case "reconcile_offline":
      return l("暂时无法核对远端删除与隐私变更，为避免恢复已删记录，未切回本机。请连上远端后台后再试。", "Could not reconcile remote deletions and privacy changes. Staying on remote to avoid restoring deleted records; try again when online.");
    case "backup_delete_blocked":
      return l("历史导入还没完成，暂时不能删除本地备份。", "Finish history import before deleting the local backup.");
    default:
      return l("操作未完成，请稍后重试。", "Couldn’t finish. Try again later.");
  }
}

export function SettingsRemoteBackend({
  lang,
  remote,
  onChanged,
  openModels,
  children,
}: {
  lang: Lang;
  remote?: RemoteBackendSnapshot;
  onChanged: () => Promise<void>;
  openModels: () => void;
  children?: ReactNode;
}) {
  const t = settingsWords(lang);
  const l = t.l;
  const isRemote = remote?.mode === "remote";
  const [step, setStep] = useState<Step | null>(null);
  const [repairing, setRepairing] = useState(false);
  const [inviteText, setInviteText] = useState("");
  const [parsed, setParsed] = useState<ParsedInvitation | null>(null);
  const [manualAddr, setManualAddr] = useState("");
  const [offerManual, setOfferManual] = useState(false);
  const [target, setTarget] = useState<CheckedTarget | null>(null);
  const [preview, setPreview] = useState<SwitchPreview | null>(null);
  const [devicesConfirmed, setDevicesConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmSwitchBack, setConfirmSwitchBack] = useState(false);
  const [confirmDeleteBackup, setConfirmDeleteBackup] = useState(false);

  // Parse pasted invitation locally as the user types.
  useEffect(() => {
    if (step !== "choose") return;
    const trimmed = inviteText.trim();
    if (!trimmed) {
      setParsed(null);
      return;
    }
    let active = true;
    void api
      .remoteParseInvite(trimmed)
      .then(info => {
        if (!active) return;
        setParsed(info);
        setError(null);
      })
      .catch(err => {
        if (!active) return;
        setParsed(null);
        if (trimmed.startsWith("tacit://")) setError(describeRemoteError(err, lang));
      });
    return () => {
      active = false;
    };
  }, [inviteText, step, lang]);

  function openWizard(forRepair: boolean) {
    setStep("choose");
    setRepairing(forRepair);
    setInviteText("");
    setParsed(null);
    setManualAddr("");
    setOfferManual(false);
    setTarget(null);
    setPreview(null);
    setDevicesConfirmed(false);
    setError(null);
  }

  async function cancelWizard() {
    setBusy(true);
    setError(null);
    try {
      await api.remoteCancelPending();
    } catch {
      // Ignore cleanup errors.
    } finally {
      setBusy(false);
      setBusyLabel(null);
      setStep(null);
      setRepairing(false);
      setTarget(null);
      setPreview(null);
    }
  }

  async function checkConnection() {
    if (!inviteText.trim()) return;
    setBusy(true);
    setBusyLabel(l("正在检查连接…", "Checking connection…"));
    setError(null);
    try {
      const checked = await api.remoteCheckConnection(inviteText.trim(), manualAddr.trim() || undefined, repairing);
      setTarget(checked);
      setStep("target");
    } catch (err) {
      const code = typeof err === "string" ? err : err instanceof Error ? err.message : "";
      if (code === "unreachable" || code === "relay_timeout") setOfferManual(true);
      setError(describeRemoteError(err, lang));
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  }

  async function proceedFromTarget() {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      if (repairing) {
        setBusyLabel(l("正在更新连接…", "Updating connection…"));
        await api.remoteCommitSwitch();
        setStep(null);
        setRepairing(false);
        setTarget(null);
        await onChanged();
      } else {
        setBusyLabel(l("正在清点本机记录…", "Counting local records…"));
        const nextPreview = await api.remoteSwitchPreview();
        setPreview(nextPreview);
        setDevicesConfirmed(nextPreview.paired_devices.length === 0);
        setStep("confirm");
      }
    } catch (err) {
      setError(describeRemoteError(err, lang));
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  }

  async function commitSwitch() {
    setBusy(true);
    setBusyLabel(l("正在切换后台服务…", "Switching backend…"));
    setError(null);
    try {
      await api.remoteCommitSwitch();
      setStep(null);
      setTarget(null);
      setPreview(null);
      await onChanged();
    } catch (err) {
      setError(describeRemoteError(err, lang));
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  }

  async function reconnect(hubId: string) {
    setBusy(true);
    setBusyLabel(l("正在重新连接…", "Reconnecting…"));
    setError(null);
    try {
      await api.remoteReconnectRetained(hubId);
      await onChanged();
    } catch (err) {
      setError(describeRemoteError(err, lang));
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  }

  async function reauthenticate() {
    setBusy(true);
    setBusyLabel(l("正在恢复连接…", "Restoring connection…"));
    setError(null);
    try {
      await api.remoteReauthenticate(manualAddr.trim() || undefined);
      await onChanged();
    } catch (err) {
      setError(describeRemoteError(err, lang));
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  }

  async function toggleImportPause(paused: boolean) {
    setBusy(true);
    setError(null);
    try {
      if (paused) await api.remoteResumeImport();
      else await api.remotePauseImport();
      await onChanged();
    } catch (err) {
      setError(describeRemoteError(err, lang));
    } finally {
      setBusy(false);
    }
  }

  async function switchBack() {
    setBusy(true);
    setBusyLabel(l("正在核对并切回这台电脑…", "Reconciling and switching back…"));
    setError(null);
    try {
      await api.remoteSwitchBack();
      setConfirmSwitchBack(false);
      await onChanged();
    } catch (err) {
      setConfirmSwitchBack(false);
      setError(describeRemoteError(err, lang));
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  }

  async function deleteBackup() {
    setBusy(true);
    setError(null);
    try {
      await api.remoteDeleteBackup();
      setConfirmDeleteBackup(false);
      await onChanged();
    } catch (err) {
      setConfirmDeleteBackup(false);
      setError(describeRemoteError(err, lang));
    } finally {
      setBusy(false);
    }
  }

  const remoteName = remote?.hub_name || l("远端后台", "Remote backend");
  const importState = remote?.import;
  const importing = Boolean(importState && !importState.finished && (importState.active || importState.paused || importState.total > 0));
  const backup = remote?.local_backup;

  return <>
    <Section title={t.background}>
      {isRemote ? (
        <Row
          title={l(`已连接到 ${remoteName}`, `Connected to ${remoteName}`)}
          detail={remote?.direct_origin ? <code>{remote.direct_origin}</code> : undefined}
        >
          <span className="muted">{channelLabel(remote?.channel, lang)}</span>
        </Row>
      ) : (
        <Row title={<>{l("当前后台", "Current backend")} <Help lang={lang} label={t.background}>{l(
          "本机后台服务只在 127.0.0.1 监听，配对其他设备后才开放局域网端口。",
          "The local backend listens on 127.0.0.1 until you pair another device.",
        )}</Help></>}>
          <span className="muted">{l("这台电脑", "This computer")}</span>
          {!step && (
            <button type="button" className="text-button" disabled={busy} onClick={() => openWizard(false)}>
              {l("连接远端后台", "Connect to remote backend")}
            </button>
          )}
        </Row>
      )}

      {/* Local backend rows (address, port, details) when running locally and wizard is closed */}
      {!isRemote && !step && children}

      {/* Frozen / revoked state on remote */}
      {isRemote && remote?.frozen && !step && (
        <div className="remote-panel">
          <p className="settings-message attention" role="alert">
            {l("远端后台暂时无法验证这台电脑。可以填写直连地址重试恢复，或使用新的管理邀请链接重新配对。", "The remote backend could not verify this computer. Enter a direct address to restore, or re-pair with a new admin invitation link.")}
          </p>
          <Row title={l("直连地址", "Direct address")}>
            <input
              type="url"
              value={manualAddr}
              placeholder="http://192.168.1.10:47824"
              disabled={busy}
              onChange={event => setManualAddr(event.target.value)}
            />
          </Row>
          <div className="remote-actions">
            <button type="button" className="text-button neutral" disabled={busy} onClick={() => void reauthenticate()}>
              {l("恢复连接", "Restore connection")}
            </button>
            <button type="button" className="text-button" disabled={busy} onClick={() => openWizard(true)}>
              {l("重新配对", "Re-pair")}
            </button>
            <button type="button" className="text-button neutral" disabled={busy} onClick={() => setConfirmSwitchBack(true)}>
              {l("切回这台电脑", "Switch back to this computer")}
            </button>
          </div>
        </div>
      )}

      {/* Wizard Steps 1-3 */}
      {step === "choose" && (
        <div className="remote-panel">
          <Row
            title={repairing ? l("重新配对", "Re-pair") : l("粘贴邀请链接", "Paste invitation link")}
            detail={!repairing ? l("第 1 步 / 共 3 步", "Step 1 of 3") : undefined}
          >
            <input
              type="password"
              aria-label={l("邀请链接", "Invitation link")}
              placeholder={l("在另一台电脑的“设备与连接”里复制管理邀请链接", "Copy an admin invitation link from Devices & connections on the other computer")}
              value={inviteText}
              disabled={busy}
              onChange={event => setInviteText(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Enter" && inviteText.trim() && !busy) void checkConnection();
              }}
            />
          </Row>
          {parsed && (
            <>
              <Row title={l("远端名称", "Backend name")}><span>{parsed.hub_name}</span></Row>
              {parsed.addrs.map(addr => (
                <Row key={addr} title={l("候选地址", "Address")}><code>{addr}</code></Row>
              ))}
              <Row title={l("有效期至", "Expires")}><span>{dateTime(parsed.expires_at, lang)}</span></Row>
            </>
          )}
          {(parsed || offerManual) && (
            <Row title={l("直连地址（可选）", "Direct address (optional)")}>
              <input
                type="url"
                aria-label={l("直连地址", "Direct address")}
                placeholder="http://192.168.1.10:47824"
                value={manualAddr}
                disabled={busy}
                onChange={event => setManualAddr(event.target.value)}
              />
            </Row>
          )}
          <div className="remote-actions">
            <button type="button" className="text-button neutral" disabled={busy} onClick={() => void cancelWizard()}>
              {t.cancel}
            </button>
            <button
              type="button"
              className="text-button"
              disabled={busy || !inviteText.trim()}
              onClick={() => void checkConnection()}
            >
              {offerManual ? l("重试", "Retry") : l("检查连接", "Check connection")}
            </button>
          </div>
        </div>
      )}

      {step === "target" && target && (
        <div className="remote-panel">
          <Row
            title={repairing ? l("确认重新配对", "Confirm re-pairing") : l("确认目标后台", "Confirm target backend")}
            detail={!repairing ? l("第 2 步 / 共 3 步", "Step 2 of 3") : undefined}
          />
          <Row title={l("远端名称", "Backend name")}><span>{target.hub_name}</span></Row>
          <Row title={l("连接方式", "Connection")}><span>{pairedChannelLabel(target.channel, lang)}</span></Row>
          {target.channel === "relay" && (
            <p className="settings-message muted">
              {l("当前通过中转信箱连接。AI 工具需要与远端后台直连才能查询上下文。", "Connected through relay. AI tools require a direct connection to query context.")}
            </p>
          )}
          <div className="remote-actions">
            <button type="button" className="text-button neutral" disabled={busy} onClick={() => void cancelWizard()}>
              {t.cancel}
            </button>
            <button type="button" className="text-button" disabled={busy} onClick={() => void proceedFromTarget()}>
              {repairing ? l("重新配对", "Re-pair") : l("继续", "Continue")}
            </button>
          </div>
        </div>
      )}

      {step === "confirm" && preview && (
        <div className="remote-panel">
          <Row title={l("确认切换后台", "Confirm switch")} detail={l("第 3 步 / 共 3 步", "Step 3 of 3")} />
          <Row title={l("准备上传的历史记录", "History records to upload")}>
            <span className="mono-numbers">{preview.total.toLocaleString()}</span>
          </Row>
          <Row title={l("留在本地的私密记录", "Private records staying local")}>
            <span className="mono-numbers">{preview.private_count.toLocaleString()}</span>
          </Row>
          <Row title={l("本地备份位置", "Local backup path")} detail={<code>{preview.backup_path}</code>} />
          {preview.paired_devices.length > 0 && (
            <div className="remote-warning">
              <p className="settings-message">
                {l("以下已配对到这台电脑的设备在切换后需要重新配对到远端后台：", "These devices paired with this computer will need to be paired with the remote backend:")}
              </p>
              <ul className="checklist">
                {preview.paired_devices.map(dev => <li key={dev.id}>{dev.name}</li>)}
              </ul>
              <label className="remote-checkbox">
                <input
                  type="checkbox"
                  checked={devicesConfirmed}
                  disabled={busy}
                  onChange={event => setDevicesConfirmed(event.target.checked)}
                />
                <span>{l("我知道这些设备需要重新配对", "I understand these devices will need to re-pair")}</span>
              </label>
            </div>
          )}
          <div className="remote-actions">
            <button type="button" className="text-button neutral" disabled={busy} onClick={() => void cancelWizard()}>
              {t.cancel}
            </button>
            <button
              type="button"
              className="text-button"
              disabled={busy || !devicesConfirmed}
              onClick={() => void commitSwitch()}
            >
              {l("切换后台", "Switch backend")}
            </button>
          </div>
        </div>
      )}

      {/* Active history import progress */}
      {isRemote && !remote?.frozen && !step && importing && importState && (
        <div className="remote-panel">
          <Row
            title={l("正在导入本机历史记录", "Importing local history")}
            detail={
              <span className="mono-numbers">
                {l(`已确认 ${importState.confirmed.toLocaleString()} / ${importState.total.toLocaleString()} 条`, `Confirmed ${importState.confirmed.toLocaleString()} / ${importState.total.toLocaleString()}`)}
              </span>
            }
          >
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void toggleImportPause(importState.paused)}
            >
              {importState.paused ? l("继续导入", "Resume import") : l("暂停导入", "Pause import")}
            </button>
          </Row>
          <progress className="remote-progress" value={importState.confirmed} max={Math.max(1, importState.total)} />
          {(importState.counts.exists > 0 || importState.counts.conflict > 0 || importState.counts.rejected > 0) && (
            <p className="row-sub">
              {l(
                `已有 ${importState.counts.exists} 条 · 跳过/冲突 ${importState.counts.conflict + importState.counts.rejected} 条`,
                `Already present: ${importState.counts.exists} · Skipped/conflict: ${importState.counts.conflict + importState.counts.rejected}`,
              )}
            </p>
          )}
          {importState.last_error && (
            <p className="settings-message attention" role="alert">{importState.last_error}</p>
          )}
        </div>
      )}

      {/* Normal connected remote actions */}
      {isRemote && !remote?.frozen && !step && (
        <>
          {remote?.channel?.kind === "relay" && (
            <p className="settings-message muted">
              {l("当前通过中转信箱连接，AI 工具需要与远端后台直连才能查询上下文。", "Currently connected via relay. AI tools need a direct connection to the remote backend to query context.")}
            </p>
          )}
          <div className="remote-actions">
            <button type="button" className="text-button" disabled={busy} onClick={openModels}>
              {l("管理 AI 模型", "AI models")}
            </button>
            <button type="button" className="text-button neutral" disabled={busy} onClick={() => openWizard(false)}>
              {l("连接其他远端后台", "Connect another remote")}
            </button>
            <button type="button" className="text-button neutral" disabled={busy} onClick={() => setConfirmSwitchBack(true)}>
              {l("切回这台电脑", "Switch back to this computer")}
            </button>
          </div>
        </>
      )}

      {/* Retained remote reconnect shortcuts when in local mode */}
      {!isRemote && !step && (remote?.retained?.length ?? 0) > 0 && (
        <>
          {remote!.retained.map(item => (
            <Row
              key={item.hub_id}
              title={l(`重新连接 ${item.hub_name || "远端后台"}`, `Reconnect ${item.hub_name || "remote backend"}`)}
              detail={item.frozen ? l("上次连接已失效，重新连接后可能需要重新配对", "Previous link expired; re-pairing may be needed") : undefined}
            >
              <button type="button" className="text-button" disabled={busy} onClick={() => void reconnect(item.hub_id)}>
                {l("重新连接", "Reconnect")}
              </button>
            </Row>
          ))}
        </>
      )}

      {busyLabel && <p className="settings-message muted" role="status">{busyLabel}</p>}
      {error && <p className="settings-message attention" role="alert">{error}</p>}
    </Section>

    {isRemote && backup?.exists && (
      <Section title={l("本地备份", "Local backup")}>
        <Row title={l("备份位置", "Backup path")} detail={<code>{backup.path}</code>} />
        <Row
          title={l("移除本地备份", "Delete local backup")}
          detail={
            !backup.can_delete
              ? l("历史记录导入完成后才能删除本地备份。", "Local backup can be deleted after history import finishes.")
              : l("删除后将无法再切回这份旧的本地记录库。", "Once deleted, this local backup cannot be restored.")
          }
        >
          <button
            type="button"
            className="text-button attention"
            disabled={busy || !backup.can_delete}
            onClick={() => setConfirmDeleteBackup(true)}
          >
            {l("删除本地备份…", "Delete local backup…")}
          </button>
        </Row>
      </Section>
    )}

    {confirmSwitchBack && (
      <ConfirmDialog title={l("切回这台电脑？", "Switch back to this computer?")} close={() => { if (!busy) setConfirmSwitchBack(false); }}>
        <p>
          {l(
            "会先向远端后台核对删除与隐私变更，再恢复这台电脑上的后台服务。远端连接信息会保留，以后可以再连回去。",
            "Tacit will reconcile remote deletions and privacy changes first, then resume the local backend on this computer. Your remote link is kept so you can reconnect later.",
          )}
        </p>
        <div className="dialog-actions">
          <button type="button" className="text-button neutral" disabled={busy} onClick={() => setConfirmSwitchBack(false)}>
            {t.cancel}
          </button>
          <button type="button" className="text-button" disabled={busy} onClick={() => void switchBack()}>
            {l("切回这台电脑", "Switch back")}
          </button>
        </div>
      </ConfirmDialog>
    )}

    {confirmDeleteBackup && (
      <ConfirmDialog title={l("删除本地备份？", "Delete local backup?")} close={() => { if (!busy) setConfirmDeleteBackup(false); }}>
        <p>
          {l(
            "这会永久删除切换前保留在这台电脑上的旧数据库和本地私密记录，操作不可恢复。",
            "This permanently deletes the pre-switch local database and any local-only private records on this computer.",
          )}
        </p>
        <div className="dialog-actions">
          <button type="button" className="text-button neutral" disabled={busy} onClick={() => setConfirmDeleteBackup(false)}>
            {t.cancel}
          </button>
          <button type="button" className="text-button attention" disabled={busy} onClick={() => void deleteBackup()}>
            {t.delete}
          </button>
        </div>
      </ConfirmDialog>
    )}
  </>;
}
