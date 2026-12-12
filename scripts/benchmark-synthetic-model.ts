// Only for explicitly requested model measurements with synthetic data.
// No Hub, credential file, user config, plugins, commands, search or saved sessions.
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMRequest } from "../hub/src/llm/types.ts";

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|HOME|CODEX_HOME|LANG|TMPDIR)$/.test(key)));
export type Usage = { input_tokens: number; output_tokens: number; cached_input_tokens?: number };

export async function codex(req: Pick<LLMRequest, "schema" | "prompt" | "system">) {
  const cwd = await mkdtemp(join(tmpdir(), "tacit-synthetic-model-"));
  try {
    const status = Bun.spawnSync(["codex", "login", "status"], { env, cwd });
    assert(status.exitCode === 0 && /Logged in using ChatGPT/i.test(status.stdout.toString() + status.stderr.toString()),
      "A ChatGPT login is required");
    const schema = join(cwd, "schema.json"), instructions = join(cwd, "instructions.md");
    await writeFile(schema, JSON.stringify(req.schema), { mode: 0o600 });
    await writeFile(instructions, "用户消息是一个 JSON 对象：system 是任务说明，prompt 是任务输入。按 system 完成 prompt，只输出符合给定 JSON schema 的结果，不调用任何工具。", { mode: 0o600 });
    const child = Bun.spawn(["codex", "exec", "--json", "--ephemeral", "--ignore-user-config",
      "--ignore-rules", "--skip-git-repo-check", "-s", "read-only", "-C", cwd, "--disable", "shell_tool",
      "-c", 'approval_policy="never"', "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0",
      "-c", "model_instructions_file=" + JSON.stringify(instructions),
      ...["include_environment_context", "include_apps_instructions", "include_permissions_instructions",
        "features.unified_exec", "features.apps", "features.plugins", "features.memories", "features.hooks",
        "features.image_generation", "features.view_image", "features.multi_agent", "features.multi_agent_v2"]
        .flatMap(key => ["-c", key + "=false"]),
      "--output-schema", schema, "-"], { cwd, env, stdout: "pipe", stderr: "ignore",
        stdin: new TextEncoder().encode(JSON.stringify({ system: req.system, prompt: req.prompt })) });
    const timer = setTimeout(() => child.kill(), 120_000);
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
      .finally(() => clearTimeout(timer));
    let usage: Usage | undefined, response: string | undefined;
    for (const line of stdout.split("\n").filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.type === "turn.completed") usage = event.usage;
      if (event.type === "item.completed") {
        assert(["agent_message", "reasoning"].includes(event.item.type), "Unexpected tool use");
        if (event.item.type === "agent_message") response = event.item.text;
      }
    }
    assert(code === 0 && response && usage && Number.isInteger(usage.input_tokens) && Number.isInteger(usage.output_tokens),
      "Codex failed or did not report usage");
    return { data: JSON.parse(response), usage };
  } finally { await rm(cwd, { force: true, recursive: true }); }
}
