import { signal } from "nsh";
import { api } from "../api";
import { invoke, onMac } from "../bridge";
import type { DistillRequest, StatusSnapshot } from "../backendTypes";
import { formatTime } from "../i18n";
import { isModelErrorCode, modelErrorText } from "../modelStatus";
import { shiftDay, toDayKey } from "../dates";
import { canonicalRange } from "../localTimeline";
import { maintenanceErrorText } from "../maintenanceErrors";
import { read } from "../useResource";
import { requestErrorMessage, settingsWords } from "../words";
import { Button, Group, Hint, Row, Setting, Stack } from "../ui/Controls";
import { type CatchUpReceipt, type CatchUpTask } from "./pages";
import { managementNotice } from "./remoteWords";

const inProgress = (request: DistillRequest) => request.status === "running" || request.status === "queued";
const requestInterval = (requests?: DistillRequest[]) => (requests?.some(inProgress) ? 3_000 : 30_000);

import { applyStatus as update, canEdit, changed, generation, lang as language, ready, status } from "../session";
import { DateButton } from "../timeline/Calendar";
import { settingsMemory } from "./memory";

export function CatchUp() {
  const lang = language(),
    t = settingsWords(lang),
    { l } = t,
    today = toDayKey();
  const from = signal(shiftDay(today, -29)),
    to = signal(today);
  const memory = settingsMemory(),
    setCatchUpJob = memory.setJob;
  let interval = 30000;
  const requests = read(
    async () => {
      const next = await api.requests();
      interval = requestInterval(next);
      return next;
    },
    { interval: () => interval, enabled: canEdit, key: () => String(generation()), revision: memory.summaryRevision },
  );
  const latest = (kind: string) => requests.value()?.find((request) => request.kind === kind);
  const requestFailed = l(
    "后台服务暂时无法完成操作，请重试。",
    "The background service couldn't complete the request. Try again.",
  );

  function summaryStatus(request: DistillRequest) {
    const { from, to, status, progress, kind, error } = request;
    const range = from && to ? l(`${from} 至 ${to}：`, `${from} to ${to}: `) : "";
    let text: string;
    switch (status) {
      case "queued":
        text = l("排队中，等待后台整理", "Waiting for the background service to summarize");
        break;
      case "running":
        text =
          progress && progress.total > 0 && progress.done < progress.total
            ? l(
                `正在准备，已完成 ${progress.done} 天，共 ${progress.total} 天`,
                `Preparing, ${progress.done.toLocaleString("en")} of ${progress.total.toLocaleString("en")} days complete`,
              )
            : kind === "backfill"
              ? l("正在整理事项和每日时间线", "Summarizing tasks and daily timelines…")
              : l("正在整理", "Summarizing…");
        break;
      case "done":
        text =
          kind !== "backfill" || !progress
            ? l("完成", "Done")
            : progress.total
              ? l(
                  `完成，整理了 ${progress.total} 天`,
                  `Done. Summarized ${progress.total.toLocaleString("en")} ${progress.total === 1 ? "day" : "days"}`,
                )
              : l("完成，这段日期里没有要整理的记录", "Done. No records to summarize in this date range");
        break;
      case "failed": {
        const reason = error
          ? isModelErrorCode(error)
            ? modelErrorText(error, lang)
            : error
          : l("原因不明。", "Unknown error.");
        text = l(`没有成功，${reason}`, `Failed. ${reason}`);
        break;
      }
      default:
        text = status;
    }
    return range + text;
  }

  async function run(task: CatchUpTask, operation: () => Promise<void | CatchUpReceipt>) {
    if (memory.jobs()[task]?.running) return;
    setCatchUpJob(task, { running: true });
    try {
      if (onMac() && task !== "backfill") {
        // The collector also queues the summary after "Read again".
        update(await invoke<StatusSnapshot>("mac_maintenance", { task }));
        setCatchUpJob(task, { running: false });
        return;
      }
      const receipt = await operation();
      if (receipt?.accepted && generation() === memory.owner) changed();
      setCatchUpJob(task, { receipt: receipt || undefined });
    } catch (failure) {
      setCatchUpJob(task, {
        error:
          task === "backfill" ? requestErrorMessage(failure, lang, requestFailed) : maintenanceErrorText(failure, lang),
      });
    }
  }

  function sourceName(source: string) {
    if (source === "agent-sessions") return l("AI 会话", "AI sessions");
    if (source === "browser") return l("浏览器", "Browser");
    return status()?.extensionSources?.items.find((item) => item.id === source)?.name ?? source;
  }

  function importStatus(receipt: CatchUpReceipt) {
    const time = formatTime(receipt.finished_at, lang);
    const accepted = receipt.accepted.toLocaleString(lang);
    const failed = receipt.failed.map(sourceName);
    const summary = receipt.summaryError ?? "";
    return l(
      `${time} 完成，新增 ${accepted} 条${failed.length ? `，${failed.join("、")}没有成功` : ""}${summary && `，${summary}`}`,
      `Finished at ${time}, ${accepted} new ${receipt.accepted === 1 ? "record" : "records"}${failed.length ? `. Could not read ${failed.join(", ")}.` : ""}${summary && ` ${summary}`}`,
    );
  }

  function operation(
    task: CatchUpTask,
    title: string,
    note: string,
    verb: string,
    start: () => Promise<void | CatchUpReceipt>,
    summary?: () => DistillRequest | undefined,
  ) {
    const native = () => status()?.maintenance?.[task];
    const job = () => memory.jobs()[task],
      receipt = () => job()?.receipt;
    const disabled = () =>
      !ready() || !!native()?.running || (onMac() && task !== "backfill" && status()?.extensionSources?.available === false) ||
      !!job()?.running ||
      (task === "backfill" &&
        ((!!summary?.() && inProgress(summary()!)) || !canEdit() || !from() || !to() || from() > to() || to() > today));
    return (
      <Stack gap={6}>
        <Setting title={title} detail={note}>
          <Button
            id={"catchup-" + task}
            disabled={disabled()}
            onPress={() => {
              if (!disabled()) void run(task, start);
            }}
            label={job()?.running || native()?.running ? l("进行中…", "In progress…") : verb}
          />
        </Setting>
        {task === "backfill" ? (
          <Row wrap>
            <DateButton
              id="history-from"
              label={l("从", "From")}
              value={from()}
              max={to() || today}
              change={from.set}
              disabled={!canEdit() || !!job()?.running}
            />
            <Hint>{l("至", "to")}</Hint>
            <DateButton
              id="history-to"
              label={l("至", "To")}
              value={to()}
              min={from()}
              max={today}
              change={to.set}
              disabled={!canEdit() || !!job()?.running}
            />
          </Row>
        ) : null}
        {job()?.error ? (
          <Hint danger>{job()?.error}</Hint>
        ) : native()?.text ? (
          <Hint>{native()?.text}</Hint>
        ) : receipt() ? (
          <Hint danger={!!receipt()?.failed.length || !!receipt()?.summaryError}>{importStatus(receipt()!)}</Hint>
        ) : !onMac() && job() && !job()?.running && !summary?.() && task !== "backfill" ? (
          <Hint>{l("导入完成", "Import finished")}</Hint>
        ) : null}
        {job()?.running && task !== "backfill" ? (
          <Hint>{task === "sync" ? l("正在同步…", "Syncing…") : l("正在导入…", "Importing…")}</Hint>
        ) : null}
        {summary?.() ? (
          <Hint danger={summary()?.status === "failed"}>
            {task === "sync" ? l("整理 · ", "Summary · ") : ""}
            {summaryStatus(summary()!)}
          </Hint>
        ) : null}
      </Stack>
    );
  }
  const load = l("导入", "Import");
  return (
    <Group>
      {status()?.extensionSources?.available === false ? (
        <Hint danger>
          {l(
            "安装不完整，AI 会话和浏览器等数据源暂时不能运行。重新安装 Tacit 就能修好。",
            "Reinstall Tacit to restore sources such as AI sessions and browser history.",
          )}
        </Hint>
      ) : null}
      {operation(
        "sync",
        l("重新读取已开启的来源", "Read enabled sources again"),
        l("跳过已有记录，读完后整理一次。", "Skips saved records, then runs one round of summaries."),
        l("重新读取", "Read again"),
        async () => {
          const { snapshot, receipt } = await api.syncAll();
          update(snapshot);
          if (memory.owner !== generation()) return receipt;
          try {
            await api.requestSummary({ kind: "round" });
            return receipt;
          } catch (failure) {
            return {
              ...receipt,
              summaryError: requestErrorMessage(
                failure,
                lang,
                l("整理没能开始，请稍后重试。", "Summarizing couldn't start. Try again shortly."),
              ),
            };
          }
        },
        () => latest("round"),
      )}
      {operation(
        "recent",
        l("重新导入最近 7 天", "Reimport the past 7 days"),
        l(
          "只补漏掉的 AI 会话和浏览记录，按原计划整理。",
          "Adds missing AI sessions and browser history. Summaries follow your usual schedule.",
        ),
        load,
        () => api.importHistory("recent"),
      )}
      {operation(
        "all",
        l("导入全部历史", "Import all history"),
        l(
          "读取所有可用的 AI 会话和浏览历史，跳过已有记录。可能要几分钟，不会自动整理。",
          "Adds all available AI sessions and browser history without duplicates or summaries. May take a few minutes.",
        ),
        load,
        () => api.importHistory("all"),
      )}
      {operation(
        "backfill",
        l("整理启用前的历史", "Summarize earlier history"),
        l(
          "只把这段时间里未整理的记录发给 AI 模型。",
          "Sends unsummarized records from the selected dates to your AI model.",
        ),
        l("整理", "Summarize"),
        async () => {
          await api.requestSummary({ kind: "backfill", ...canonicalRange(from(), to(), await api.hubTimeZone()) });
        },
        () => latest("backfill"),
      )}

      {requests.error() ? <Hint danger>{requestErrorMessage(requests.error(), lang, requestFailed)}</Hint> : null}
      {ready() && !canEdit() ? (
        <Hint>
          {managementNotice(
            status()?.remote,
            lang,
            l(
              "整理远端后台的历史记录需要直连。",
              "Connect directly to the remote background service to summarize earlier history.",
            ),
          ) ?? t.unavailable}
        </Hint>
      ) : null}
    </Group>
  );
}
