English | [简体中文](zh/importing-media.md)

# Import photos, audio and video

Save a whiteboard photo, a voice memo or a recording of a demo. Find it later by searching for words on the board or in the recording. Open the result to check the original. Tacit only reads the files you choose.

## Choose your files

- **Mac** — Open the local library. Choose **Import** or drop files on the window. To add files to a conversation, open its record and choose the attachment action. You can also link an existing record in the Mac import sheet.
- **Windows** — With the desktop app running in local mode, use the CLI or MCP below to import and look up files. File selection, drag and drop, and playback in the app are pending the new Windows interface.
- **Android** — Share one or more files to Tacit from your gallery, recorder or file manager. You can also pick files in Tacit.
- **iPhone** — Select items in Photos, Voice Memos or Files and choose **Share → Tacit → Save**. The share extension encrypts them on this iPhone. Open Tacit to finish importing and start recognition. If another share arrives while Tacit is busy, it checks the inbox again when the current operation finishes. You can also use the picker in Tacit, or **Open With → Tacit** for one file in Files.

Review the list and choose whether to mark it **Private**. The title and note are optional. The time defaults to now. To place a past event on the correct day, change the date and time before saving. Tacit does not assume you took the photo or attended a meeting when the file was created.

Files appear together on the timeline, but each is saved separately. If one fails, the rest are still there. A two-hour video adds one moment to your timeline. Its running time does not count as personal activity.

A copy is encrypted on the importing device. **Keep your source files.** Other devices cannot fetch the imported originals. Deleting an import removes the managed copy, its recognition results and its links. It leaves the source file where it was. Deleting a linked conversation does not delete an independently imported file.

## Find a moment

Search for a title, note, spoken phrase or printed words. On the desktop you can also search by tag. Select a time next to a phrase to play from that point. In a video, expand shared words to compare a frame with nearby speech. If a phrase stays on screen or returns later, Tacit picks the closest sampled frame showing those words within 15 seconds of the speech. Ties go to the earlier frame. You can compare words in a photo with an explicitly linked conversation. On Mac, follow the match to the original transcript line or to a timed excerpt in a linked recording. A match helps you locate a passage. It cannot establish the speaker or meaning.

Tacit recognizes visible text and speech locally. It can read text in a silent screen recording. It samples video, so a slide shown very briefly may be missed. A picture without text may need a short note to make it searchable. Recognition errors are possible. The importing tool is recorded separately from the source of the content.

The desktop may download a speech model on first use. The media itself stays local. Phones use an installed offline speech model. If recognition fails, open the item and retry after the model is available. If one track fails again, its earlier text and timestamps remain available. You can still use the saved file if this device can decode it.

Accepted extensions include JPG, JPEG, PNG, WebP, HEIC, HEIF, WAV, M4A, MP3, AAC, FLAC, OGG, Opus, MP4, MOV, M4V and WebM. Each file must be at most 8 GiB. Playback depends on the codecs available on the device.

## Use the desktop command

With the desktop app running in local mode, run the command from the directory containing your files. Replace the example file names and IDs with yours.

```sh
tacit import board.jpg walkthrough.mp4 interview.m4a
tacit import walkthrough.mp4 --project "Exhibit" --body "North entrance" --tag demo
tacit import board.jpg --to RECORD_ID
tacit import interview.m4a --private
tacit search "north entrance" --media video --all
tacit get RECORD_ID --level detail
tacit open RECORD_ID
```

Use `--at 2026-10-02T15:30:00+08:00` to set the event time. You can also give a `--title`, repeat `--tag` or supply a stable external identifier with `--ref`. An unambiguous existing project name or ID links the item to that project. A name with no unique match is kept as a label. The current directory alone never assigns a project. Search normally uses the current project. Use `--all` for a library-wide search. The media filter accepts `image`, `audio` or `video`.

## Ask an AI tool

Explicitly ask the assistant to save the files. For example, “Import board.jpg into Tacit, attach it to the exhibit discussion and tell me when it’s saved.” The [MCP connection](ai-tools-and-models.md) provides `history_import`. Only `files` is required.

```json
{
  "files": ["/Users/example/Exhibit/board.jpg"],
  "project": "Exhibit",
  "source_ref": "exhibit-board-7",
  "tags": ["entrance"]
}
```

The remaining optional fields are `title`, `body`, `occurred_at`, `attach_to` and `sensitivity` (`normal` or `private`). The assistant must have access to the absolute paths on the same computer. If a chat attachment has no readable path, save it and use the app’s file picker. The command and MCP accept individual local files only. They do not scan folders, follow links or fetch URLs. A remote background service cannot read these paths.

### Check each result

Results follow file order. Large files may continue saving in the background. Use `get` with the returned ID or run `tacit get ID`.

A `saving` receipt can include a waiting reason and `retry_after_s`, the estimated seconds until the next attempt. `import_busy` means the transfer is waiting for a slot. `rate_limited` means the shared limit of 20 edits per 10 minutes was reached. Tacit retries automatically. Check the same ID again before resubmitting. If the desktop service stops before saving finishes, check for `rejected` and retry just the affected files.

| State | What to do |
| --- | --- |
| `saving` | The original is still queued or being saved. Keep the source file accessible and the MCP client connected. |
| `processing` | The original is saved. Recognition is running. |
| `ready` | Recognition finished. Read the detail or open the original. |
| `failed` | The original is saved. Some or all recognition failed. Retry from the app. |
| `rejected` | Saving failed. Check file access, format and free space before retrying. |

For public records, `get` at `detail` level includes the recognized text and time positions on that page. Follow `next_cursor` for more. A private import returns a status-only receipt for the requesting tool for 24 hours. Private content is excluded from AI reads, summaries and project context.

Within a library and privacy level, selecting identical bytes again reuses the existing record and can add another link. The first title, note, time and tags stay in place. Sharing apps may convert a file before Tacit receives it. A changed file with the same `source_ref` creates a linked version. A deletion marker prevents reimport of the same bytes at the same privacy level, including manual retries.

Imported originals are kept until you delete them. Recording and screenshot expiry, recording cleanup, backups and text exports exclude those originals. A desktop database backup or text export can preserve the record and recognized text. After restoring the database backup, select the same source file with the same privacy setting to reconnect the original, even on a computer with a new database key. Deletion markers still apply. Text alone cannot restore playback. See [Privacy & data](privacy-and-data.md).
