import type { ModelConfig, Tier } from "../../../packages/model-settings/index.ts";
import type { KeySlot } from "./credentials.ts";
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import type { OperationContext } from "../operation-log.ts";

export interface LLMRequest { tier: Tier; task?: string; system: string; prompt: string; schema: object; timeoutMs?: number; contentRevision?: number; refs?: Record<string, string>; normalizeOutput?: (value: unknown) => unknown;
  /** Parent operation used to connect a model call to the user action that caused it. */
  operation?: OperationContext;
  /** 把纯文本模型回复放进指定字段，再按 schema 校验。 */
  plainTextField?: string;
  /**
   * 通过 schema 后的内容检查：返回问题描述（只含规则和数字，不含内容）时带着它重试一次。
   * 重试结果不合 schema、出错或 recheck(重试结果, 第一次结果) 仍报问题时用第一次的；最终是否采用由调用方判断。
   */
  recheck?: (value: unknown, first?: unknown) => string | null }
export type LLMResult<T> = ({ ok: true; data: T; ms: number; /** Configuration actually selected after waiting for the queue. */ summaryModelKey?: string } | { ok: false; error: string; ms: number; retryAfterMs?: number; discarded?: boolean; /** 本地记得这一段被内容审核拦过，这次没有发给模型。 */ notSent?: boolean }) & { call_id?: string };
export interface UsageRow {
  id: string; at: string; tier: Tier; task: string | null; provider: string; model: string;
  input_chars: number; output_chars: number; input_tokens: number | null; output_tokens: number | null;
  ms: number; ok: 0 | 1; error: string | null;
}
export type ReadKey = (slot: KeySlot) => string | Promise<string>;
export type Spawn = (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
export interface Metrics { outputChars: number; inputTokens: number | null; outputTokens: number | null }
export interface CallObserver {
  request(transport: "api" | "cli", payload: unknown): void;
  response(text: string, apiKey?: string): void;
  failure?(detail: string): void;
}
export interface BackendContext { req: LLMRequest; config: ModelConfig; cwd: string; spawn: Spawn; metrics: Metrics; timeoutMs: number; observer?: CallObserver; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; isFile?: (file: string) => boolean; readShim?: (file: string) => string; decodeCLIOutput?: (bytes: Buffer) => string }
