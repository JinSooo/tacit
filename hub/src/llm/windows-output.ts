import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { windowsSystemPath } from "../windows-env.ts";

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const codePages: Record<number, string> = { 932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5", 874: "windows-874" };
type Run = (command: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) =>
  { status: number | null; stdout: string };

/** Native CLI output is usually UTF-8. cmd.exe diagnostics can instead use the console's code page. */
export function decodeWindowsOutput(bytes: Buffer, env = process.env, run: Run = spawnSync): string {
  try { return UTF8.decode(bytes); } catch { /* Legacy console output. */ }
  const options = { encoding: "utf8", windowsHide: true, timeout: 1000 } as const;
  try {
    const probe = run(windowsSystemPath("cmd.exe", env), ["/d", "/v:off", "/c", "chcp"], options);
    const codepage = probe.status === 0 ? Number(/(\d+)\s*$/.exec(probe.stdout ?? "")?.[1]) : NaN;
    if (codepage === 65001) return bytes.toString("utf8");
    const label = codePages[codepage] ?? (codepage >= 1250 && codepage <= 1258 ? `windows-${codepage}` : undefined);
    if (label) return new TextDecoder(label).decode(bytes);
    // Headless processes may have no console. Use the system OEM page in that case;
    // Windows also supports pages unavailable to TextDecoder, such as CP437.
    const page = Number.isSafeInteger(codepage) && codepage > 0 ? String(codepage) : "(Get-WinSystemLocale).TextInfo.OEMCodePage";
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())",
      `$text = [System.Text.Encoding]::GetEncoding(${page}).GetString($bytes)`,
      "[Console]::Out.Write([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($text)))",
    ].join("; ");
    const decoded = run(windowsSystemPath("WindowsPowerShell\\v1.0\\powershell.exe", env),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { ...options, timeout: 3000, input: bytes.toString("base64"), maxBuffer: 128 * 1024 * 1024 });
    if (decoded.status === 0 && decoded.stdout) return Buffer.from(decoded.stdout, "base64").toString("utf8");
  } catch { /* Preserve the CLI failure even if Windows cannot report or decode its code page. */ }
  return bytes.toString("utf8");
}
