import { effect, signal, View } from "nsh";
import { AGENT_TOOLS } from "../../../packages/record/agent-tools";
import { api } from "../api";
import { preference, remember } from "../appearance";
import type { AuditRead } from "../backendTypes";
import type { Lang } from "../i18n";
import { canQuote, lang, overlays, route, settings, t } from "../session";
import { Button, Hint, Label, Row, ServiceIcon } from "../ui/Controls";
import { read, visible } from "../useResource";
import { firstAgentRead, firstReadDetail } from "./notice";

const key = "tacit.firstAgentRead";
export function toolName(id: string, lang: Lang) {
  if (id === "cli") return lang === "zh" ? "命令行" : "Command line";
  if (id === "mcp") return lang === "zh" ? "其他 AI 工具" : "Other AI tool";
  return AGENT_TOOLS.find((tool) => tool.id === id)?.label ?? id;
}

export function FirstRead(p: { count?: number; yields: boolean; atTop: boolean }) {
  const current = signal<AuditRead>();
  const enabled = () => canQuote() && !!p.count && preference(key) !== "1" && !current();
  const first = read(async () => firstAgentRead(await api.agentReads()) ?? null, { enabled, interval: 60000 });
  const showing = () =>
    !p.yields && visible() && p.atTop && canQuote() && !overlays().length && route().page === "timeline";
  effect(() => {
    const result = first.value();
    if (result === "earlier") remember(key, "1");
    else if (showing() && result) current.set(result);
  });
  effect(() => {
    if (!showing() || !current() || preference(key) === "1") return;
    const timer = setTimeout(() => remember(key, "1"), 3000);
    return () => clearTimeout(timer);
  });
  const tool = () => (current() ? toolName(current()!.tool, lang()) : "");
  return (
    <>
      {showing() && current() ? (
        <Row gap={8}>
          <ServiceIcon id="tacit" size={24} />
          <View testID="first-read" style={{ flex: 1 }}>
            <Label bold>
              {t(tool() + " 第一次来查你的记录了", tool() + " looked up your records for the first time")}
            </Label>
            <Row gap={2} wrap>
              <Hint>{firstReadDetail(current()!, lang())}</Hint>
              <Button
                kind="link"
                label={t("查看这次请求", "View the request")}
                onPress={() => {
                  remember(key, "1");
                  settings("privacy", { page: "audit" });
                }}
              />
            </Row>
          </View>
        </Row>
      ) : null}
    </>
  );
}
