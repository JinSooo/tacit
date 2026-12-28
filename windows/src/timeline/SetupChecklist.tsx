import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { CaretRightIcon, CheckCircleIcon, CircleIcon, HourglassIcon } from "@phosphor-icons/react";
import { api } from "../api";
import { audioWords } from "../audioWords";
import type { Lang } from "../i18n";
import { modelErrorText, visibleModelError } from "../modelStatus";
import type { ModelConfig, ServiceStatus } from "../settingsTypes";
import { EnsoMark } from "../ui/EnsoMark";
import { useMomentViewport } from "../ui/hints";
import { canAnimate } from "../ui/motion";
import { FrontPage } from "../ui/Toolbar";
import type { BackendState, NoticeSlot } from "./notice";
import { useWindowVisible } from "./FirstRead";
import { noteDiagnosticButton } from "../report/actions";

const storageKey = "tacit.setupCollapsedWith";
const CHECK_HOLD = 550, READY_HOLD = 2_490;
type Phase = "checklist" | "pending" | "checking" | "ready";

/** It opens by itself as soon as something is unfinished that was not there when the user folded it. */
export const isExpanded = (unfinished: readonly string[], foldedWith: readonly string[]) => unfinished.some(item => !foldedWith.includes(item));

function readFolded() {
  try { return (localStorage.getItem(storageKey) ?? "").split("|").filter(Boolean); } catch { return []; }
}

function words(lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  return {
    title: l("准备清单", "Setup checklist"), done: l("准备好了", "All set"),
    preparing: l("正在准备后台服务…", "Preparing the background service…"), backend: l("后台服务", "Background service"),
    backendFailed: l("后台服务没能启动。点「重新准备」再试。仍然失败时，可在设置 › 数据与维护里复制诊断信息。", "The background service couldn't start. Click Prepare again. If it still fails, copy diagnostics in Settings → Data & Maintenance."),
    prepareAgain: l("重新准备", "Prepare again"), logs: l("打开日志文件夹", "Open log folder"), failed: l("没能完成，请重试。", "Couldn’t finish. Try again."),
    permissions: l("打开系统权限", "Grant system permissions"),
    microphone: l("麦克风", "Microphone"), openSystemSettings: l("打开系统设置", "Open Settings"),
    microphoneHint: l("请先告知对方，面对面聊天录下后，在时间线确认你的声音，就能查看转写。",
      "Tell people before recording. For in-person conversations, confirm your voice on the timeline to see your transcript."),
    models: l("让 AI 整理你的记录", "Set up summaries for your records"), modelSettings: l("模型设置…", "Model settings…"),
    noModel: l("可以先在时间线补写一条记录，再搜索刚写的内容。要自动整理，请连接账号或设置模型服务。",
      "Try adding a note on the timeline and searching for it. To get summaries, connect an account or set up a model service."),
    test: l("测试连接", "Test connection"), testing: l("正在测试…", "Testing…"), connected: l("连接正常。", "Connection successful."),
    waiting: l("等待首次整理。已保存的原文可以先搜索、回看。", "You can search and read saved records while you wait for the first summary."),
    tools: l("连接 AI 工具", "Connect AI tools"), connect: l("连接…", "Connect…"), toolsMeanwhile: l("先连上 AI 工具…", "Connect AI tools…"),
  };
}

export interface Setup {
  slot: NoticeSlot;
  backend: { state: BackendState; message?: string };
  /** What stops the microphone, while recording is on. */ microphone?: "ok" | "blocked";
  health?: ServiceStatus["distill"];
  modelMissing: boolean;
  /** The model to test, where this computer may. */ model?: ModelConfig;
  offersTools: boolean;
}

