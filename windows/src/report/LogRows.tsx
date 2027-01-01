import { computed, effect, List, signal, View, type JSX } from "nsh";
import { hubRequest } from "../api";
import { dayTitle, localDay, toDayKey } from "../dates";
import { formatTime, type Lang } from "../i18n";
import { generation, lang, ready, t, withdrawal } from "../session";
import { Button, Disclosure, Failure, Hint, Label, Line, Loading, Prose, Row, Setting, Stack } from "../ui/Controls";
import { action, read } from "../useResource";
import { reportWords } from "./words";

export type LogPage<T> = { entries: T[]; next: string | null };
export function useLogPage<T extends { id: string }>(
  load: (cursor?: string) => Promise<LogPage<T>>,
  scope: () => string,
  poll = 0,
) {
  const key = () => JSON.stringify([generation(), withdrawal(), scope()]);
  const first = read(() => load(), { key, enabled: ready, interval: poll });
  const held = signal<LogPage<T>>(),
    older = signal<LogPage<T>>(),
    job = action();
  const page = computed(() => older() ?? held() ?? first.value());
  effect(() => {
    key();
    held.set(undefined);
    older.set(undefined);
    job.clear();
  });
  function more() {
    const before = page(),
      started = key();
    if (!before?.next || job.busy()) return;
    void job.run(
      () => load(before.next!),
      (added) => {
        if (started !== key()) return;
        const seen = new Set(before.entries.map((row) => row.id));
        older.set({
          entries: before.entries.concat(added.entries.filter((row) => !seen.has(row.id))),
          next: added.next === before.next ? null : added.next,
        });
      },
    );
  }
  return {
    page,
    busy: job.busy,
    error: () => job.error() || first.error(),
    more,
    retry: () => {
      if (job.error()) more();
      else first.reload();
    },
    hold: (on: boolean) => held.set(on ? page() : undefined),
  };
}
type Entry = { id: string; at?: string };
export function logDays<T extends Entry>(entries: T[], group?: (rows: T[]) => T[][]) {
  const days = new Map<string, T[]>();
  for (const item of entries) {
    const date = new Date(item.at ?? ""),
      key = Number.isFinite(+date) ? toDayKey(date) : "";
    const rows = days.get(key) ?? [];
    rows.push(item);
    days.set(key, rows);
  }
  return [...days].flatMap(([date, rows]) =>
    (group ? group(rows) : rows.map((row) => [row])).map((items, i) => ({
      id: items[0]!.id,
      day: i === 0 ? (date ? dayTitle(localDay(date), lang()) : t("时间未知", "Time unknown")) : "",
      items,
    })),
  );
}
export function LogList<T extends Entry>(p: {
  id: string;
  data: ReturnType<typeof useLogPage<T>>;
  group?: (rows: T[]) => T[][];
  empty: string;
  auto?: boolean;
  render: (items: T[]) => JSX.Element;
}) {
  const rows = computed(() => logDays(p.data.page()?.entries ?? [], p.group));
  return (
    <List
      testID={p.id}
      each={rows()}
      keyExtractor={(row) => row.id}
      estimatedItemSize={63}
      style={{ flex: 1 }}
      onLoadMore={() => {
        if (p.auto && !p.data.error()) p.data.more();
      }}
      footer={() => (
        <View style={{ paddingVertical: 20, gap: 10 }}>
          <Failure error={p.data.error()} retry={p.data.retry} />
          {!p.data.error() && (!p.data.page() || p.data.busy()) ? <Loading /> : null}
          {p.data.page() && !p.data.error() && !rows().length ? <Hint>{p.empty}</Hint> : null}
          {p.data.page()?.next ? (
            <Row>
              <Button
                kind="link"
                id="more-logs"
                label={t("加载更多", "Load more")}
                disabled={p.data.busy()}
                onPress={p.data.more}
              />
            </Row>
          ) : null}
        </View>
      )}
    >
      {(row) => (
        <View style={{ paddingVertical: 4 }}>
          {row().day ? (
            <View style={{ paddingTop: 12, paddingBottom: 6 }}>
              <Label bold>{row().day}</Label>
            </View>
          ) : null}
          {p.render(row().items)}
          <Line />
        </View>
      )}
    </List>
  );
}
export function LogRow(p: {
  id: string;
  title: string;
  description?: string;
  at?: string;
  open: boolean;
  toggle: () => void;
  danger?: boolean;
  children?: JSX.Element;
}) {
  return (
    <Stack gap={4}>
      <Setting
        id={"log-" + p.id}
        title={p.title}
        detail={p.description}
        expanded={p.open}
        onPress={p.toggle}
        danger={p.danger}
      >
        {p.at ? <Hint>{formatTime(p.at, lang(), "seconds")}</Hint> : null}
      </Setting>
      {p.open ? <View style={{ gap: 6, paddingBottom: 8 }}>{p.children}</View> : null}
    </Stack>
  );
}

