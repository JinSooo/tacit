import { onMac } from "../bridge";
import { MacBackend } from "./MacBackend";
import { cleanup, computed, signal } from "nsh";
import { api, RequestError } from "../api";
import { captureStatus } from "../captureStatus";
import { applyStatus, generation, lang as language, ready, status, t as l } from "../session";
import { Button, Field, Hint, Row, Setting, Space } from "../ui/Controls";
import { read } from "../useResource";
import { SettingsRemoteBackend } from "./RemoteBackend";
import { remoteWords } from "./remoteWords";

export function Backend(p: { id?: string }) {
  async function refresh() {
    try {
      applyStatus(await api.status());
    } catch {
      /* The status poll will recover. */
    }
  }
  if (onMac()) return <MacBackend local={() => <LocalBackend refresh={refresh} />} />;
  return (
    <SettingsRemoteBackend
      startWithInvite={p.id === "invite"}
      onChanged={refresh}
      local={() => <LocalBackend refresh={refresh} />}
    />
  );
}
function LocalBackend(p: { refresh: () => Promise<void> }) {
  const lang = language(),
    words = remoteWords(lang);
  const failure = computed(() => {
    const hub = status()?.hub;
    return hub?.state === "failed" ? hub.message : undefined;
  });
  const saveProblem = computed(() => {
    const snapshot = status();
    return snapshot?.deliveryProblem ?? (snapshot?.delivery?.issue ? captureStatus(snapshot, lang).detail : undefined);
  });
  const offline = computed(() => !!failure() && !ready());
  const draft = signal<string>(),
    busy = signal(false),
    notice = signal<string>(),
    problem = signal<string>();
  const controller = new AbortController();
  cleanup(() => controller.abort());
  const config = read(() => (offline() ? api.offlineHubPort() : api.hubPort()), {
    key: () => generation() + "/" + offline(),
    enabled: () => ready() || offline(),
    interval: 5000,
  });
  const waiting = read(api.waitingRecords, { interval: 5000 }).value;
  const baseline = computed(() => config.value()?.port.toString()),
    port = computed(() => draft() ?? baseline() ?? "");
  const edited = computed(
    () => draft() !== undefined && (busy() || (baseline() !== undefined && draft() !== baseline())),
  );
  const parsed = computed(() => (/^\d+$/.test(port()) ? Number(port()) : 0));
  const valid = computed(() => parsed() >= 1024 && parsed() <= 65535);
  const edit = (value?: string) => {
    draft.set(value);
    notice.set(undefined);
    problem.set(undefined);
  };
  async function apply() {
    if (!valid() || busy() || !edited() || config.value()?.locked || !config.value()) return;
    const next = parsed(),
      wasOffline = offline();
    busy.set(true);
    notice.set(undefined);
    problem.set(undefined);
    try {
      const restarting = wasOffline
        ? (await api.setOfflineHubPort(next), true)
        : (await api.setHubPort(next)).restarting;
      if (controller.signal.aborted) return;
      if (restarting) {
        notice.set(l("后台服务正在重启…", "Restarting the background service…"));
        const deadline = Date.now() + 30_000;
        let updated = false;
        while (!controller.signal.aborted && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          if (controller.signal.aborted) return;
          const current = await api.hubPort().catch(() => undefined);
          if (current?.port === next) {
            updated = true;
            break;
          }
        }
        if (controller.signal.aborted) return;
        if (!updated) {
          notice.set(undefined);
          problem.set(
            l(
              "30 秒内没连上后台服务，可以在「数据与维护」里复制诊断信息排查。",
              "The background service didn't respond within 30 seconds. Copy diagnostics from Data & Maintenance to investigate.",
            ),
          );
          return;
        }
      }
      draft.set(undefined);
      config.reload();
      notice.set(l("端口已更新。", "Port updated."));
      await p.refresh();
    } catch (error) {
      if (!controller.signal.aborted)
        problem.set(
          (error instanceof RequestError && error.status === 409) || error === "port_in_use"
            ? l(`端口 ${next} 已被占用，请换一个。`, `Port ${next} is in use. Choose another one.`)
            : wasOffline
              ? l(
                  "端口没能保存，请检查数据文件夹的访问权限。",
                  "The port couldn't be saved. Check access to the data folder.",
                )
              : l("保存端口设置失败，请重试。", "Couldn't save the port setting. Try again."),
        );
    } finally {
      if (!controller.signal.aborted) busy.set(false);
    }
  }
  const title = l("后台端口", "Backend port");
  return (
    <>
      <Setting title={title} detail={words.localPortNote}>
        <Field
          id="hub-port"
          label={title}
          width={108}
          value={port()}
          change={edit}
          disabled={!config.value() || config.value()?.locked || busy()}
          submit={() => void apply()}
        />
      </Setting>
      {edited() ? (
        <>
          {!valid() ? (
            <Hint danger>{l("端口必须是 1024–65535 之间的整数。", "Enter a whole number from 1024 to 65535.")}</Hint>
          ) : null}
          <Row>
            <Space />
            <Button label={l("撤销修改", "Revert changes")} disabled={busy()} onPress={() => edit()} />
            <Button
              id="apply-port"
              kind="primary"
              label={
                busy()
                  ? l("正在重启…", "Restarting…")
                  : offline()
                    ? l("重新准备", "Prepare again")
                    : l("保存并重启", "Save and restart")
              }
              disabled={!valid() || busy() || !!config.value()?.locked}
              onPress={() => void apply()}
            />
          </Row>
        </>
      ) : null}
      <Setting title={words.webView}>
        <Button
          id="open-status"
          label={l("在浏览器中打开", "Open in browser")}
          onPress={() => void api.openStatus().catch(() => problem.set(words.backendNotReady))}
        />
      </Setting>
      {waiting() !== undefined && waiting() !== 0 ? (
        <Setting title={l("等待保存", "Waiting to save")}>
          <Hint>
            {waiting() === null
              ? l("有待保存的记录", "Records queued")
              : l(waiting() + " 条记录", waiting() + " " + (waiting() === 1 ? "record" : "records"))}
          </Hint>
        </Setting>
      ) : null}
      {!busy() && !!(failure() || saveProblem() || !config.value() || config.error()) ? (
        <Setting
          title={l("状态", "Status")}
          danger={!!(failure() || saveProblem() || config.error())}
          detail={
            failure() ||
            saveProblem() ||
            (config.error()
              ? l("暂时无法读取后台端口。", "Can't read the backend port right now.")
              : l("正在检查…", "Checking…"))
          }
        />
      ) : null}
      {config.value()?.locked ? (
        <Hint>{l("端口由环境变量 RA_PORT 固定，这里不能改。", "The RA_PORT environment variable sets the port.")}</Hint>
      ) : null}
      {notice() ? <Hint>{notice()}</Hint> : null}
      {problem() ? <Hint danger>{problem()}</Hint> : null}
    </>
  );
}
