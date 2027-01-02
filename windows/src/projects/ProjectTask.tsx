import { signal, View } from "nsh";
import { api } from "../api";

import type { TaskSummary } from "../backendTypes";
import { dayTitle } from "../dates";
import { canManage, lang, push, t } from "../session";
import { action } from "../useResource";
import { palette as c } from "../appearance";
import { rowEdge } from "../ui/layout";
import { scaled } from "../ui/readingSize";
import { Button, Failure, Hint, Icon, More, popup, Prose, Row, Tool, type Items } from "../ui/Controls";
import { projectWords } from "./words";

export function ProjectTask(p: {
  task: TaskSummary;
  active: boolean;
  toggle: () => void;
  status: (value: "active" | "done" | "abandoned") => void;
}) {
  const l = projectWords(lang()),
    job = action(),
    closed = () => p.task.status === "done" || p.task.status === "abandoned";
  function update(next: "active" | "done" | "abandoned") {
    if (!canManage()) return;
    void job.run(
      () => api.setTaskStatus(p.task.id, next),
      () => p.status(next),
    );
  }
  const menu = (): Items =>
    !canManage()
      ? []
      : [
          { label: l.done, onSelect: () => update("done") },
          { label: l.abandon, onSelect: () => update("abandoned") },
        ];
  const hovered = signal(false);
  return (
    <View testID={"task-" + p.task.id}>
      {closed() ? (
        <Row wrap style={{ paddingVertical: 12 }}>
          <View style={{ flex: 1 }}>
            <Prose size={17} bold tone="muted">
              {p.task.title}
            </Prose>
          </View>
          <Hint>{p.task.status === "done" ? l.done : l.abandoned}</Hint>
          {canManage() ? (
            <Button
              kind="link"
              id={"undo-" + p.task.id}
              label={l.undo}
              onPress={() => update("active")}
              disabled={job.busy()}
            />
          ) : null}
        </Row>
      ) : (
        <View
          style={{ flexDirection: "row", alignItems: "flex-start", marginHorizontal: -rowEdge, borderRadius: 8 }}
          hoverStyle={{ backgroundColor: c().wash }}
          onMouseEnter={() => hovered.set(true)}
          onMouseLeave={() => hovered.set(false)}
          onContextMenu={(e) => popup(menu(), e)}
        >
          <View
            role="button"
            focusable
            testID={"story-" + p.task.id}
            accessibilityLabel={p.task.title + " · " + (p.active ? l.collapseHistory : l.expandHistory)}
            accessibilityState={{ expanded: p.active }}
            onPress={p.toggle}
            style={{ paddingVertical: 12, paddingHorizontal: rowEdge, flex: 1, gap: 4, borderRadius: 8 }}
            focusVisibleStyle={{ outlineColor: c().accent, outlineWidth: 2 }}
          >
            <Row gap={6} style={{ alignItems: "baseline" }}>
              <Row gap={12} wrap style={{ flex: 1, alignItems: "baseline", justifyContent: "space-between" }}>
                <View style={{ flexShrink: 1 }}>
                  <Prose size={17} medium tone="ink">
                    {p.task.title}
                  </Prose>
                </View>
                {p.task.needs_regen ? (
                  <Hint>{l.pendingSummary}</Hint>
                ) : p.task.last_ms ? (
                  <Hint>{l.lastActivity(dayTitle(new Date(p.task.last_ms), lang()))}</Hint>
                ) : null}
              </Row>
              <View style={{ opacity: p.active || hovered() ? 1 : 0 }}>
                <Icon
                  name={p.active ? "caret-down" : "caret-right"}
                  size={12}
                  color={p.active ? c().accent : c().muted}
                />
              </View>
            </Row>
            {!p.task.needs_regen && p.task.brief ? <Prose>{p.task.brief}</Prose> : null}
            {!p.task.needs_regen && p.task.open?.length ? (
              <View style={{ gap: 6, paddingTop: 4 }}>
                <Each of={p.task.open!.slice(0, 2)}>
                  {(value) => (
                    <Row gap={8} style={{ alignItems: "flex-start" }}>
                      <View style={{ paddingTop: scaled(5) }}>
                        <Icon name="circle-dashed" size={scaled(12)} color={c().muted} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Prose size={13} tone="muted">
                          {value()}
                        </Prose>
                      </View>
                    </Row>
                  )}
                </Each>
              </View>
            ) : null}
          </View>
          <View
            style={{
              flexDirection: "row",
              opacity: hovered() || p.active ? 1 : 0,
              marginTop: 10,
              paddingRight: rowEdge,
            }}
            focusWithinStyle={{ opacity: 1 }}
          >
            <Tool
              compact
              icon="arrows-out-simple"
              id={"detail-" + p.task.id}
              label={t("查看详情", "Details")}
              onPress={() => push({ page: "task", id: p.task.id, facts: true })}
            />
            {canManage() ? <More compact id={"task-menu-" + p.task.id} items={menu} disabled={job.busy()} /> : null}
          </View>
        </View>
      )}
      <Failure error={job.error()} />
    </View>
  );
}
