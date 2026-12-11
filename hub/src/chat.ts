import type { RecordV1 } from "../../packages/record/index.ts";
import { ANDROID_WECHAT_SOURCE, WECHAT_ANDROID_APP, WECHAT_DESKTOP_APP } from "../../packages/record/desktop-sources.ts";

/** 只用于比较；记录和显示名称保留原文。 */
export const chatKey = (name: string): string => name.replace(/\s/gu, "");
export const chatBodyKey = (body: string): string => body.replace(/[^\p{L}\p{N}]/gu, "");

type ChatRecord = Pick<RecordV1, "source" | "title" | "context">;
export const recordChat = (record: ChatRecord) => record.context?.chat;
export const chatApp = (record: Pick<ChatRecord, "source" | "context">) => {
  const app = record.context?.app;
  return record.source === ANDROID_WECHAT_SOURCE && app === WECHAT_ANDROID_APP ? WECHAT_DESKTOP_APP : app ?? record.source;
};
