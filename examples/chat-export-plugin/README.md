# Paper Kite Chat export

Paper Kite Chat is fictional. This Tacit source reads one local UTF-8 JSON Lines export. It uses Bun's built-in Node APIs and can run from a directory on its own.

## Try the sample

From the repository root, generate an export outside the plugin directory. The sample uses the current clock so that messages fall inside Tacit's first-run seven-day window.

```sh
sample_dir=$(mktemp -d /tmp/paper-kite-chat.XXXXXXXX)
bun --no-env-file examples/chat-export-plugin/sample.mjs > "$sample_dir/chat.jsonl"
printf '%s\n' "$sample_dir/chat.jsonl"
```

On Mac, open **Settings › Sources › Add Source › Install Plugin from a Folder…**. Choose `examples/chat-export-plugin`, then select the printed export file in the permissions preview. Install the source, enable it and click **Run**. Search for `蓝莓探针` or expand the conversation named `月球菜园` on today's Timeline. The manifest ID is `ext-chat-export` and the record source is `plugin.ext_chat_export`. See the [plugin guide](../../docs/plugins.md) for updates and replay commands.

You can also run the example directly to see its output. The last line contains the checkpoint that Tacit would save.

```sh
RA_PLUGIN_CONFIG="{\"path\":\"$sample_dir/chat.jsonl\"}" \
  bun --no-env-file examples/chat-export-plugin/main.mjs --device mac-demo > "$sample_dir/first.ndjson"
cat "$sample_dir/first.ndjson"
```

To try the next run directly, save the checkpoint state from the output, then append the third message.

```sh
tail -n 1 "$sample_dir/first.ndjson" | bun --no-env-file -e 'console.log(JSON.stringify(JSON.parse(await Bun.stdin.text()).state))' > "$sample_dir/state.json"
bun --no-env-file examples/chat-export-plugin/sample.mjs --append >> "$sample_dir/chat.jsonl"
RA_PLUGIN_CONFIG="{\"path\":\"$sample_dir/chat.jsonl\"}" \
  bun --no-env-file examples/chat-export-plugin/main.mjs --device mac-demo --state "$sample_dir/state.json"
```

The first run emits `m1` and `m2`. Reusing its checkpoint before appending emits zero records. After the append it emits `m3`. For a replay, add `--since` with a time before the first message. The plugin emits matching records again with the same `source_ref`, so Tacit keeps one record per message. When Tacit runs the plugin, it handles the checkpoint for you.

## Export format

Each newline-terminated row is a JSON object with these fields. LF and CRLF line endings are accepted, and a leading UTF-8 byte order mark is optional.

| Field | Value |
| --- | --- |
| `chat_id` | Stable conversation ID, unique across Paper Kite Chat exports |
| `chat` | Conversation display name |
| `message_id` | Stable message ID, unique within the conversation |
| `sender` | Sender display name |
| `from_me` | Numeric `1` for your own message or `0` for someone else's |
| `group` | Numeric `1` for a group conversation or `0` for a direct conversation |
| `time` | RFC 3339 message time with seconds and an explicit zone, such as UTC `Z` or `+08:00` |
| `text` | Nonblank message text, preserved as written. Escape embedded newlines as `\n` in the JSON. |

IDs use 1–64 ASCII letters, digits, underscores, or hyphens. Keep display names on one line, within 80 UTF-16 code units, with no surrounding whitespace. Messages are limited to 200,000 UTF-16 code units and the export to 1 MiB. Use uppercase `T` and `Z` in timestamps and regular seconds from 00 through 59. Blank rows are skipped.

The plugin reports the conversation in `context.chat` and stores the sender in `context.extra.sender` using `我` for your own messages. It writes the message time to `t_start` in UTC with millisecond precision and the original text to `body`. A reference such as `chat:moon-garden:m1` stays the same when the export is copied or replayed. Message identity depends on these two export IDs.

Append new rows after the existing ones and end each row with a newline. The cursor tracks the selected path and the number of complete rows read. An unfinished last row waits for a newline on the next run. Invalid JSON or message fields in a complete row cause the run to fail with its line number. The example reads one small, append-only file. Use a new path for a replacement export, retaining the original IDs for any repeated messages. Use `--since` to choose how far back to import a replacement or replay an older history.
