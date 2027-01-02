import { invoke, onMac } from "../bridge";
import { canEdit, notice, remote, t } from "../session";
import type { MediaState } from "./files";

export const mediaEnabled = () => onMac() && canEdit() && !remote();
export function stateLabel(state:MediaState) {
  switch (state) {
    case "saving": return t("正在保存…","Saving…");
    case "processing": return t("已保存，正在识别","Saved · Processing");
    case "ready": return t("可查看","Ready");
    case "failed": return t("已保存，识别失败","Saved · Recognition failed");
    case "rejected": return t("保存失败","Could not save");
  }
}

export async function chooseMedia(attachTo?: string) {
  if (!mediaEnabled()) return;
  try {
    await invoke("mac_media_choose", { attach: attachTo });
  } catch {
    notice.set(t("打不开文件选择器，请直接拖入文件。", "Couldn’t open the picker. Drop files here instead."));
  }
}