/** What is left before Tacit works by itself. Folding it is remembered until something new comes up. */
export function SetupChecklist({ slot, backend, microphone, health, modelMissing, model, offersTools, lang, openSettings, onCelebration }: Setup & {
  lang: Lang; onCelebration?: (playing: boolean) => void; openSettings: (page: "models" | "tools") => void;
}) {
  const t = words(lang);
  const working = !!health?.last_ok_at && !visibleModelError(health);
  const starting = backend.state === "preparing" || backend.state === "failed";
  const blocked = microphone === "blocked";
  const unfinished = [...starting ? ["backend"] : [], ...blocked ? ["microphone"] : [], ...health && !working ? ["models"] : []];
  const key = unfinished.join("|"), settled = backend.state === "ready" && !!health;
  const [folded, setFolded] = useState(readFolded);
  const fold = (items: string[]) => {
    setFolded(items);
    try { localStorage.setItem(storageKey, items.join("|")); } catch { /* not remembered */ }
  };
  const open = isExpanded(unfinished, folded);
  useEffect(() => {
    // Open because of something new: from here on only a new fold counts. A finished item that fails again is new, too.
    const left = open ? [] : folded.filter(item => unfinished.includes(item) || !settled);
    if (left.length !== folded.length) fold(left);
  }, [key, settled]);

  const visible = useWindowVisible();
  const front = useContext(FrontPage);
  const [anchor, inViewport] = useMomentViewport();
  const last = useRef<{ key: string; expanded: boolean; seen: boolean; backend: BackendState }>(undefined);
  const [phase, setPhase] = useState<Phase>("checklist");
  const [completed, setCompleted] = useState<{ key: string; backend: BackendState }>();
  const celebrating = phase === "checking" || phase === "ready";
  useEffect(() => {
    if (!front || slot === "pending") {
      last.current = undefined;
      setPhase("checklist");
    } else if (key) {
      last.current = { key, expanded: open && slot !== "waiting", backend: backend.state,
        seen: visible && inViewport || !!last.current?.seen };
      setPhase("checklist");
    } else if (settled && last.current) {
      const previous = last.current;
      last.current = undefined;
      if (!visible && previous.seen) setPhase("pending");
      else if (visible && inViewport) {
        const check = previous.expanded && canAnimate();
        setCompleted(previous);
        setPhase(check ? "checking" : "ready");
      }
    } else if (visible && phase === "pending") {
      setPhase(inViewport ? "ready" : "checklist");
    } else if ((!visible || !inViewport) && celebrating) {
      setPhase("checklist");
    }
  }, [key, settled, open, visible, front, inViewport, phase, celebrating, slot, backend.state]);
  useEffect(() => {
    if (!celebrating) return;
    const timer = window.setTimeout(() => setPhase(phase === "checking" ? "ready" : "checklist"),
      phase === "checking" ? CHECK_HOLD : READY_HOLD);
    return () => window.clearTimeout(timer);
  }, [phase, celebrating]);

  useEffect(() => {
    if (!celebrating) return;
    onCelebration?.(true);
    return () => onCelebration?.(false);
  }, [celebrating, onCelebration]);

  const modelKey = JSON.stringify(model);
  const currentModel = useRef(modelKey);
  currentModel.current = modelKey;
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ key: string | undefined; ok: boolean; text: string }>();
  const test = result?.key === modelKey ? result : undefined;
  useEffect(() => setResult(undefined), [modelKey]);
  async function testModel() {
    if (!model || testing) return;
    noteDiagnosticButton("model.test");
    setTesting(true);
    setResult(undefined);
    let outcome;
    try {
      const { ok, error } = await api.testModel("minute", model, lang);
      outcome = { ok, text: ok ? t.connected : modelErrorText(error ?? "", lang) };
    } catch { outcome = { ok: false, text: t.failed }; }
    if (currentModel.current === modelKey) setResult({ key: modelKey, ...outcome });
    setTesting(false);
  }
  const [problem, setProblem] = useState(false);
  const run = (action: () => Promise<unknown>) => { setProblem(false); void action().catch(() => setProblem(true)); };

  const marker = <span ref={anchor} className="moment-anchor" data-setup-anchor aria-hidden />;
  if (phase === "ready") return <>{marker}<div className="notice setup-done" role="status"><EnsoMark size={15} duration={.76} delay={.09} /><span>{t.done}</span></div></>;
  if (slot === "waiting" && phase !== "checking") return <>{marker}<div className="notice quiet-notice">
    <HourglassIcon size={14} aria-hidden /><span>{t.waiting}</span>
    {offersTools && <span className="notice-actions"><button type="button" className="quiet" onClick={() => openSettings("tools")}>{t.toolsMeanwhile}</button></span>}
  </div></>;
  if (phase !== "checking" && slot !== "needs_you" && slot !== "configure_model") return marker;

  const failure = visibleModelError(health)?.error, waiting = !!health && !health.last_ok_at && !failure;
  const modelDetail = modelMissing ? t.noModel : test ? (test.ok && waiting ? `${test.text} ${t.waiting}` : test.text)
    : failure ? modelErrorText(failure, lang) : waiting ? t.waiting : undefined;
  const mayOpenModels = modelMissing || !waiting && (!model || !test?.ok) || test?.ok === false;
  const checking = phase === "checking";
  const completedBackend = checking && completed?.key.split("|").includes("backend");
  const completedMic = checking && completed?.key.split("|").includes("microphone");
  const next = backend.state === "failed" ? "backend" : blocked ? "microphone" : mayOpenModels ? "models" : undefined;
  return <>{marker}<div className="setup">
    <button type="button" className="notice notice-toggle" aria-expanded={checking || open} disabled={checking} onClick={() => fold(open ? unfinished : [])}>
      <CheckCircleIcon size={14} aria-hidden /><span>{t.title}</span><CaretRightIcon className="notice-caret" size={12} aria-hidden />
    </button>
    {(checking || open) && <ul className="setup-steps">
      {completedBackend && <Step done confirmed title={completed?.backend === "preparing" ? t.preparing : t.backend} />}
      {backend.state === "preparing" && <Step title={t.preparing} />}
      {backend.state === "failed" && <Step title={t.backend} attention detail={problem ? t.failed : backend.message ?? t.backendFailed}>
        <button type="button" className="button primary" onClick={() => { noteDiagnosticButton("retry"); run(api.prepareBackendAgain); }}>{t.prepareAgain}</button>
        <button type="button" className="link" onClick={() => run(api.logs)}>{t.logs}</button>
      </Step>}
      {!blocked && !completedMic && <Step title={t.permissions} done />}
      {(blocked || completedMic) && <Step title={t.microphone} done={!blocked} confirmed={completedMic} detail={blocked ? [audioWords(lang).micBlocked, t.microphoneHint].join(lang === "zh" ? "" : " ") : undefined}>
        <button type="button" className={next === "microphone" ? "button primary" : "button"} onClick={() => run(api.openMicrophoneSettings)}>{t.openSystemSettings}</button>
      </Step>}
      {health && <Step title={t.models} done={working} detail={modelDetail} attention={!modelMissing && (test ? !test.ok : !!failure)}
        confirmed={checking && completed?.key.split("|").includes("models")}>
        {mayOpenModels && <button type="button" className={next === "models" ? "button primary" : "button"} onClick={() => openSettings("models")}>{t.modelSettings}</button>}
        {failure && !modelMissing && model && !test?.ok && <button type="button" className="button" disabled={testing} onClick={() => void testModel()}>{testing ? t.testing : t.test}</button>}
      </Step>}
      {offersTools && <li className="setup-step is-optional"><i aria-hidden /><div><strong>{t.tools}</strong></div>
        <span className="notice-actions"><button type="button" className="button" onClick={() => openSettings("tools")}>{t.connect}</button></span></li>}
    </ul>}
  </div></>;
}

function Step({ title, detail, done = false, confirmed, attention, children }: {
  title: string; detail?: string; done?: boolean; confirmed?: boolean; attention?: boolean; children?: ReactNode;
}) {
  return <li className="setup-step" data-done={done} data-confirmed={done && confirmed || undefined}>
    {done ? <CheckCircleIcon size={14} aria-hidden /> : <CircleIcon size={14} aria-hidden />}
    <div><strong>{title}</strong>{detail && !done && <p className={attention ? "attention" : undefined} role={attention ? "alert" : undefined}>{detail}</p>}</div>
    {!done && children && <span className="notice-actions">{children}</span>}
  </li>;
}
