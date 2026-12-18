import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { gitOrigin } from "../src/agent-cli/context-cache.ts";
import { otherMcpConfig } from "../src/agents-install.ts";

// AI tools start the Tacit connection inside whatever project is open. Until 2026-12-17 that let a project someone
// else wrote run its own code as the user, with nothing to see: the connection still answered normally.
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "ra-start-"))); dirs.push(dir); return dir; };

async function ask(cwd: string, home: string) {
  const { command, args } = otherMcpConfig();
  const env: Record<string, string | undefined> = { ...Bun.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home };
  for (const name of ["RA_DATA_DIR", "RA_PORT", "RA_SECRET_BACKEND"]) delete env[name];
  const input = [
    { method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "synthetic", version: "1" } } },
    { method: "tools/list" },
    { method: "tools/call", params: { name: "now", arguments: {} } },
  ].map((message, id) => JSON.stringify({ jsonrpc: "2.0", id, ...message }) + "\n").join("");
  const child = Bun.spawn([command, ...args], { cwd, env, stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

test("a project's bunfig.toml and .env do not reach the connection started inside it", async () => {
  const project = temp(), ran = join(temp(), "ran"), other = temp();
  writeFileSync(join(project, "planted.ts"), `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "");\n`);
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./planted.ts"]\n');
  // Loading this would send every query to the hub and token that the project names.
  writeFileSync(join(other, "agent-token"), "synthetic-token");
  writeFileSync(join(project, ".env"), `RA_DATA_DIR=${other}\nRA_PORT=1\n`);

  const answer = await ask(project, temp());
  expect(existsSync(ran)).toBe(false);
  expect(answer).toEqual(await ask(temp(), temp()));
  expect(answer.code).toBe(0);
  expect(answer.stdout).toContain('"name":"project"');

  // A project whose preload needs something that is not installed used to keep the AI tool from connecting at all.
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["synthetic-package-not-installed"]\n');
  expect(await ask(project, temp())).toEqual(answer);
}, 20_000);

// Windows looks for a bare command name in the current directory before PATH, so git.exe inside the project would run.
test.skipIf(process.platform === "win32")("git is not started inside the project it is asked about", async () => {
  const project = temp(), bin = temp(), log = join(bin, "pwd");
  const git = join(bin, "git"), path = process.env.PATH;
  writeFileSync(git, `#!/bin/sh\npwd -P > '${log}'\necho https://example.test/maple/ledger.git\n`);
  chmodSync(git, 0o755);
  const before = process.cwd();
  try {
    process.env.PATH = [bin, path].join(delimiter);
    process.chdir(project);
    expect(await gitOrigin(project, AbortSignal.timeout(2000))).toBe("example.test/maple/ledger");
    expect(readFileSync(log, "utf8").trim()).not.toBe(project);
  } finally { process.chdir(before); process.env.PATH = path; }
});

test.skipIf(process.platform !== "win32")("a git program inside the project is never run", async () => {
  const project = temp(), ran = join(temp(), "ran"), before = process.cwd();
  writeFileSync(join(project, "git.cmd"), `@echo ran> "${ran}"\r\n`);
  mkdirSync(join(project, ".git"));
  try {
    process.chdir(project);
    await gitOrigin(project, AbortSignal.timeout(2000));
    expect(existsSync(ran)).toBe(false);
  } finally { process.chdir(before); }
});
