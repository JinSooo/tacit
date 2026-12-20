import { useCallback, useContext, useEffect, useState } from "react";
import { AGENT_TOOLS } from "../../../packages/record/agent-tools";
import { api } from "../api";
import type { AuditRead } from "../backendTypes";
import type { Lang } from "../i18n";
import { useMomentViewport, useSeen } from "../ui/hints";
import { EnsoMark } from "../ui/EnsoMark";
import { FrontPage } from "../ui/Toolbar";
import { useResource } from "../useResource";
import { firstAgentRead, firstReadDetail } from "./notice";

const key = "tacit.firstAgentRead";
const told = () => { try { return localStorage.getItem(key) === "1"; } catch { return true; } };
const remember = () => { try { localStorage.setItem(key, "1"); } catch { /* it may show once more */ } };
const SEEN_AFTER = 3_000;

export function useWindowVisible(requireFocus = false) {
  const visible = () => document.visibilityState === "visible" && (!requireFocus || document.hasFocus());
  const [shown, setShown] = useState(visible);
  useEffect(() => {
    const update = () => setShown(visible());
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    update();
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, [requireFocus]);
  return shown;
}

export function toolName(id: string, lang: Lang) {
  if (id === "cli") return lang === "zh" ? "命令行" : "Command line";
  if (id === "mcp") return lang === "zh" ? "其他 AI 工具" : "Other AI tool";
  return AGENT_TOOLS.find(tool => tool.id === id)?.label ?? id;
}

/** An AI tool used the records for the first time: said once, on the day it happens, while nothing else needs that line. */
export function FirstRead({ count, yields, lang, open }: { count?: number; yields: boolean; lang: Lang; open: () => void }) {
  const front = useContext(FrontPage);
  const visible = useWindowVisible(true);
  const [anchor, anchorVisible] = useMomentViewport();
  const [done, setDone] = useState(told);
  const [shown, setShown] = useState<AuditRead>();
  const [animate, setAnimate] = useState(true);
  const load = useCallback(async () => firstAgentRead(await api.agentReads()) ?? null, []);
  const { data } = useResource("first-agent-read", load, 60_000, !done && !!count && !shown);
  useEffect(() => {
    if (data === "earlier") { remember(); setDone(true); }
    else if (data && !shown && front && visible && anchorVisible && !yields) setShown(data);
  }, [data, shown, front, visible, anchorVisible, yields]);
  useEffect(() => {
    if (shown && (!front || !visible || !anchorVisible || yields)) setAnimate(false);
  }, [shown, front, visible, anchorVisible, yields]);
  useEffect(() => {
    if (front && told()) { setDone(true); setShown(undefined); }
  }, [front]);
  const ref = useSeen<HTMLDivElement>(remember, SEEN_AFTER);
  const name = shown && toolName(shown.tool, lang);
  return <>
    {!done && <span ref={anchor} className="moment-anchor" data-first-read-anchor aria-hidden />}
    {shown && front && visible && !yields && <div ref={ref} className="first-read" role="status">
      <EnsoMark size={30} duration={animate ? .9 : undefined} delay={.16} />
      <div>
        <strong>{lang === "zh" ? `${name} 第一次来查你的记录了` : `${name} looked up your records for the first time`}</strong>
        <p>{firstReadDetail(shown, lang)} <button type="button" className="link" onClick={() => { remember(); open(); }}>{lang === "zh" ? "查看这次请求" : "View the request"}</button></p>
      </div>
    </div>}
  </>;
}
