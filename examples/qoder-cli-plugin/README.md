English | [简体中文](README.zh-CN.md)

# Qoder CLI sessions for Tacit

An experimental local source for **one explicitly selected, non-private project**. It records a verified question and final answer as one AI conversation span. It is absent from Tacit's built-in sources, install list and default settings. No Qoder binary, account, model, hook or network access is needed to run the test.

## Try it safely

From a prepared checkout on macOS with Bun and the repository dependencies, run:

```sh
bun --no-env-file test hub/test/qoder-cli-plugin.test.ts
```

The [test](../../hub/test/qoder-cli-plugin.test.ts) generates fictional JSONL in a temporary project, previews and installs a snapshot with Tacit's PluginManager and runs it through the macOS read-only sandbox, runPlugin and an isolated HubDB. It removes the temporary files on exit.

**Observed in the simulation** — Seven virtual dates produced seven spans. An ordinary rescan emitted nothing. Replaying from day five produced three duplicate receipts and no new rows. The test also checks partial UTF-8 and incomplete lines, truncation, rotation, a copied branch, independent repeated text, bad records, rejected deliveries and lost checkpoints. It checks the records, search index and checkpoint for private data and synthetic credentials. A sandbox read probe succeeds before revocation and is denied afterwards.

The seven-day replay ran in seconds on macOS. We also used the [official SDK](https://docs.qoder.com/cli/sdk/references-typescript) (`@qoder-ai/qoder-agent-sdk` 1.0.63) to create full, partial and nested forks of a synthetic session. A local test fed the four files, with adjusted timestamps, through the Mac scheduler’s `runAll()` and an isolated Hub. It stored three distinct turns, skipped messages during both global and source pauses and added one turn after resume. Manual replay added none. Mac and the native Windows broker with QuickJS also passed a regression that excludes rewritten `forkedFrom` copies of an ungranted session while retaining a new turn in the branch.

The tests drove scheduling directly. They did not exercise the desktop timer, a week of continuous use or a live CLI conversation. Only test code adjusts times. The installed plugin has no clock setting.

## Use in a development host

1. Review [plugin.json](plugin.json), [the entry point](main.mjs) and [the parser](transcript.mjs). Use the existing [local plugin workflow](../../docs/plugins.md) in an isolated development host. New installs are hidden in the desktop UI. In the management API, prepare the absolute path of this plugin folder, review the snapshot and install its ticket with `values` containing only `path`.
2. Select the **session directory of one project**, for example `/isolated/qoder/projects/-fictional-orchid` for the fictional workspace `/fictional/orchid`. Do not select the entire projects tree, a repository, or a folder that may hold private conversations. The host grants a directory including descendants. This code lists only its immediate children and opens only regular, single-link files named with a lowercase UUID and `.jsonl`. It never opens state files, subagents or the workspace itself, follows log symlinks, searches a home directory or modifies source files.
3. Explicitly enable the source and run once **before starting a new session**. The first scan only establishes the start time and excludes all existing nonempty sessions, including future appends to them. Start a new session with a new ID. Subsequent scheduled or manual runs capture completed turns. The host can make accepted records available to search, AI queries and summaries under the normal Tacit settings.
4. To revoke access, clear the path, save and run **once with the empty path**. The grant is removed on save. The empty run reads no source and resets progress. Choose a folder and run once again to establish a fresh start. Changing projects or losing the checkpoint also starts fresh. Uninstalling with “keep records” leaves previously accepted records intact.

The desktop host stops a running source when you pause capture or disable it. On resume and on manual replay, it checks the turn’s timestamps and skips turns within or spanning a recorded pause. The host does not share pause history with the plugin. Older gaps without recorded times and direct developer invocations outside the desktop host are not covered. Uninstalling clears this plugin’s own disable history. Earlier Tacit records and the original Qoder logs are unchanged.

## Evidence and format limits

- [Qoder CLI session management](https://docs.qoder.com/zh/cli/sessions) documents per-project `<session-id>.jsonl`, a separate state file and session forks. It does not specify every JSONL field. The [Qoder IDE transcript](https://docs.qoder.com/extensions/hooks) is a different source.
- [QoderAI's session analyzer](https://github.com/QoderAI/better-harness/blob/c6240a808923630db9d6397ced789eab509f0f66/scripts/session-analysis/platforms/qoder.mjs) supports the project slug, typed text, message IDs and stop reasons. [QoderAI's history reader](https://github.com/QoderAI/Qoderian/blob/69ea2696d0bee590adc7b468fe2ce7753f285d86/src/qoder/history/sdk-message-parsing.ts#L301-L334) identifies injected content. The [published SDK declarations](https://registry.npmjs.org/@qoder-ai/qoder-agent-sdk/-/qoder-agent-sdk-1.0.63.tgz) describe parent links, human origin, ISO timestamps and stop reasons. These sources establish only part of the on-disk format.
- The specific combination of `humanInput.text`, `origin.kind` and a separate empty `end_turn` row is informed by a [third-party synthetic fixture](https://github.com/nerv-base/mytoken/blob/d215fa343f9f9b5676d4d0d7819a27f9bd7d172b/internal/harness/qoder/testdata/conformance/qoder/projects/-fixture-project/session-1.jsonl). The test uses original fictional inputs and also exercises an experimental variant with text and the stop marker on one row. Compatibility with a given CLI build remains unconfirmed.

Only newline-terminated UTF-8 JSON objects qualify. A user row must have matching `type` and `message.role`, human origin, and one plain text block identical to `humanInput.text`. Rows must have a consistent session ID, a workspace path matching the selected directory slug, IDs, explicit time zones and a continuous parent chain through the answer. Only text from one assistant message ID ending in `message.stop_reason: "end_turn"` is kept, even when the marker arrives later. The resulting span uses `plugin.ext_qoder_cli`, `context.extra.ai_session: 1`, the validated working directory, actual turn times and `[我]` / `[AI]` markers.

The parser discards tool calls and results, thinking, system instructions, intermediate replies, ambiguous authors, marked private or sidechain messages, and interrupted or unsupported turns. Obvious credential-bearing turns are dropped. Tacit also applies its standard redaction before storage. Plain text without reliable privacy or origin markings cannot be classified perfectly. Never grant a private source. No support is claimed for other schemas, rich input, CLI stream output or forks that rewrite all IDs.

The Mac host skips files whose identity, size and timestamps are unchanged. The Windows file broker provides fewer attributes, so the example reads all active files within the scan budget and hashes their complete lines. Changes that keep the same size and modification time are still detected on Windows. Future-dated turns stay eligible for later scans.

The checkpoint holds the start of the grant, hashed identifiers, file fingerprints, turn times and delivery flags. It contains no message text or paths. Copies with the same prompt ID, reply ID and body share a reference, even when the session ID or timestamps change. The first scan of a turn takes the earliest complete span among the copies it sees. Replays retain those times. A copy seen before the original cannot prove the missing original’s times. Distinct message IDs preserve independent repetitions.

Use `--since` with an RFC 3339 time to replay eligible turns within the grant. It cannot reopen excluded sessions. Earlier unread appends remain eligible for an ordinary scan. Turns already marked as seen by a v1 checkpoint cannot be replayed because that version lacks the original times. The host only commits progress after successful delivery.

This example limits a scan to 512 candidate files, 8 MiB per active file, 32 MiB read per run and 16,384 remembered turns. Input and answer text are each limited to 90,000 UTF-16 units. File read failures, invalid UTF-8 in complete lines, invalid checkpoints and exceeded scan limits stop the run without advancing progress. Unsupported rows may yield no records.
