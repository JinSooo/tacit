import { effect, signal, View } from "nsh";
import { AGENT_TOOLS } from "../../../packages/record/agent-tools";
import { api, auditTarget, hubRequest } from "../api";
import type { AuditRead } from "../backendTypes";
import type { Lang } from "../i18n";
import { recordTimelineFocus } from "../localTimeline";
import { LogList, LogRow, RunSnapshot, useLogPage } from "../report/LogRows";
import { reportWords } from "../report/words";
import { lang as language, openSearchResult, push, select, t } from "../session";
import { Button, Choose, Disclosure, Failure, Hint, Loading, Row } from "../ui/Controls";
import { action as submit, read as resource } from "../useResource";

type Read = AuditRead & {
  bytes?: number;
  args: AuditRead["args"] & Record<string, string | number | string[] | undefined>;
};
type Target = Awaited<ReturnType<typeof auditTarget>>;
type Resolve = (id: string, signal: AbortSignal) => Promise<Target>;

const changes = new Set(["status", "task_status", "project_rename", "summarize", "pause", "resume"]);
const lookup = (read: Read) => !changes.has(read.kind);
function toolLabel(id: string, lang: Lang) {
  const { l } = reportWords(lang);
  if (id === "cli") return l("命令行", "Command line");
  if (id === "mcp") return l("其他 AI 工具", "Other AI tool");
  if (id === "ask") return l("问一问", "Ask");
  return AGENT_TOOLS.find((tool) => tool.id === id)?.label ?? id;
}

const failed = (read: Read) => read.ok === false || read.ok === 0;

function groups(reads: Read[]) {
  const result: Read[][] = [];
  const key = (read: Read) =>
    JSON.stringify([
      read.tool,
      read.kind,
      failed(read),
      Object.entries(read.args).sort(([a], [b]) => a.localeCompare(b)),
      lookup(read) ? null : read.result_ids,
    ]);
  for (const read of reads) {
    const previous = result.at(-1);
    if (previous?.[0] && key(previous[0]) === key(read)) previous.push(read);
    else result.push([read]);
  }
  return result;
}

// Hub target resolution probes tasks, projects and records. Share the budget across all expanded rows.
function targetQueue(): Resolve {
  let active = 0;
  const pending: (() => void)[] = [];
  return async (id, signal) => {
    if (active >= 6) await new Promise<void>((resolve) => pending.push(resolve));
    active++;
    try {
      signal.throwIfAborted();
      return await auditTarget(id, signal);
    } finally {
      active--;
      pending.shift()?.();
    }
  };
}

function action(read: Read, lang: Lang) {
  const { l } = reportWords(lang),
    { args } = read;
  switch (read.kind) {
    case "context":
      return args.event === "compact"
        ? l("旧版在对话压缩后重新提供记录", "Earlier versions restored context after compaction")
        : args.event
          ? l("旧版在新会话开始时提供记录", "Earlier versions provided context at session start")
          : l("查看项目进展", "View project progress");
    case "now":
      return l("查看此刻", "View now");
    case "get":
      switch (args.level ?? "brief") {
        case "brief":
          return l("读取简介", "Read brief");
        case "detail":
          return l("读取详情", "Read details");
        case "evidence":
          return l("读取依据", "Read supporting records");
        default:
          return l("读取内容", "Read content");
      }
    case "search":
      return l("搜索历史记录", "Search records");
    case "timeline":
      return l("查看时间线", "View timeline");
    case "tasks":
      return l("查看未完成事项", "View unfinished tasks");
    case "append":
      return l("添加到历史记录", "Add to records");
    case "status":
      return l("查看 Tacit 状态", "Check Tacit status");
    case "project_rename":
      return l("项目改名", "Rename a project");
    case "summarize":
      return l("整理今天", "Summarize today");
    case "pause":
      return l("请求暂停记录", "Ask to pause recording");
    case "resume":
      return l("请求恢复记录", "Ask to resume recording");
    case "task_status":
      switch (args.after) {
        case "done":
          return l("完成事项", "Finish a task");
        case "active":
          return l("重开事项", "Reopen a task");
        case "abandoned":
          return l("放弃事项", "Abandon a task");
        default:
          return l("改事项状态", "Change a task");
      }
    default:
      return read.kind;
  }
}