export function missingSnapshot(state: string | undefined, lang: Lang) {
  const { l } = reportWords(lang);
  switch (state) {
    case "deleted":
      return l(
        "删除历史记录时，调用正文已一并清空。",
        "The call content was cleared when its history records were deleted.",
      );
    case "expired":
      return l("已超过 7 天，正文已清除。", "The call content was cleared after 7 days.");
    case "not_recorded":
      return l("这次调用没有保存正文，无法还原发送的内容。", "This call has no saved content.");
    case "unavailable":
      return l("当时未能保存正文。", "The call content couldn't be saved.");
    default:
      return l("找不到当时保存的正文。", "The saved call content is unavailable.");
  }
}

interface Snapshot {
  content_state: string;
  transport: string;
  kind: string;
  request: unknown;
  response: string | null;
  redactions?: number;
  response_truncated?: boolean | 0 | 1;
}

export function RunSnapshot(p: { id: string }) {
  const data = read(
    () => hubRequest<Snapshot | null>("/v1/runtime/calls/" + encodeURIComponent(p.id), { missing: null }),
    { key: () => p.id, interval: 5000 },
  );
  const row = computed(() => (data.error() ? undefined : data.value()));
  const context = () => row()?.kind === "context";
  const input = computed(() => {
    const body = row()?.request;
    return context() && body && typeof body === "object" && "text" in body
      ? String(body.text)
      : body == null
        ? ""
        : JSON.stringify(body, null, 2);
  });
  return (
    <>
      <Failure error={data.error()} retry={data.reload} />
      {row()?.content_state === "available" ? (
        <Stack>
          {!context() ? (
            <Hint>
              {row()?.transport === "cli"
                ? t(
                    "这是交给命令行工具的内容，工具内部附加的说明和网络请求不可见。",
                    "This is what Tacit sent to the command-line tool. Instructions and requests added by that tool are hidden.",
                  )
                : t(
                    "这是交给模型服务的请求正文，认证凭据不在其中。",
                    "This is the request body sent to the model service, with credentials excluded.",
                  )}
            </Hint>
          ) : null}
          {row()?.redactions ? (
            <Hint>
              {t(`已隐藏 ${row()!.redactions} 处可能的密钥。`, `${row()!.redactions} possible secrets hidden.`)}
            </Hint>
          ) : null}
          <Disclosure expanded title={context() ? t("当时给出的内容", "Saved content") : t("发送内容", "Request")}>
            <View selectable>
              <Prose size={13}>{input()}</Prose>
            </View>
          </Disclosure>
          {!context() ? (
            <Disclosure
              title={
                row()?.response_truncated
                  ? t("返回内容（仅保留前 128,000 字符）", "First 128,000 characters of the response")
                  : t("返回内容", "Response")
              }
            >
              <View selectable>
                <Prose size={13}>{row()?.response || t("尚无可展示的返回内容。", "No response to show yet.")}</Prose>
              </View>
            </Disclosure>
          ) : null}
        </Stack>
      ) : row() === undefined ? (
        data.error() ? null : (
          <Loading />
        )
      ) : (
        <Hint>{missingSnapshot(row()?.content_state, lang())}</Hint>
      )}
    </>
  );
}
