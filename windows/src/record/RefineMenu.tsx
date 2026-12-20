import { useCallback, useEffect, useRef, useState } from "react";
import { CaretDownIcon } from "@phosphor-icons/react";
import { api } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { transcriptionQuality, type Quality } from "../transcriptionQuality";
import { MenuButton, MenuItem } from "../ui/Menu";
import { useResource } from "../useResource";
import { recordWords } from "./words";

/** Transcribes once more what this computer still has the sound of. It changes nothing but the reading copy of this conversation. */
export function RefineMenu({ roots, lang, disabled, stop, refresh }: {
  roots: string[]; lang: Lang; disabled: boolean; stop: () => void; refresh: (first: string) => Promise<boolean>;
}) {
  const t = recordWords(lang), { l } = t;
  const key = roots.join();
  const load = useCallback(() => api.refinementOptions(roots), [key]);
  const [runs, setRuns] = useState(0);
  const { data } = useResource("refine:" + key, load, 0, roots.length > 0, runs);
  const [chosen, choose] = useState<Quality>();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<string>();
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);

  async function start(quality: Quality) {
    choose(undefined);
    setRunning(true);
    stop();
    let phase: string | undefined, error: unknown;
    try {
      const id = await api.startRefinement({ scope: data!.scope, roots: data!.availableRoots, quality });
      do {
        await new Promise(resolve => window.setTimeout(resolve, 1000));
        ({ phase, error } = await api.refinementState(id) ?? { phase: "failed", error: undefined });
      } while (here.current && (phase === "preparing" || phase === "transcribing"));
    } catch (cause) { error = cause; }
    if (!here.current) return;
    const updated = phase === "finished" || phase === "partial";
    const refreshed = updated && roots[0] ? await refresh(roots[0]).catch(() => false) : false;
    if (!here.current) return;
    setRunning(false);
    setRuns(n => n + 1);
    if (updated && !refreshed) setResult(l("可读稿已更新，请重新打开这场对话。", "Reading copy updated. Reopen the conversation."));
    else if (phase === "partial") setResult(l("部分内容已更新，其余保留原稿。", "Some parts were updated. The rest were left unchanged."));
    else if (phase !== "finished") {
      setResult(error === "refinement_busy" ? l("正在处理其他录音，请稍后重试。", "Processing another recording. Try again shortly.")
        : l("未能重新转写，已保留原稿。", "Could not transcribe again. Your previous text is unchanged."));
    }
  }

  if (running) return <span className="refining" role="status"><i className="spinner" aria-hidden />{l("正在重新转写…", "Transcribing…")}</span>;
  const installed = (quality: Quality) => data?.qualities.find(option => option.quality === quality)?.installed;
  const next = chosen && transcriptionQuality(chosen, lang);
  return <>
    {!!data?.qualities.length && <MenuButton label={t.refine} icon={<>{t.refine}<CaretDownIcon size={10} aria-hidden /></>} className="link" disabled={disabled}>
      {data.qualities.map(({ quality, installed }) => {
        const { title, model, size } = transcriptionQuality(quality, lang);
        return <MenuItem key={quality} onSelect={() => choose(quality)}>{title} · {model}{!installed && ` ↓ ${size}`}</MenuItem>;
      })}
    </MenuButton>}
    {chosen && next && <ConfirmDialog title={t.refine} close={() => choose(undefined)}>
      <p>{!installed(chosen) && l(`首次使用需下载 ${next.size}。`, `First download: ${next.size}. `)}{l(
        `用「${next.title}」处理这台电脑上仍有原声、能定位到原句且未经手动修改的部分。只更新可读稿，原文和默认设置不变。`,
        `Use ${next.title} for unedited parts with original audio and sentence timings on this computer. Only the reading copy changes. The original and your defaults stay the same.`)}</p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={() => choose(undefined)}>{t.cancel}</button>
        <button type="button" className="button primary" autoFocus onClick={() => void start(chosen)}>{installed(chosen) ? t.refine : l("下载并转写", "Download and transcribe")}</button>
      </div>
    </ConfirmDialog>}
    {result && <ConfirmDialog title={t.refine} close={() => setResult(undefined)}>
      <p>{result}</p>
      <div className="dialog-actions"><button type="button" className="button primary" autoFocus onClick={() => setResult(undefined)}>{l("好", "OK")}</button></div>
    </ConfirmDialog>}
  </>;
}
