import type { RecordV1 } from "../../packages/record/index.ts";
import { ANDROID_WECHAT_SOURCE, WECHAT_ANDROID_APP, WECHAT_DESKTOP_APP, isWeChatSource } from "../../packages/record/desktop-sources.ts";

/** 只用于比较；记录和显示名称保留原文。 */
export const chatKey = (name: string): string => name.replace(/\s/gu, "");
export const chatBodyKey = (body: string): string => body.replace(/[^\p{L}\p{N}]/gu, "");

type ChatRecord = Pick<RecordV1, "source" | "title" | "context">;
export const recordChat = (record: ChatRecord) => record.context?.chat;
export const chatApp = (record: Pick<ChatRecord, "source" | "context">) => {
  const app = record.context?.app;
  return record.source === ANDROID_WECHAT_SOURCE && app === WECHAT_ANDROID_APP ? WECHAT_DESKTOP_APP : app ?? record.source;
};
/** 用户用微信“转发到其他应用”交给 Tacit 的消息，手机和电脑都算（2026-12-11）；其余微信记录是读窗口得来的。 */
export const isForwardImport = (record: { source: string; context?: { extra?: Record<string, unknown> | null } | null }) =>
  isWeChatSource(record.source) && record.context?.extra?.import === "forward";
