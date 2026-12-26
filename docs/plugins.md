English | [简体中文](zh/plugins.md)

# Source plugins

On Mac and Windows, Settings temporarily hides the option to install new local plugins. You can still manage existing plugins under **Settings › Sources › Source plugins**. Your saved records and reading progress are unchanged. When you edit a path, the current grant remains visible until you confirm and save the change. To build a plugin, start with the [minimal manifest](#minimal-manifest).

## Run an installed plugin

Open its details under **Settings › Sources › Source plugins**. Check its settings, turn it on, and click **Run** to try it now. Enabled plugins also run on their normal schedule.

- Pausing all capture or disabling the source stops a running plugin.
- For AI sessions marked by a plugin, the Mac and Windows hosts also skip turns that fall inside or cross a recorded pause, even on manual replay. This uses the timestamps supplied by the plugin. Earlier gaps without a saved interval cannot be reconstructed. If the saved pause history is damaged, Tacit blocks further reads. You can still uninstall the plugin. Uninstalling clears the source’s own pause history. The [experimental Qoder CLI example](../examples/qoder-cli-plugin/README.md) shows how this works with one project.
- **Updates.** Open the plugin’s source details and click **Check for updates…** to review its permissions and file selections. The new version starts disabled and keeps your reading position and compatible settings. On Windows, an expired preview or an invalid file selection leaves the old version’s on/off setting and reading position intact. Existing Git installs still show their pinned commit and update from their original repository. Updating Tacit keeps your installed plugins.
- **Remote vs. local Background service**: You can configure, update, run, and uninstall existing plugins with either type of background service.
  - With a **remote** Background service, uninstalling removes the local plugin, its configuration, and its cursor, while keeping records already saved on the remote service.
  - With a **local (same-machine)** Background service, uninstalling lets you choose whether to keep saved records or permanently delete them. Deleting disables the plugin, waits for it to exit, and deletes its records in batches through the Background service; affected summaries regenerate from the remaining records. An interruption leaves the plugin installed so you can retry, and tombstones prevent a reinstall from importing deleted records again.

## Supported Windows APIs

Start with the [plain-text example](../examples/text-file-plugin/plugin.json) or the [chat export example](../examples/chat-export-plugin/README.md). A plugin can read UTF-8 text or bytes, list directories, inspect file metadata, use common path operations and compute SHA-256. It prints records and a checkpoint to standard output. Tacit saves the checkpoint after a successful import.

Choose regular files or folders on a local drive. Windows rejects network paths, junctions, symbolic links and files with multiple hard links. If Tacit cannot read a OneDrive placeholder, export the file to a local folder and select it there. Save future exports in the same place.

Plugins that use other Node.js modules, Bun APIs or native binaries need adapting.

## Minimal manifest

A plugin folder contains `plugin.json` and an entry file. See the runnable [text file plugin](../examples/text-file-plugin/plugin.json) and the self-contained [chat export plugin example](../examples/chat-export-plugin/README.md). Neither is installed or enabled by default.

```json
{
  "schema": 1,
  "id": "ext-text-file",
  "name": "Text file",
  "version": "1.0.0",
  "description": "Reads a UTF-8 text file you select.",
  "entry": "main.ts",
  "permissions": ["Read the single text file selected in settings"],
  "access": {"readFiles": ["path"]},
  "config": [
    {"key": "path", "label": "Full path to the file", "type": "string", "required": true}
  ]
}
```

- Begin `id` with `ext-` and use lowercase letters, digits, and hyphens. To form the record's `source`, prefix the ID with `plugin.` and replace hyphens with underscores, as in `plugin.ext_text_file`. Provide a stable `source_ref`. Tacit rejects output claiming a different source.
- `entry` points to a `.ts`, `.js`, or `.mjs` file inside the directory. Absolute paths, `..`, and symlinks are disallowed. The directory may contain up to 25 MB and 2,000 files. The snapshot excludes `.git`.
- `permissions` describes the plugin's purpose. `access.readFiles` and `access.readDirectories` grant read access through named string fields in `config`, which desktop Settings renders with native file/folder pickers. Directory access includes subdirectories. Tacit validates access at installation, configuration, and runtime, shows the proposed paths, and saves the resolved paths so later symlink changes cannot widen access. Users grant system privacy permissions separately.
- Without `access`, legacy plugins can read only their own code and cursor. To read files, update the manifest and confirm the new permissions when updating the plugin. Free-text permission descriptions grant no access. Tacit disallows network access, writes, and subprocesses and refuses to run without those restrictions.
- `config` supports `string`, `number`, and `boolean`, with optional `description`, `required`, and `default` fields. Tacit builds the form from the manifest. The form rejects values that look like secrets. Keep passwords and tokens out of manifests and default values.
- The entry receives configuration JSON through `RA_PLUGIN_CONFIG` and takes `--device`, `--state`, and `--since` as described in [section 2 of the API contracts](contracts.md#2-插件协议) (Chinese). It emits newline-delimited JSON to stdout. Tacit uses stderr for logging and excludes it from saved records.
- On Mac, Bun runs the entry without installing dependencies or loading `.env`. On Windows, the supported QuickJS APIs are listed above. Bundle additional JavaScript modules with the plugin. Both platforms block network access.
- On Mac, Seatbelt denies access by default. It allows the system files required to start Bun, the plugin code, its read-only cursor, and the approved paths. It blocks network access, writes (apart from the stdout pipe and `/dev/null`), launching other programs, and Keychain access. Directory grants never cover Tacit's data or common credential directories. Install plugins only from sources you trust. Built-in Sources use their existing system permissions.
- Mac runs plugins in the system `sandbox-exec` sandbox. Windows runs JavaScript or TypeScript in QuickJS WebAssembly and reads approved files through a native read-only service. If isolation is unavailable, Tacit stops the plugin and reports the problem.
- The runner validates source names, stable keys, exclusion rules, record schemas, and secrets. It filters records from password managers and private windows. Invalid records, forged sources, or failed writes prevent the cursor from advancing.
- The runner commits `plugins/<id>/state.json` atomically in the data directory after successful ingest. Plugins can read this state. Code and settings live in `extensions/<id>/`. Use Settings to manage these files.

## Write a chat source with your AI

Give your AI this guide and a few fictional messages in your export format. You can copy this request.

> Write a standalone Tacit plugin that reads the chat export I select. Keep the conversation, speaker, time and original text for each message. Pick up new messages when I append to the file. Reimporting it should keep one copy of each message. Give me the plugin folder and a fictional sample I can try in Tacit.

Each message is an event. Use your own plugin source and a stable `source_ref`, such as the conversation ID and message ID together. Use the device ID from `--device`, the message's timestamp with its timezone for `t_start`, and its original text for `body`. Set `context.chat` to the conversation name, `context.extra.sender` to the speaker, and `context.extra.from_me` to the number `1` for your own messages or `0` for incoming ones. If you provide `context.app`, use the source application's own identifier. See the [record schema](../schema/record.schema.json) and [standalone example](../examples/chat-export-plugin/README.md).

Read the saved position from `--state` if the file exists. The initial run covers the past seven days by default. When `--since` is supplied, replay from that time using the same message keys. Emit a final checkpoint so the host can save it after successful ingestion. Keep message text out of the checkpoint.

With the chat plugin installed, try the [sample generator](../examples/chat-export-plugin/sample.mjs). Select today's fictional export and click **Run** twice. Append a message and run it again. Only the new message should be added. Search for a phrase from the export, then expand its conversation on today's Timeline. Both speakers' original messages should open from that activity.

## Write an AI conversation source

This section applies to Mac 0.18.0 and later. Earlier versions cannot mark plugin records as AI sessions.

Give your AI this guide and a fictional export in your tool's format. You can copy this request.

> Write a standalone Tacit plugin that reads the AI conversation export I select. Keep the session topic, working directory, timestamps, user messages, and final AI replies. Pick up new batches when I append to the export and use stable keys so a replay keeps one copy. Give me the installable plugin folder and a fictional export I can try in Tacit.

- Use your own `plugin.ext_…` source and set `context.extra.ai_session` to the number `1`. Tacit handles these records as AI conversations for the Timeline, daily summary, project attribution, and AI queries. The plugin's manifest `name` supplies the display name.
- Emit a `span` for each batch. Use the batch's actual `t_start` and `t_end` with timezones, put the conversation topic in `title`, and set `context.cwd` to its absolute working directory when available.
- In `body`, keep only user input and final AI replies in order. Start each message with `[我] ` or `[AI] ` and leave a blank line between messages. Omit tool calls, internal reasoning, and system messages.
- Provide a stable `source_ref`. Use the same session ID before `#` for every batch of that session, followed by a suffix unique to the batch, such as `moon-garden#b1`. Keep that key on replay. Use `--state` and `--since` as in the chat example.

If you already have the example plugin, generate a fictional export and run the plugin once. Open its draft on today's Timeline or search for one of the original messages. [Standalone AI conversation plugin](../examples/ai-session-plugin/README.md)

## Local CLI (optional, for debugging)

The Mac app uses the same local CLI you can use for previews or debugging:

```sh
printf '%s\n' '{"action":"prepare","source":"/absolute/path/to/plugin"}' | bun hub/src/cli.ts plugins
# Returns preview.ticket, manifest, and values. Confirm access before install, or use discard.
# This runs an installed plugin. Mac Settings normally manages start, stop, and scheduling.
bun hub/src/cli.ts plugin-run ext-text-file --hub http://127.0.0.1:47823
# Replay an installed chat source from the given timestamp through the same sandbox.
bun hub/src/cli.ts plugin-run ext-chat-export --hub http://127.0.0.1:47823 --since 2026-01-01T00:00:00Z
```

`plugins` reads JSON from stdin. It accepts `list`, `prepare {source,id?}` (supply `id` for an update), `install {ticket,values}`, `configure {id,values}`, `discard {ticket}`, and `uninstall {id,deleteRecords,hub?}`. Management commands leave system capture sources and the database alone. Settings handles confirmation and runs operations in sequence. Wait for any operation in Settings to finish before using the CLI to change the same plugin.
