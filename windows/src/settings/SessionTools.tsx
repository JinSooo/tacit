import { computed, View, type InputRef } from "nsh";
import { palette as c } from "../appearance";
import { api } from "../api";
import { generation, lang as language, ready, status as snapshot, subpage, t as l } from "../session";
import { Field, Group, Hint, Icon, ServiceIcon, Toggle, Tool } from "../ui/Controls";
import { action, read } from "../useResource";
import { Link } from "./controls";
import { maintenanceErrorText } from "../maintenanceErrors";
import { settingsMemory } from "./memory";

import { findSessionTools, sessionRow, type SessionTool } from "./sessionHealth";

export function SourceFinder(p: {
  query: string;
  change: (value: string) => void;
  label: string;
  openMatch: () => void;
}) {
  let field: InputRef | undefined;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 11,
        paddingRight: 5,
        height: 44,
        gap: 8,
        backgroundColor: c().group,
        borderWidth: 1,
        borderColor: "transparent",
        borderRadius: 12,
      }}
      focusWithinStyle={{ borderColor: c().border, boxShadow: "0 0 0 1px " + c().wash }}
    >
      <Icon name="magnifying-glass" size={16} color={c().muted} />
      <View style={{ flex: 1 }}>
        <Field
          embedded
          size={13}
          id="source-query"
          label={p.label}
          value={p.query}
          focus={(ref) => {
            field = ref;
          }}
          change={p.change}
          submit={() => {
            if (p.query.trim()) p.openMatch();
          }}
        />
      </View>
      {p.query ? (
        <Tool
          label={l("清除查找内容", "Clear search")}
          icon="x-circle"
          onPress={() => {
            p.change("");
            field?.focus();
          }}
        />
      ) : null}
    </View>
  );
}

export function sessionState() {
  const device = () => snapshot()?.sourceDevice,
    revision = () => settingsMemory().sessionImport()?.finished ?? 0;
  const health = read(() => api.sourceHealth(device()!), {
    key: () => generation() + ":" + device(),
    enabled: () => ready() && !!device(),
    interval: 5000,
    revision,
  });
  const state = read(api.sessionTools, {
    key: () => String(generation()),
    interval: 5000,
    enabled: () => !!snapshot(),
    revision,
  });
  const job = action();
  return {
    sessions: () => (state.error() ? undefined : state.value()),
    health: () => (health.error() ? undefined : health.value()),
    error: state.error,
    refresh: state.reload,
    job,
    toggle: (source: string, enabled: boolean) => void job.run(() => api.setSessionTool(source, enabled), state.reload),
  };
}

export function SessionTools() {
  const info = sessionState(),
    text = settingsMemory().toolQuery,
    tools = computed(() => findSessionTools(text()));
  return (
    <>
      <SourceFinder
        query={text()}
        change={text.set}
        label={l("查找 AI 工具", "Find an AI tool")}
        openMatch={() => {
          if (tools().length === 1) subpage({ page: "source", id: tools()[0].source });
        }}
      />
      {!tools().length ? <Hint>{l("没有匹配的工具", "No matching tools")}</Hint> : null}
      {tools().length || info.error() || info.job.error() ? (
        <Group rows>
          <SessionToolRows info={info} tools={tools()} />
        </Group>
      ) : null}
    </>
  );
}

export function SessionToolRows(p: {
  tools: readonly SessionTool[];
  info: ReturnType<typeof sessionState>;
  explainScope?: boolean;
}) {
  const info = p.info;
  return (
    <>
      {info.error() ? <Hint danger>{l("暂时无法读取工具开关", "Tool settings are unavailable")}</Hint> : null}
      {info.job.error() ? <Hint danger>{maintenanceErrorText(info.job.error(), language())}</Hint> : null}
      <Each of={p.tools} key={(tool) => tool.id}>
        {(item) => {
          const tool = item(),
            data = computed(() =>
              sessionRow(
                tool,
                info.sessions(),
                info.health(),
                language(),
                !!snapshot()?.settings.agentSessions && !snapshot()?.paused,
                p.explainScope,
              ),
            );
          return (
            <Link
              to={{ page: "source", id: tool.source }}
              title={tool.label}
              leading={<ServiceIcon id={tool.id} size={24} />}
              detail={data().detail}
              attention={!!data().warning}
              value={data().status}
              trailing={
                data().state ? (
                  <Toggle
                    label={tool.label}
                    id={"enable-" + tool.source}
                    value={!!data().state?.enabled}
                    disabled={info.job.busy()}
                    change={(value) => info.toggle(tool.source, value)}
                  />
                ) : undefined
              }
            />
          );
        }}
      </Each>
    </>
  );
}
