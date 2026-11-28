import { win32 } from "node:path";

type NodeShim = { script: string; node?: string; nodeArgs?: string[]; nodePath?: string; appendNodePath?: boolean };
type NativeShim = { executable: string };

// Match complete generated wrappers. A user-written batch file may set variables or
// run other commands before invoking node; its final command alone is not a shim.
const npmHeader = [
  "@echo off", "goto start", ":find_dp0", "set dp0=%~dp0", "exit /b",
  ":start", "setlocal", "call :find_dp0",
].join("\n");
const npmBody = /^if exist "%dp0%\\node\.exe" \(\nset "_prog=%dp0%\\node\.exe"\n\) else \(\nset "_prog=node"\n\)\nendlocal & goto #_undefined_# 2>nul \|\| title %comspec% & set pathext=%pathext:;\.js;=;% & "%_prog%" +"(%dp0%\\[^"%!]+)" %\*$/i;

// pnpm/cmd-shim and Yarn Classic's @zkochan/cmd-shim. The same flags and
// target must appear in the adjacent-node branch and the PATH fallback.
const conditionalNode = /^@if exist "%~dp0\\node\.exe" \(\n"%~dp0\\node\.exe"( +--preserve-symlinks(?:-main)?(?: +--preserve-symlinks(?:-main)?)?)? +"((?:%~dp0\\)?[^"%!\n]+)" +%\*\n\) else \(\n(?:@setlocal\n)?@set pathext=%pathext:;\.js;=;%\nnode\1 +"\2" +%\*\n\)$/i;
const explicitNode = /^@"([^"%!\n]+)"( +--preserve-symlinks(?:-main)?(?: +--preserve-symlinks(?:-main)?)?)? +"((?:%~dp0\\)?[^"%!\n]+)" +%\*$/i;
const yarnBerry = /^@goto #_undefined_# 2>nul \|\| @title %comspec% & @setlocal & @"([^"%!\n]+)" "([^"%!\n]+)" %\*$/i;
const pnpmNodePath = /^@if not defined node_path \(\n@set "node_path=([^"%!\n]+)"\n\) else \(\n@set "node_path=\1;%node_path%"\n\)\n/i;

function localPath(value: string, directory: string): string | undefined {
  const relative = /^%(?:~dp0|dp0%)\\(.+)$/i.exec(value)?.[1];
  if (relative && !/^(?:[\\/]|[a-z]:)/i.test(relative)) return win32.join(directory, relative);
  if (/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)/i.test(value)) return win32.normalize(value);
}

export function parseWindowsShim(file: string, source: string): NodeShim | NativeShim | undefined {
  let body = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean).join("\n");
  const directory = win32.dirname(file);
  // Volta's MSI companion forwards to its native dispatcher, which selects the
  // installed tool and its Node version. The regular Volta .exe needs no parsing.
  if (/^@echo off\n"%~dpn0\.exe" %\*$/i.test(body)) {
    return { executable: file.replace(/\.(cmd|bat)$/i, ".exe") };
  }
  if (body.toLowerCase().startsWith(npmHeader + "\n")) {
    const target = npmBody.exec(body.slice(npmHeader.length + 1))?.[1];
    const script = target && localPath(target, directory);
    if (script) return { script, node: win32.join(directory, "node.exe") };
    return;
  }

  const modern = /^@setlocal\n/i.test(body);
  if (modern) body = body.slice("@setlocal\n".length);
  const nodePathLine = modern ? pnpmNodePath.exec(body) : /^@set node_path=([^"%!^&|<>()\n]+)\n/i.exec(body);
  if (nodePathLine) body = body.slice(nodePathLine[0].length);
  const nodePath = nodePathLine?.[1];
  const conditional = conditionalNode.exec(body);
  if (conditional) {
    const script = localPath(conditional[2]!, directory);
    if (script) return {
      script, node: win32.join(directory, "node.exe"),
      nodeArgs: conditional[1]?.trim().split(/ +/), nodePath, appendNodePath: modern,
    };
    return;
  }
  const explicit = modern ? explicitNode.exec(body) : !nodePath ? yarnBerry.exec(body) : null;
  if (!explicit) return;
  const node = localPath(explicit[1]!, directory);
  const script = localPath(explicit[modern ? 3 : 2]!, directory);
  if (node && script && /^node\.exe$/i.test(win32.basename(node))) {
    return { script, node, nodeArgs: modern ? explicit[2]?.trim().split(/ +/) : undefined, nodePath, appendNodePath: modern };
  }
}
