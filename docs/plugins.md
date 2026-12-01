English | [简体中文](zh/plugins.md)

# Source plugins

On Mac, you can install custom file- or directory-reading source plugins from a local folder. Custom file plugins are not available on Windows.

## Install, run, update, and uninstall on Mac

1. Open **Settings › Sources › Add Source › Install Plugin from a Folder…** (the install sheet also includes a **Plugin developer guide** link that opens this page).
2. Choose a local folder containing `plugin.json`. Tacit reads the manifest and takes a code snapshot without running the plugin.
3. Review the plugin's declared permissions and configuration. For file or directory fields declared under `access`, use the native file or folder picker to choose the input path.
4. Confirm permissions and install. Installed plugins start **disabled**.
5. Open the plugin's source details, verify its settings, turn it on, and click **Run now** to test immediately (or let Tacit run it on its normal schedule).

Lifecycle details:

- Pausing all capture or disabling the source stops a running plugin.
- **Updates**: Click **Update** in the plugin's source details. Tacit reads from the plugin's original location and shows the full permissions and configuration again. Existing Git-sourced plugins can still update from their original Git location (showing the pinned commit revision); new installs from the UI accept local folders only. Confirming an update disables the plugin and replaces its code while keeping its cursor and compatible settings—enable it again when ready. App upgrades keep installed plugins.
- **Remote vs. local Background service**: You can install, configure, update, run, and uninstall local plugins on Mac even when connected to a remote Background service.
  - With a **remote** Background service, uninstalling removes the local plugin, its configuration, and its cursor, while keeping records already saved on the remote service.
  - With a **local (same-machine)** Background service, uninstalling lets you choose whether to keep saved records or permanently delete them. Deleting disables the plugin, waits for it to exit, and deletes its records in batches through the Background service; affected summaries regenerate from the remaining records. An interruption leaves the plugin installed so you can retry, and tombstones prevent a reinstall from importing deleted records again.

## Minimal manifest