function changeNote(read: Read, lang: Lang) {
  const { l } = reportWords(lang),
    { args } = read;
  if (args.before_name != null && args.after_name != null) return `${args.before_name} → ${args.after_name}`;
  if (args.until === "tomorrow") return l("到明天", "Until tomorrow");
  if (args.until === "hour") return l("1 小时", "One hour");
  switch (args.result) {
    case "unchanged":
      return l("本来就是这样", "Already that way");
    case "already_requested":
      return l("刚请求过，没有重复整理", "Already requested");
    case "private":
      return l("含私密记录，没让它改", "Contains private records, refused");
    case "not_found":
      return l("没有这一项", "No such item");
    case "limited":
      return l("短时间改得太多，已拦下", "Too many changes at once, refused");
  }
}

function formatBytes(bytes: number, lang: Lang) {
  return bytes < 1000
    ? bytes.toLocaleString(lang) + " B"
    : (bytes / (bytes < 1_000_000 ? 1000 : 1_000_000)).toLocaleString(lang, { maximumFractionDigits: 1 }) +
        (bytes < 1_000_000 ? " KB" : " MB");
}

export function AuditPage() {
  const lang = language(),
    l = t,
    tool = signal(""),
    tools = signal<string[]>([]),
    expanded = signal(new Set<string>());
  const resolve = targetQueue();
  const audit = useLogPage(async (cursor?: string) => {
    const result = await hubRequest<{ reads: Read[]; next_cursor: string | null }>("/v1/audit", {
      query: { ...(tool() ? { tool: tool() } : {}), ...(cursor ? { cursor } : {}) },
    });
    return { entries: result.reads, next: result.next_cursor };
  }, tool);
  effect(() => {
    const page = audit.page();
    if (!tool() && page) tools.update((list) => [...new Set([...list, ...page.entries.map((row) => row.tool)])]);
  });
  const toggle = (id: string) =>
    expanded.update((last) => {
      const next = new Set(last);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  function Entry(p: { read: Read; repeat?: Read[]; nested?: boolean }) {
    const read = p.read,
      ids = [...new Set(read.result_ids)].sort(),
      count = p.repeat?.length ?? 1;
    const id = count > 1 ? "group:" + read.id : read.id;
    const targetId = String(
      lookup(read) ? (read.args.id ?? "") : read.args.before_name == null ? (read.result_ids[0] ?? "") : "",
    );
    const target = resource((signal) => resolve(targetId, signal), {
      enabled: () => !!targetId && !/^\d{4}-\d{2}-\d{2}$/.test(targetId),
    });
    const { q_length: length, record_result_count: original, redactions, from, to, result, cwd } = read.args;
    const appendResult: Record<string, string> = {
      created: l("新添加一条", "Added a record"),
      unchanged: l("已经有了，没有重复添加", "Already saved"),
      corrected: l("内容变了，记成一条修正", "Saved changed content as a correction"),
      deleted: l("以前删过，没有添加", "Previously deleted"),
    };
    const summary = () =>
      lookup(read)
        ? [
            target.value()?.title ?? targetId,
            length &&
              l(`搜了 ${length} 个字`, `Searched for ${length} ${Number(length) === 1 ? "character" : "characters"}`),
            typeof original === "number" &&
              l(
                `本页命中 ${original} 条原文`,
                `${original} original ${original === 1 ? "record" : "records"} on this page`,
              ),
            typeof result === "string" && Object.hasOwn(appendResult, result) && appendResult[result],
            redactions &&
              l(
                `隐去了 ${redactions} 处密钥`,
                `Hidden ${redactions} ${Number(redactions) === 1 ? "secret" : "secrets"}`,
              ),
            from ?? to,
          ]
            .filter(Boolean)
            .join(l("，", ", "))
        : [target.value()?.title, changeNote(read, lang)].filter(Boolean).join(l("，", ", "));

    const note =
      count > 1
        ? l(`重复 ${count} 次`, `Repeated ${count} times`)
        : lookup(read) && ids.length
          ? l(`读到 ${ids.length} 项`, `Read ${ids.length} ${ids.length === 1 ? "item" : "items"}`)
          : "";
    return (
      <LogRow
        id={id}
        title={[!p.nested && toolLabel(read.tool, lang), action(read, lang), failed(read) && l("失败", "Failed")]
          .filter(Boolean)
          .join(" · ")}
        description={[cwd, summary(), note].filter(Boolean).join("  ")}
        at={read.at}
        open={expanded().has(id)}
        toggle={() => toggle(id)}
        danger={failed(read)}
      >
        {count > 1 ? (
          <Each of={p.repeat!} key={(r) => r.id}>
            {(row) => <Entry read={row()} nested />}
          </Each>
        ) : (
          <>
            {!ids.length && lookup(read) ? <Hint>{l("这次没有读到内容", "Nothing was returned")}</Hint> : null}
            <Each of={ids} key={(key) => key}>
              {(target) => <AuditLink id={target()} resolve={resolve} />}
            </Each>
            {read.kind === "context" ? (
              <Disclosure title={l("查看当时的内容", "Show saved content")}>
                <RunSnapshot id={read.id} />
              </Disclosure>
            ) : null}
            {read.bytes != null ? (
              <Hint>{l(`共返回 ${formatBytes(read.bytes, lang)}`, `${formatBytes(read.bytes, lang)} returned`)}</Hint>
            ) : null}
          </>
        )}
      </LogRow>
    );
  }
  return (
    <View style={{ flex: 1, gap: 10 }}>
      <Hint>
        {l(
          "内容链接查看的是当前记录，项目进展可查看当时给出的正文。",
          "Record links show current content. Project progress shows what was returned at the time.",
        )}
      </Hint>
      {tools().length > 1 ? (
        <Row>
          <Choose
            label={l("工具", "Tool")}
            id="audit-filter"
            value={tool()}
            change={(value) => {
              expanded.set(new Set());
              tool.set(value);
            }}
            items={[
              { value: "", title: l("全部", "All") },
              ...tools()
                .map((value) => ({ value, title: toolLabel(value, lang) }))
                .sort((a, b) => a.title.localeCompare(b.title, lang)),
            ]}
          />
        </Row>
      ) : null}
      <LogList
        id="audit-log"
        data={audit}
        group={groups}
        auto
        empty={l("AI 工具还没有读取过", "AI tools haven't read anything yet")}
        render={(entries) => <Entry read={entries[0]!} repeat={entries} />}
      />
    </View>
  );
}
function AuditLink(p: { id: string; resolve: Resolve }) {
  const link = resource((signal) => p.resolve(p.id, signal), { key: () => p.id });
  const job = submit();
  function open() {
    const target = link.value();
    if (!target) return;
    if (target.kind === "task") push({ page: "task", id: target.id });
    else if (target.kind === "project") select({ page: "project", id: target.id });
    else void job.run(() => recordTimelineFocus(target.id, api), openSearchResult);
  }
  return (
    <Row>
      {link.error() ? (
        <Failure error={link.error()} retry={link.reload} />
      ) : link.value() === undefined ? (
        <Loading />
      ) : !link.value() || job.error() ? (
        <Hint>{t("这一项已经删除", "This item was deleted")}</Hint>
      ) : (
        <Button
          kind="link"
          icon={
            link.value()?.kind === "project" ? "folder" : link.value()?.kind === "task" ? "list-bullets" : "file-text"
          }
          label={link.value()!.title}
          disabled={job.busy()}
          onPress={open}
        />
      )}
    </Row>
  );
}
