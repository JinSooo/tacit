import { sep } from "node:path";

/** 固定位置 + 受限的类型/错误码；绝不记录消息、堆栈、路径或请求内容。 */
export function diagnostic(error: unknown, location: string) {
  const e = error as { name?: unknown; code?: unknown } | null;
  const label = (v: unknown, fallback: string) => typeof v === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v) ? v : fallback;
  return { location, name: label(e?.name, "Error"), code: label(e?.code, "UNKNOWN") };
}
export function logFailure(location: string, error: unknown) {
  console.error(JSON.stringify(diagnostic(error, location)));
}

// 安装包保留 runtime/hub/src，所以以正在运行的源码目录为准。
const sourceRoots = [import.meta.dir.replaceAll(sep, "/") + "/", new URL("./", import.meta.url).href];

/** 只返回异常类型、固定格式错误码和第一帧中枢源码的位置。 */
export function exceptionLocation(error: unknown) {
  const ctor = (error as { constructor?: { name?: unknown } } | null)?.constructor?.name;
  const name = typeof ctor === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(ctor) ? ctor : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  let frame: string | undefined;
  if (error instanceof Error && typeof error.stack === "string") {
    // 跳过异常消息的所有行，再从调用栈中找源码位置。
    for (const line of error.stack.split("\n").slice(error.message.split("\n").length)) {
      const position = /^\s+at (?:[^\n]*? \()?(.+?):(\d+):\d+\)?$/.exec(line);
      if (!position) continue;
      const path = position[1]!.replaceAll(sep, "/");
      const root = sourceRoots.find(prefix => path.startsWith(prefix));
      const relative = root && path.slice(root.length);
      if (!relative || !/^(?:[\w-]+\/)*[\w.-]+\.ts$/.test(relative)) continue;
      frame = `${relative}:${position[2]}`;
      break;
    }
  }
  return { name, ...(typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? { code } : {}), ...(frame ? { frame } : {}) };
}