A plugin folder contains `plugin.json` and an entry file. See the runnable [text file plugin](../examples/text-file-plugin) and the self-contained [chat export plugin example](../examples/chat-export-plugin/). Neither is installed or enabled by default.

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
- `permissions` describes the plugin's purpose. `access.readFiles` and `access.readDirectories` grant read access through named string fields in `config`, which Mac Settings renders with native file/folder pickers. Directory access includes subdirectories. Tacit validates access at installation, configuration, and runtime, shows the proposed paths, and saves the resolved paths so later symlink changes cannot widen access. Users grant system privacy permissions separately.
- Without `access`, legacy plugins can read only their own code and cursor. To read files, update the manifest and confirm installation again. Free-text permission descriptions grant no access. Tacit disallows network access, writes, and subprocesses and refuses to run without those restrictions.
- `config` supports `string`, `number`, and `boolean`, with optional `description`, `required`, and `default` fields. Tacit builds the form from the manifest. The form rejects values that look like secrets. Keep passwords and tokens out of manifests and default values.
- The entry receives configuration JSON through `RA_PLUGIN_CONFIG` and takes `--device`, `--state`, and `--since` as described in [section 2 of the API contracts](contracts.md#2-插件协议) (Chinese). It emits newline-delimited JSON to stdout. Tacit uses stderr for logging and excludes it from saved records.
- Bun runs the entry without installing dependencies or loading `.env`. Plugins are self-contained and do not depend on the Tacit repository—use Bun or Node built-ins and bundle any additional code with the plugin. Plugin code cannot access the network or call models.
- On Mac, Seatbelt denies access by default. It allows the system files required to start Bun, the plugin code, its read-only cursor, and the approved paths. It blocks network access, writes (apart from the stdout pipe and `/dev/null`), launching other programs, and Keychain access. Directory grants never cover Tacit's data or common credential directories. Install plugins only from sources you trust. Built-in Sources use their existing system permissions.
- This uses `/usr/bin/sandbox-exec`, which Apple has deprecated. A future implementation should use App Sandbox and XPC. If the tool is absent, isolation fails, or the platform is unsupported, Tacit blocks the plugin and shows why.
- The runner validates source names, stable keys, exclusion rules, record schemas, and secrets. It filters records from password managers and private windows. Invalid records, forged sources, or failed writes prevent the cursor from advancing.
- The runner commits `plugins/<id>/state.json` atomically in the data directory after successful ingest. Plugins can read this state. Code and settings live in `extensions/<id>/`. Use Settings to manage these files.

## Write a plugin with your AI

You do not need to clone Tacit to build a custom file- or directory-reading plugin. Hand the short prompt below (along with a fictional sample of your export format) to your own AI assistant to generate a standalone folder with `plugin.json` and `main.ts`.

```text
Write a standalone Tacit source plugin in a local folder (plugin.json + main.ts)
with no dependency on the Tacit repository. Use only Bun/Node built-ins.

Requirements:
1. plugin.json: schema 1, id starting with "ext-" (record source becomes
   "plugin.ext_..."), entry "main.ts", access.readFiles or access.readDirectories
   pointing to string config keys, and no secrets in config or defaults.
2. Read config JSON from RA_PLUGIN_CONFIG and CLI args --device, --state, --since.
   Treat --state as read-only; emit one final {"type":"checkpoint","state":{...}}
   line to stdout. Do not write files, make network requests, or spawn subprocesses.
3. Emit one {"type":"record","record":{...}} JSON line per item to stdout.
   Required fields: id (26-char ULID), schema: 1, device, source, source_ref
   (stable key per item so re-runs do not duplicate), kind: "event",
   t_start (RFC 3339 with timezone), title (<= 200 chars), body (raw message text),
   capture: {"method":"file"}, sensitivity: "normal".
4. For chat messages, set context.chat to the conversation name,
   context.extra.from_me to 1 (me) or 0 (others), and context.extra.sender to the
   speaker name (optional context.extra.group: 0 or 1).
5. Also give me a sample input file with fictional data and a dry-run command.
```

### Fictional chat record example

Each stdout line for a chat message looks like this (fictional data):

```json
{"type":"record","record":{"id":"01JEXAMP1E0000000000000001","schema":1,"device":"mac","source":"plugin.ext_demo_chat","source_ref":"conv-northstar:msg-1042","kind":"event","t_start":"2026-11-18T14:22:00+08:00","title":"Northstar Ops · Me","body":"Let's freeze the export format before Friday.","context":{"chat":"Northstar Ops","extra":{"sender":"Me","from_me":1,"group":1}},"capture":{"method":"file"},"sensitivity":"normal"}}
{"type":"checkpoint","state":{"lastTimestamp":"2026-11-18T14:22:00+08:00"}}
```

Key fields that make chat imports work smoothly in Tacit:

- **`source_ref`**: Stable per message (for example, conversation ID + message ID, or a hash of conversation, speaker, timestamp, and text) so re-importing the same file never creates duplicates.
- **`context.chat` and `context.extra.from_me`**: Setting `context.chat` to the conversation name and `from_me` to integer `1` (your own message) or `0` (someone else's) lets Tacit group messages into activities, weigh your own statements properly, and display the speaker (`context.extra.sender`).
- **`t_start` and `body`**: Use an RFC 3339 timestamp with timezone and put each message's original text in `body`.
- **Cursor (`--state` and `checkpoint`)**: Read `--state` if present to skip already-processed items (unless `--since` asks for a backfill), and emit a single `checkpoint` line at the end. Never write files yourself.
- **Privacy & read-only boundary**: Only read the user-selected path from `RA_PLUGIN_CONFIG`. Skip empty placeholders or sensitive tokens, and never access the network or spawn subprocesses.

### Dry-run and verify

1. **Dry-run locally**: Run the entry directly with Bun against a fictional sample file and inspect the stdout JSON lines:

   ```sh
   RA_PLUGIN_CONFIG='{"path":"/abs/path/to/sample-export.json"}' \
     bun --no-install --no-env-file /abs/path/to/your-plugin/main.ts --device mac
   ```

   Check that every line is valid JSON, `source` matches `plugin.<id with _>`, `source_ref` is deterministic across two runs, `from_me` is `0` or `1`, and the last line is a `checkpoint`.
2. **Install and run twice in Tacit**: Install the folder from **Settings › Sources › Add Source › Install Plugin from a Folder…**, pick your input file, enable the source, and click **Run now**. Click **Run now** a second time and confirm no duplicate records appear.
3. **Check Search and Timeline**: Search for a distinctive phrase from your sample message, then open the matching day on the Timeline, expand the activity, and verify you can click back to the original imported record.

## Local CLI (optional, for debugging)

The Mac app uses the same local CLI you can use for previews or debugging:

```sh
printf '%s\n' '{"action":"prepare","source":"/absolute/path/to/plugin"}' | bun hub/src/cli.ts plugins
# Returns preview.ticket, manifest, and values. Confirm access before install, or use discard.
# This runs an installed plugin. Mac Settings normally manages start, stop, and scheduling.
bun hub/src/cli.ts plugin-run ext-text-file --hub http://127.0.0.1:47823
```

`plugins` reads JSON from stdin. It accepts `list`, `prepare {source,id?}` (supply `id` for an update), `install {ticket,values}`, `configure {id,values}`, `discard {ticket}`, and `uninstall {id,deleteRecords,hub?}`. Management commands leave system capture sources and the database alone. Settings handles confirmation and runs operations in sequence. Wait for any operation in Settings to finish before using the CLI to change the same plugin.
