English | [简体中文](zh/ai-tools-and-models.md)

# AI tools & models

| What do you want to do? | Where to go |
| --- | --- |
| Record AI sessions in the timeline | Open **Settings › Sources › AI sessions**. Choose which tools to record. [Supported tools](sources-and-recording.md#ai-sessions) |
| Let an assistant look up your history | **Settings › AI**. Connect a local tool or [use a server URL from another device](#connect-by-url-on-this-computer-or-another-device). |
| Find out what uses your model | [When does Tacit use AI?](#when-does-tacit-use-ai) |
| Summarize activities in your timeline | Choose a model in **Settings › AI › AI processing** and set the timing in **Settings › AI › Schedule and usage**. |

## Connecting AI tools (MCP)

Recording and reading your own history work by themselves, including when Tacit records your AI sessions. Connect an AI tool only if you want it to look up your history or project progress. Tacit uses Model Context Protocol (MCP) for this connection.

![Mac AI settings with the summary model above the tools that can query records](../site/src/assets/product/mac-ai-settings-en-light.png)

### Built-in connections

Open **Settings › AI** to manage these tools. Select a tool to review its permissions, connect it, or remove a connection. A configured tool may still need to restart. Try the sample question in a new session and check the most recent query under **Settings › AI**.

- **Claude Code**
- **Codex**
- **Claude Desktop**
- **Antigravity**
- **Qwen Code**, **Kimi Code**, **CodeBuddy**, **Qoder CLI**, and **DeepSeek Harness**

Connecting registers Tacit’s MCP service. Claude Code, Codex, and Antigravity also get a Tacit skill and access to six commands. Tacit removes its own legacy session hooks, leaves unrelated hooks alone and keeps a backup of the configuration.

When your goals or constraints could change a recommendation, Tacit prompts the assistant to check your own words before asking you to repeat them. This guidance travels with MCP even without the skill. After a project lookup or a search or timeline request with a project directory, subsequent searches and timeline requests in the same MCP session reuse the latest directory. Unassigned records can be missed. For a review across projects, ask for it explicitly. The assistant can then use `scope="all"` without a directory for that request. This leaves the project for later requests unchanged.

**When will a new conversation show up?** On Mac, Tacit saves each completed exchange on the next scan when Claude Code or Codex marks a reply as final. Project lookup also needs the conversation to be quiet for 10 minutes and the summary model to assign it to a task. Once it joins an existing work task, the assistant can read the source before the summary updates. New tasks may take longer. Smaller batches can increase model requests. Daily limits and cooldowns still apply.

Ask the assistant to find a record you know exists. Check the read history under **Settings › Privacy › What AI has read**. The assistant decides whether to query Tacit. To disconnect, open the tool in **Settings › AI**, click **Disconnect**, and confirm.

### Connect by URL on this computer or another device

Open **Settings › AI › MCP server URL** on the Mac or Windows PC that stores your records. The other device needs an MCP client that supports Streamable HTTP and a Bearer token. Web pages cannot connect directly from a browser. Existing local connections keep working.

1. Select **Create key**, name it for the device or tool and choose **Create and copy**. Save the key in a password manager before copying the URL. You can copy the key only once. Transfer it securely to the other device.
2. **On this computer**, copy the local URL. **For another device**, join both devices to the same [Tailscale network](https://tailscale.com/docs/features/tailscale-serve), allow the devices to reach each other and enable HTTPS for the network. Under **Other devices** in Tacit, select **Start sharing**. Copy the `https://…/mcp` URL. Certificate issuance puts the device’s full domain name in [public certificate logs](https://tailscale.com/docs/how-to/set-up-https-certificates). The service remains private to your network.
3. Select **Streamable HTTP** in the client, paste the full URL and enter just the key in **Bearer Token**. For clients with custom headers, use `Authorization: Bearer <key>`. Keep the key out of URLs and conversations. Try finding a non-private record and check **Settings › Privacy › What AI has read**.

If you already have SSH access, expand **Connect with SSH**. Replace `user@host` in the command and run it on the other device. Keep the tunnel open and use the local URL there. Forward only the dedicated MCP port. Leave management and device sync ports private.

URL connections offer read-only access to non-private records through `project`, `now`, `search`, `timeline` and `get`. Key names are labels. When sharing is on, every valid key works with the shared URL. Anyone with the key and network access can query these records. Results may reach the client’s model provider.

When connecting or reconnecting, select a project with `project`, or pass its absolute path on the host computer as `cwd` to `search` or `timeline`. Stateless clients must supply the path on each project lookup. For an explicit cross-project query, omit the path and pass `scope="all"` on each call, including subsequent pages.

Keep the host computer online. After you successfully start sharing, Tacit restores the same URL when its background service restarts. **Stop sharing** cancels automatic recovery and keeps the local URL and keys. If the private network or device domain changes, stop sharing, check the network and start sharing again. Give your clients the new URL. [Trouble connecting from another device?](troubleshooting.md#another-device-cannot-connect-to-mcp)

**Revoke** immediately disables the selected key. Clients keep anything already read. Revoking the last key also closes both URLs and turns sharing off. If you lose a key, revoke it and create another. Restoring a backup disables the previous URL and keys on this computer. After a successful restore, create new keys and update your clients.

### Other MCP-compatible AI tools

Clients that launch the local command (stdio) can look up non-private records. At your request they can also add text and [import local images, audio or video](importing-media.md). Results enter the client’s conversation and may reach its model provider. Tools that can run local commands can also [act for you in Tacit](#acting-for-you-in-tacit).

**Other AI tools** can open the official install prompt in [TRAE China](https://docs.trae.cn/ide_mcp-server-install-links) or [VS Code](https://code.visualstudio.com/api/extension-guides/ai/mcp) for the bundled local runtime. Review the paths and confirm in the client. Opening a link does not confirm installation. For manual setup, choose **MCP JSON** or **Command and arguments**.

Any AI tool that supports stdio, including **Cursor**, **Kimi CLI**, **OpenCode**, **Gemini CLI**, or custom clients, can connect using the configuration shown under **Settings › AI › Other AI tools**. Copy the snippet into the tool’s MCP configuration. Tacit logs reads under the name reported by the client.

### Available MCP tools

`history_append` and `history_import` require a local command (stdio) connection.

| Tool | Purpose |
| --- | --- |
| `project` | Returns the current project's progress for a working directory: active tasks, tasks paused within 3 days, and up to two open questions per task (within an 800-token budget; excludes personal life content). AI tools are prompted to call this once when starting work in a repository. |
| `now` | Returns your recent activity status. |
| `search` | Searches tasks, projects, and raw records by whitespace-separated keywords (all terms must match). Within a project, a current decision can also lead to its task. Verify it against the linked source. Tasks and projects rank first, followed by primary records (AI sessions, chats, recordings) before screen and browser records. Query in the language the records were written in. |
| `timeline` | Lists recent activity from newest to oldest, with optional time range and device filters. |
| `get` | Reads a specific task, project, day, or raw record by ID at `brief`, `detail`, or `evidence` level, with cursor pagination for long records. |
| `history_append` | Adds a record, for example when you ask to save a decision. Identical content from the same source is deduplicated. Changes are saved as corrections alongside the original. Recognized secrets are masked before saving. |
| `history_import` | Saves explicitly requested local images, audio or video. Check each file with `get`. Filter `search` by `media` and open a detail page for time positions. [File access and examples](importing-media.md) |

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

### Acting for you in Tacit

On Mac and Windows, AI tools that can run terminal commands, such as Claude Code, Codex, and Antigravity, can also take care of small things in Tacit when you ask. They use the `tacit` command that comes with the app, so there is nothing to set up.

| You can say | Tacit will |
| --- | --- |
| “What haven’t I finished?” | List tasks in progress or paused, in the current project unless you ask for all. Archived tasks are left out |
| “Mark this task as done” | Finish, reopen, or abandon the task |
| “Rename this project to…” | Change the project’s name |
| “Organize today now” | Do the same as **Organize now**. This uses your model quota |
| “Pause recording for an hour” | Pause for an hour or until tomorrow, then start again by itself. **Nothing that happens during a pause is recorded, and it can’t be added later** |
| “Open yesterday’s meeting in Tacit” | Open a day, meeting, task, project, or original in the Tacit window |

Deleting stays with you. An AI tool can open **Delete recent records**. You pick the last 15 minutes, 1 hour, or 3 hours there, then confirm. If you paused recording yourself, only you can resume it. Settings, sources, and private records are out of reach.

Review actions under **Settings › Privacy › What AI has read**. Some actions are reversible, such as reopening a completed task. Activity missed during a pause can’t be recovered.

Tacit instructs assistants to write only when you explicitly ask. Your client and its permissions control whether you see a confirmation prompt. If Codex asks to run `tacit` outside its sandbox, check the command, the records involved and what will change.

### Permissions and audit trail

MCP and the local `tacit` command use a restricted identity. They can’t rewrite or delete source records, read private records or change settings. **Settings › Data & Maintenance › Run log** lists queries and changes with the client name and project.

> [!NOTE]
> When your Mac or Windows PC is connected to a remote background service, AI tools communicate with it directly over encrypted HTTP. If your connection currently works only through a relay mailbox (no direct route), AI tool queries are unavailable until direct connectivity is restored.

## When does Tacit use AI?

**Saving records, creating timeline drafts, searching by keyword, and reading originals** don't use the summary model. [Transcription](sources-and-recording.md#speech-models) uses a separate speech model.

On Mac, Tacit normally checks for work every 15 minutes. **The check itself uses no tokens.** If nothing needs processing, Tacit skips the model call. One request can update several timeline entries.

| Feature | When | Model setting | Result |
| --- | --- | --- | --- |
| Group activities | At the next check. Some AI sessions qualify earlier, after 10 minutes without a new message. | Live | New records grouped by task and, where relevant, project. |
| [Conversation summary](sources-and-recording.md#conversation-grouping-and-summaries) | 10 minutes after a conversation recorded on this Mac ends, with enough non-private speech. | Live | A title, summary, key points, and corrections to names. |
| [Timeline entries](timeline-and-projects.md#how-activities-are-grouped-and-updated) | On your [chosen schedule](#frequency-daily-token-limit-and-cooldowns) or when you select **Organize now**. | Daily timeline | Titles, descriptions, and a selection of activities for Simple view. |
| [Task updates](timeline-and-projects.md#projects-and-tasks) | Usually hourly if there is new activity. Opening task details can trigger an earlier update. | Hourly roundup | Progress, decisions, next steps, and open questions. |
| [Project updates](timeline-and-projects.md#project-page) | Usually hourly when related tasks change. | Hourly roundup | Progress across tasks and changes to past decisions. |
| Daily wrap-up | After the day ends. | Daily timeline | The remaining timeline entries and the Day overview. |
| [Ask](timeline-and-projects.md#ask-about-your-records-on-mac-and-windows) | When you ask a question or follow up in Search. | Live | An answer with citations to the relevant records. |

Tacit also uses **Live** to turn detailed task and project updates into short summaries. [Android summarizes its own recordings](android-and-sync.md#8-summarize-a-conversation-optional) with the model you set up on the phone.

## Configuring Summary models

Click the current service under **Settings › AI › AI processing**. Choose the model you want Tacit to use for summaries.

### Supported providers

- **Claude Code CLI (`claude -p`)**: Uses the Claude Code account already signed in on your computer. Tacit never reads or copies its login token.
- **Codex CLI (`codex exec`)**: Uses the Codex account already signed in on your computer. Both CLIs use the model service selected in their own settings.
- **Anthropic API**: Direct Anthropic API key (stored in macOS Keychain on Mac or protected with Windows DPAPI on Windows; never echoed back in the UI).
- **OpenAI-compatible API / custom base URL**: Works with OpenAI, third-party relays, or your own self-hosted OpenAI-compatible server (including Ollama or LM Studio).

On Mac and Windows, choose a preset in **Settings › AI › AI processing**. On Android, look in **Settings › Phone conversation summaries**. Presets include DeepSeek, Alibaba Cloud Model Studio, Kimi, Zhipu AI, Volcano Ark (Doubao), MiniMax, SiliconFlow, Tencent Hunyuan, Baidu Qianfan, StepFun, and OpenRouter. Tacit fills in the service address and suggests a model. Enter your API key or, on Mac, authorize OpenRouter in a browser. Alibaba Cloud Model Studio also requires a workspace ID.

On Android, tap **Configure service** and search by service or model name. Choose a service, then tap the model to pick a suggestion or enter a name. Tap **Save and enable** the first time. To make changes later, tap the current service, then **Test and save**. If the test fails, your previous settings stay in place.

On first launch, if no model is configured yet, Tacit automatically checks your computer and defaults to Claude Code if installed, or Codex if only Codex is installed. If neither is present, the Setup checklist tells you right away so you can enter an API key or install a CLI. Automatic summaries can use an existing sign-in, send relevant text to that provider and use your quota independently of any MCP connection.

### Unified vs. per-task model setup

With a local Background service, **Models by task** lists Live, Hourly roundup, Daily timeline, and Image understanding. They can share a service or use separate models. **Daily timeline** writes activity titles and descriptions even if you choose **After each activity**.

- On Mac and Windows, **Change service…** in the **AI processing** overview changes the service for all tasks, including Image understanding with a local Background service. With a remote Background service, it changes the three text tasks. To change one task, open it under **Models by task**. Search for a provider or model, choose **Custom** to enter an endpoint, or type a model name directly.
- For [OpenRouter](https://openrouter.ai/docs/guides/overview/auth/oauth), authorize in your browser or enter an API key. The browser returns to this computer. OpenRouter manages the key and billing. To revoke access there, delete the key in OpenRouter.
- **Test and apply** tests changed text models before switching. If a test fails, your saved setup stays active. [Image understanding](sources-and-recording.md) requires separate consent and a model check.
- Keys are specific to an API and address, including the port, path, and workspace. Switching services keeps your previous key for that address. If several addresses shared an old key, enter a key for each address. You can remove unused keys separately.

**Going back to an older version**

Older versions cannot open a `models.json` that contains `bindings`. Before downgrading, keep a copy of your current configuration. Restore a pre-upgrade file or create one containing only `tiers`. In the older app, use a single service address per API type and re-enter the corresponding key. Never put keys in the file.

### Frequency, daily token limit, and cooldowns

In **Settings › AI › Schedule and usage**, **Summarize timeline** controls when Tacit updates individual draft activities.

- **After each activity** waits until that activity has had no new records for 30 minutes. Tacit picks it up at the next check, typically 30–45 minutes after the last record. You can keep working on other things.
- **Hourly** uses the same 30-minute wait and groups eligible activities at the next hourly check.
- **Only at night** keeps drafts during the day and summarizes them after midnight.

All three options show drafts immediately and write the Day overview after the day ends. [Organize now](timeline-and-projects.md#organize-now) includes all of today's drafts across devices without waiting 30 minutes. Cooldowns and the daily limit still apply.

By default, there is no **Daily token limit**. If you set a limit and reach it, background model calls pause until the next day. Drafts still appear and you can still use **Test connection**. Next to these controls, Tacit shows your **7-day average daily token usage** and how much of it goes to the Timeline.

If a provider returns rate-limit or quota errors, Tacit automatically enters a cooldown (30 minutes for rate limits, 2 hours for exhausted quota, or longer if `Retry-After` specifies, up to 6 hours; 15 minutes after repeated timeouts or network failures). Errors requiring your action (invalid key, out of quota, missing CLI login) appear immediately in plain language; transient network or format errors retry automatically and only surface if a task fails for a full hour. Click **View reason** under an error row to inspect the redacted failure detail locally on your Mac.

### System proxy support

Background network calls—including summary models, CLI invocations, speech model downloads, and relay sync—automatically follow macOS HTTP/HTTPS system proxy settings (updating within 30 seconds of changes), while local and LAN addresses stay direct. PAC auto-proxy is not supported yet; switch your proxy app to System Proxy / Global or TUN mode if needed.
