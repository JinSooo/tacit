# Paper Kite AI export

Paper Kite AI is fictional. This standalone Tacit plugin reads one local UTF-8 JSON Lines export and imports each batch as an AI conversation.

## Try the sample

From the repository root, generate a fictional export outside the plugin folder. The generator uses the current clock so the sample falls within the first-run lookback.

```sh
sample_dir=$(mktemp -d /tmp/paper-kite-ai.XXXXXXXX)
bun --no-env-file examples/ai-session-plugin/sample.mjs > "$sample_dir/sessions.jsonl"
printf '%s\n' "$sample_dir/sessions.jsonl"
```

On Mac, Settings temporarily hides new local plugin installs. If you already have **Paper Kite AI export**, open it under **Settings › Sources › Source plugins**, choose the printed file, save, enable it and click **Run**. Search for `蓝莓探针` or expand `月球温室种植计划` on today's Timeline. See the [plugin guide](../../docs/plugins.md) for installation steps.

You can run the example directly to inspect the record and checkpoint.

```sh
RA_PLUGIN_CONFIG="{\"path\":\"$sample_dir/sessions.jsonl\"}" \
  bun --no-env-file examples/ai-session-plugin/main.mjs --device mac-demo > "$sample_dir/first.ndjson"
cat "$sample_dir/first.ndjson"
```

Append a batch and run the installed plugin again. It imports that batch and keeps the original.

```sh
bun --no-env-file examples/ai-session-plugin/sample.mjs --append >> "$sample_dir/sessions.jsonl"
```

Tacit saves the checkpoint after a successful run. To replay from a date, supply `--since` with an RFC 3339 timestamp. Each batch keeps the same `source_ref` on replay so Tacit can deduplicate it.

## Export format

Each newline-terminated row is a JSON object for one finished batch.

| Field | Value |
| --- | --- |
| `session_id`, `batch_id` | Stable identifiers made of letters, digits, hyphens or underscores. Batches from the same conversation share a session ID. |
| `title` | Conversation topic, up to 80 characters |
| `t_start`, `t_end` | Batch start and end as RFC 3339 timestamps with a timezone |
| `cwd` | Absolute working directory from the conversation |
| `messages` | Ordered objects with `role` and `text`. Use `user` for input and `assistant` for final replies. |

The manifest ID is `ext-ai-session-export` and the emitted source is `plugin.ext_ai_session_export`. The example reads the last seven days on the first run and saves only the file path and line position in its checkpoint.
