import { cleanup, signal } from "nsh";
import type { AudioVersions } from "./playable";
import { api } from "../api";
import { lang, t, canEdit, generation, dismiss, present } from "../session";
import { transcriptionQuality, type Quality } from "../transcriptionQuality";
import { Button, Footer, Hint, Loading, Modal, More, Prose } from "../ui/Controls";
import { read } from "../useResource";
import { recordWords } from "./words";

export function RefineMenu(p: {
  roots: string[];
  local?: AudioVersions;
  disabled: boolean;
  stop: () => void;
  refresh: (first: string) => Promise<boolean>;
}) {
  const w = recordWords(lang()),
    scope = generation(),
    running = signal(false),
    result = signal("");
  const enabled = () => canEdit() && generation() === scope && !!p.roots.length;
  const choices = read(() => api.refinementOptions(p.roots, p.local), { key: () => p.roots.join(), enabled });
  let active = true;
  cleanup(() => {
    active = false;
  });
  async function start(quality: Quality, allowDownload: boolean) {
    const data = choices.value();
    if (!enabled() || !data || p.disabled || running() || !active) return;
    running.set(true);
    result.set("");
    p.stop();
    let phase: string | undefined, error: unknown;
    try {
      const id = await api.startRefinement({ scope: data.scope, roots: data.availableRoots, quality, allowDownload });
      do {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (!active || !enabled()) return;
        ({ phase, error } = (await api.refinementState(id)) ?? { phase: "failed", error: undefined });
      } while (phase === "preparing" || phase === "transcribing");
    } catch (cause) {
      error = cause instanceof Error ? cause.message : cause;
    }
    if (!active || !enabled()) return;
    const updated = phase === "finished" || phase === "partial";
    const refreshed = updated && p.roots[0] ? await p.refresh(p.roots[0]).catch(() => false) : false;
    if (!active) return;
    running.set(false);
    if (!allowDownload && error === "transcription_download_required" && choices.value() === data) {
      // The size-only preview can still say installed after a checksum mismatch.
      choices.value.set({
        ...data,
        qualities: data.qualities.map((item) => item.quality === quality ? { ...item, installed: false } : item),
      });
      choose(quality, false);
      return;
    }
    choices.reload();
    if (updated && !refreshed)
      result.set(t("可读稿已更新，请重新打开这场对话。", "Reading copy updated. Reopen the conversation."));
    else if (phase === "partial")
      result.set(t("部分内容已更新，其余保留原稿。", "Some parts were updated. The rest were left unchanged."));
    else if (phase !== "finished")
      result.set(
        error === "refinement_busy"
          ? t("正在处理其他录音，请稍后重试。", "Processing another recording. Try again shortly.")
          : t("未能重新转写，已保留原稿。", "Could not transcribe again. Your previous text is unchanged."),
      );
  }
  function choose(quality: Quality, installed: boolean) {
    if (p.disabled) return;
    const q = transcriptionQuality(quality, lang());
    const selected = choices.value();
    const allowed = () => active && enabled() && !!selected && choices.value() === selected;
    present(
      () => (
        <Modal
          title={w.refine}
          footer={
            <Footer>
              <Button
                id="start-refine"
                kind="primary"
                label={installed ? w.refine : t("下载并转写", "Download and transcribe")}
                onPress={() => {
                  dismiss();
                  if (allowed()) void start(quality, !installed);
                }}
              />
            </Footer>
          }
        >
          <Prose>
            {(installed ? "" : t(`需下载 ${q.model}（${q.size}）。`, `Download ${q.model} (${q.size}) to continue. `)) +
              t(
                `用「${q.title}」处理这台电脑上仍有原声、能定位到原句且未经手动修改的部分。只更新可读稿，原文和默认设置不变。`,
                `Use ${q.title} for unedited parts with original audio and sentence timings on this computer. Only the reading copy changes. The original and your defaults stay the same.`,
              )}
          </Prose>
        </Modal>
      ),
      allowed,
    );
  }
  return (
    <>
      {running() ? (
        <Loading text={t("正在重新转写…", "Transcribing…")} />
      ) : choices.value()?.qualities.length && enabled() && !choices.error() ? (
        <More
          icon="waveform"
          id="refine"
          label={w.refine}
          disabled={p.disabled}
          items={() =>
            choices.value()?.qualities.map(({ quality, installed }) => {
              const { title, model, size } = transcriptionQuality(quality, lang());
              return {
                label: title + " · " + model + (installed ? "" : " ↓ " + size),
                onSelect: () => choose(quality, installed),
              };
            }) ?? []
          }
        />
      ) : null}
      {result() ? <Hint>{result()}</Hint> : null}
    </>
  );
}
