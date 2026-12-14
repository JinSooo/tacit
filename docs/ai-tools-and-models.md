English | [简体中文](zh/ai-tools-and-models.md)

# AI tools & models

| What do you want to do? | Where to go |
| --- | --- |
| Record AI sessions in the timeline | **Settings › Sources › AI sessions**. Mac and Windows share ten session readers. [Supported tools](sources-and-recording.md) |
| Let an assistant look up your history | **Settings › AI** (Mac) or **Settings › AI tools** (Windows). Connect a local tool or copy the standard MCP configuration for another client. |
| Summarize activities in your timeline | Mac has model settings in **Settings › AI › Summary model** and timing in **Settings › Advanced › Summaries**. Windows has both in **Settings › AI models**. |

## Connecting AI tools (MCP)

Recording and reading your own history work by themselves, including when Tacit records your AI sessions. Connect an AI tool only if you want it to look up your history or project progress. Tacit uses Model Context Protocol (MCP) for this connection.

![Mac AI settings with the summary model above the tools that can query records](../site/src/assets/product/mac-ai-settings-en-light.png)

### Built-in connections

Open **Settings › AI** on Mac or **Settings › AI tools** on Windows to manage these tools. On Mac, select a tool to review its permissions, connect it, or remove a connection. A configured tool may still need to restart. Try the sample question in a new session and check the most recent query under **Settings › AI**.

- **Claude Code** (Mac & Windows)
- **Codex** (Mac & Windows)
- **Claude Desktop** (Mac & Windows)
- **Antigravity** (Mac)

Connecting registers Tacit’s MCP service. On Mac, Claude Code and Codex also get a Tacit skill and access to six commands. Tacit removes its own legacy session hooks, leaves unrelated hooks alone and keeps a backup of the configuration.

When your goals or constraints could change a recommendation, Tacit prompts the assistant to check your own words before asking you to repeat them. This guidance travels with MCP even without the skill. After a project lookup or a search or timeline request with a project directory, subsequent searches and timeline requests on the same MCP connection reuse the latest directory. Unassigned records can be missed. For a review across projects, ask for it explicitly. The assistant can then use `scope="all"` without a directory for that request. This leaves the project for later requests unchanged.

**When will a new conversation show up?** On Mac, Tacit saves each completed exchange on the next scan when Claude Code or Codex marks a reply as final. Project lookup also needs the conversation to be quiet for 10 minutes and the summary model to assign it to a task. Once it joins an existing work task, the assistant can read the source before the summary updates. New tasks may take longer. Smaller batches can increase model requests. Daily limits and cooldowns still apply.

Ask the assistant to find a record you know exists. Check the read history under **Settings › Privacy** on Mac. The assistant decides whether to query Tacit. To disconnect, open the tool in **Settings › AI**, click **Disconnect**, and confirm.

### Other MCP-compatible AI tools

On Mac, connected tools can look up non-private records and add entries. Their model providers may receive query results.

On Mac, **Other AI tools** can open the official install prompt in [TRAE China](https://docs.trae.cn/ide_mcp-server-install-links) or [VS Code](https://code.visualstudio.com/api/extension-guides/ai/mcp) for the bundled local runtime. Review the paths and confirm in the client. Opening a link does not confirm installation. For manual setup, choose **MCP JSON** or **Command and arguments**.

Any AI tool that supports standard MCP—such as **Cursor**, **Kimi CLI**, **OpenCode**, **Gemini CLI**, or custom clients—can connect using the configuration shown under **Settings › AI › Other AI tools** on Mac or **Settings › AI tools › Other AI tools** on Windows. Copy the snippet into that tool's MCP config; Tacit logs reads under the client name reported by the tool.

### Available MCP tools

| Tool | Purpose |
| --- | --- |
| `project` | Returns the current project's progress for a working directory: active tasks, tasks paused within 3 days, and up to two open questions per task (within an 800-token budget; excludes personal life content). AI tools are prompted to call this once when starting work in a repository. |
| `now` | Returns your recent activity status. |
| `search` | Searches tasks, projects, and raw records by whitespace-separated keywords (all terms must match). Within a project, a current decision can also lead to its task. Verify it against the linked source. Tasks and projects rank first, followed by primary records (AI sessions, chats, recordings) before screen and browser records. Query in the language the records were written in. |
| `timeline` | Lists recent activity from newest to oldest, with optional time range and device filters. |
| `get` | Reads a specific task, project, day, or raw record by ID at `brief`, `detail`, or `evidence` level, with cursor pagination for long records. |
| `history_append` | Appends a new record to History **only when you explicitly ask** (for example, "save this discussion to my history"). Deduplicates repeated imports, attaches corrections when content changes, and blocks detected secrets before writing. |

If a search returns no matches, try a shorter phrase or a known date within the same scope. If Tacit reports that the library is empty, open Tacit and start recording. If the service is unreachable, open Tacit or check the direct connection to the remote service before retrying. Once connected, try asking your AI tool:

```text
Check this project’s progress and open questions.
```

```text
What did I work on yesterday afternoon?
```

```text
Search for “province” and show me the original conversation about offline map downloads.
```

The next request **adds a new record**. Use it only when you want to save the discussion.

```text
Save the key conclusions from this discussion to my Tacit history.
```

### Permissions and audit trail

AI tools connect using an automatically issued restricted identity. They can query history and append records when asked, but cannot modify existing records, delete data, or change settings. Every query and append is recorded in **Settings › Advanced › Run log** on Mac (**Settings › Maintenance › Run log** on Windows), including the client name and project context. On Mac, **Settings › Privacy › What AI has read** opens the read history directly.

> [!NOTE]
> When your Mac or Windows PC is connected to a remote background service, AI tools communicate with it directly over encrypted HTTP. If your connection currently works only through a relay mailbox (no direct route), AI tool queries are unavailable until direct connectivity is restored.

## Configuring Summary models

Open **Settings › AI › Summary model** on Mac or **Settings › AI models** on Windows to choose which model Tacit uses to summarize your day.

### Supported providers

- **Claude Code CLI (`claude -p`)**: Uses the Claude Code account already signed in on your computer. Tacit never reads or copies its login token.
- **Codex CLI (`codex exec`)**: Uses the Codex account already signed in on your computer. Both CLIs use the model service selected in their own settings.
- **Anthropic API**: Direct Anthropic API key (stored in macOS Keychain on Mac or protected with Windows DPAPI on Windows; never echoed back in the UI).
- **OpenAI-compatible API / custom base URL**: Works with OpenAI, third-party relays, or your own self-hosted OpenAI-compatible server (including Ollama or LM Studio).

On Mac, choose a preset in **Settings › AI › Summary model**. On Android, look in **Settings › Advanced › Phone conversation summaries**. Presets include DeepSeek, Alibaba Cloud Model Studio, Kimi, Zhipu AI, Volcano Ark (Doubao), MiniMax, SiliconFlow, Tencent Hunyuan, Baidu Qianfan, StepFun, and OpenRouter. Tacit fills in the service address and suggests a model. Enter your API key or, on Mac, authorize OpenRouter in a browser. Alibaba Cloud Model Studio also requires a workspace ID.

On Android, tap **Configure service** and search by service or model name. Choose a service, then tap the model to pick a suggestion or enter a name. Tap **Save and enable** the first time. To make changes later, tap the current service, then **Test and save**. If the test fails, your previous settings stay in place.

On first launch, if no model is configured yet, Tacit automatically checks your computer and defaults to Claude Code if installed, or Codex if only Codex is installed. If neither is present, the Setup checklist tells you right away so you can enter an API key or install a CLI.

### Unified vs. per-task model setup

Tacit runs three summary tasks: **Live** (polishing individual activities and conversation summaries), **Hourly roundup** (updating tasks and project overviews), and **Daily timeline** (Day overview and daily wrap-up).

- On Mac, **Change service** sets up all three tasks. **Set up by task** lets you change one. Search across providers and model names, or use **Custom** for your own endpoint. You can also type a model name directly.
- For [OpenRouter](https://openrouter.ai/docs/guides/overview/auth/oauth), authorize in your browser or enter an API key. The browser returns to this Mac. OpenRouter manages the key and billing. To revoke access there, delete the key in OpenRouter.
- **Test and apply** tests each changed model before switching. If a test fails, your saved setup stays active.
- Keys are specific to an API and address, including the port, path, and workspace. Switching services keeps your previous key for that address. If several addresses shared an old key, enter a key for each address. You can remove unused keys separately.

**Going back to an older version**

Older versions cannot open a `models.json` that contains `bindings`. Before downgrading, keep a copy of your current configuration. Restore a pre-upgrade file or create one containing only `tiers`. In the older app, use a single service address per API type and re-enter the corresponding key. Never put keys in the file.

### Frequency, daily token limit, and cooldowns

Under **Settings › Advanced › Summaries** on Mac (**Settings › AI models › Timeline summaries** on Windows), you control how often Tacit calls your model:

- **Summarize timeline** on Mac (**Timeline polish** on Windows) lets you choose after each activity (once it has been quiet for 30 minutes), hourly, or only at night.
- **Daily token limit**: Unlimited by default, or set a daily token cap. When the cap is reached, all background summary calls pause until the next day while draft activities continue normally and **Test connection** remains usable.

Next to these controls, Tacit shows your **7-day average daily token usage** and how much of it goes to the Timeline.

Tacit writes the Day overview after the day ends. These settings control when individual activities are summarized.

If a provider returns rate-limit or quota errors, Tacit automatically enters a cooldown (30 minutes for rate limits, 2 hours for exhausted quota, or longer if `Retry-After` specifies, up to 6 hours; 15 minutes after repeated timeouts or network failures). Errors requiring your action (invalid key, out of quota, missing CLI login) appear immediately in plain language; transient network or format errors retry automatically and only surface if a task fails for a full hour. Click **View reason** under an error row to inspect the redacted failure detail locally on your Mac.

### System proxy support

Background network calls—including summary models, CLI invocations, speech model downloads, and relay sync—automatically follow macOS HTTP/HTTPS system proxy settings (updating within 30 seconds of changes), while local and LAN addresses stay direct. PAC auto-proxy is not supported yet; switch your proxy app to System Proxy / Global or TUN mode if needed.
