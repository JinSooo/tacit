English | [简体中文](zh/changelog.md)

# Changelog

This page lists changes in released versions of Tacit. Dates are in UTC.

## How to update

**Phone paired with a computer?** Update the computer or self-hosted hub first, then the phone. The phone sync protocol changed in Mac 0.30.0, Windows 0.5.0 and Android 0.28.0. Both ends must be at or above their respective versions to pair or sync. Keep your records and pairing in place during the update.

- **Mac** users can open **Settings › General › Check for updates**. On 0.7.10 or earlier, quit Tacit, open the [new DMG](https://tacit.jinso.top/en/download/#download-mac), drag Tacit into Applications and choose Replace. Reopen the app and grant permissions again in the setup checklist. [Help with a blocked first launch](trial-guide.md#install-on-mac)
- **Windows** users should [back up data, keys and audio](windows.md#update-find-your-data-or-uninstall) before opening **Settings › General › Check for updates**. If you’re on a version older than 0.5.3, save any older screen text you need first. The new version clears that text 48 hours after the activity ends.
- **Android** users can tap **Check for updates** in the **Software update** row in **Settings**. For the first in-app update, Android may ask you to allow **Tacit** to install unknown apps. Grant access and return to the app. On 0.7.6 or earlier, install the [official APK](https://tacit.jinso.top/en/download/#download-android) over the existing app. **Don’t uninstall first** or you’ll lose local records and pairing.

## Mac

### 1.4.0 (2027-01-02)

- **Save a sentence from your screen.** In your local library, choose **Select a quote › Save excerpt** and check the text and source. After the screen text expires in 48 hours, you can still find the excerpt in **Search › Excerpts**. Deleting the source or making it private removes the excerpt too.
- **Add a decision to a conversation.** Select a passage in the transcript and choose **Quote in a note**. You can revisit the wording you quoted. Removing the quote keeps what you wrote. Excerpts and quote links stay in the local library and its encrypted backups, out of reach of paired devices and AI tools.
- **Keep one recording.** Before the audio expires, choose **Keep this recording** on the computer that recorded it. Check the start and end times. The entire recording is protected from expiry and routine space cleanup. Other recordings keep their usual schedules.
- **Back up to your own drive.** Open **Settings › General › Automatic backup › Cloud drive…** and select a synced folder from Google Drive or another provider. If your Baidu Netdisk or Aliyun Drive client has no synced folder, save an encrypted file and upload it manually. Check the upload in your drive app.
- **Replay a line after local audio expires.** Turn on **Long-term storage** under **Automatic backup** and complete a backup first. In the original computer’s local library, choose **Play from archive** when Tacit can verify the line’s position. For audio recorded on another device, join the backup and enable long-term storage on that device. Keep each device’s recovery key separate from the backup.

### 1.3.0 (2027-01-02)

- **Get a name suggestion from a familiar voice.** With the speaker’s consent, select **Remember this voice on this computer** when naming them. Next time you name a speaker, Tacit can suggest a match for you to confirm. Entering a name alone doesn’t save a voiceprint.
- **Review saved voices.** In **Settings › Privacy › Saved voices**, rename or forget a sample, or play it while the audio is available. Voiceprints are encrypted on this computer and excluded from sync and backups. They remain available for matching after the audio expires, until you forget them or delete the source record.
- **Keep the original in view.** Even at large text sizes, you can scroll a long daily overview without moving the entries below. The toolbar groups the date and navigation buttons together and uses Liquid Glass on supported Macs.
- **Look up records from another computer.** Open **Settings › AI › MCP server URL** on the computer that holds your records. Connect an AI tool on another device over Tailscale or SSH. It gets read-only access to non-private records. You can revoke its key at any time.
- **Host your own server.** Enter your private IP address and time zone in [Quick setup](https://tacit.jinso.top/en/docs/server-deployment/#deploy) to copy a command or download a Docker Compose file. The terminal shows a pairing invitation after the first successful setup.

### 1.2.0 (2027-01-01)

- Drag photos, audio or video into the Mac window, or choose **Import** in your local library. Search for words on a whiteboard or a phrase you heard, then click a timestamp to play the matching part of a recording or video.
- Tacit keeps an encrypted copy of each imported file on this device. Clearing recordings leaves that copy in place. Backups and sync don’t include the original media, so keep your source files.
- In **Settings › General › Free up space on this Mac**, expand the storage total to see how much space recordings, imported files and models use. You can remove an unused transcription model, keep your recordings and text, and download the model again later.
- **Back up now** and daily backups keep your existing selection. If you’ve only backed up text, check **Settings › General › Automatic backup** before clearing local files. You can add recordings or screenshots there.
- Tacit uses lossless compression when it saves space on new window screenshots. Existing screenshots and retention periods stay the same. Tacit can clear temporary files left by interrupted model downloads or compression after an hour of inactivity.

### 1.1.0 (2026-12-30)

- In **Settings › Sources**, search by app or activity. Select an AI tool to see when Tacit last saved a message, search its conversations or import the past seven days from that tool alone. Import starts only when you choose it.
- Search handles common Chinese terms more efficiently in long histories. When you ask about an earlier decision, Tacit checks more of the original messages before choosing which lines to cite.
- If a timeline update times out, Tacit picks up where it left off, even if no new records arrive.
- If you change a paired phone’s management permissions while it syncs, it keeps the offline history it still has permission to view.
- When two frames match during a single screen capture, Tacit can reuse the text it has already read.

### 1.0.1 (2026-12-28)

- The menu bar now uses Tacit’s sound ring for recording, pause and warning states.
- In **Settings › General › Appearance**, each preview shows a centered timeline. The empty strip on the left is gone, and the labels stay in place as you switch themes.

### 1.0.0 (2026-12-28)

- Look for the new red and orange sound ring in the Dock. Marks on the timeline show when you have records, and the current sentence stands out during playback. Contrast has been adjusted in light and dark mode.
- Expand a search result without losing the highlighted words or the line breaks in a reply. The new share preview makes it easier to check what you’re about to send.
- The first time you open Tacit, choose whether to restore a backup or start recording. The welcome window stays in view after you approve the app in System Settings.
- Recording from the microphone waits for your permission. If you decline, Tacit shows how to grant access even while speech models download. When you pause, the menu makes clear that closing the window with ⌘Q keeps recording paused.
- After an interrupted cloud backup, Tacit checks which changes reached storage before retrying. This protects newer backups from delayed writes and cleanup requests.
- If saving a recording is interrupted, Tacit can recover the last clips when it can verify their timing and contents. Unverified audio stays on this Mac and counts as incomplete in backups.

### 0.37.0 (2026-12-26)

- Open Decisions and evidence in a conversation to see what changed and which messages explain why. If a search comes up empty, try a shorter keyword without losing your date, source or project filters.
- The timeline uses softer colors and shows when you were active throughout the day. Search highlights matching words and warns you when it could only check some records.
- When Tacit rereads AI conversations, it skips deleted messages and those from periods when you paused recording. After you withdraw a correction, connected computers can show the previous version if it is still available to you.
- If transcription keeps failing, you can listen to the recording and retry the affected section before the audio expires.
- Before moving to a new computer, test a backup in a temporary library. Local checks include recordings and screenshots. Cloud checks verify the media list only, so they cannot confirm that each file is intact.
- Tacit stores encrypted clips from the same conversation together to save space without changing audio quality or retention. Before downgrading, follow the [instructions for unpacking recordings](privacy-and-data.md) with the newer app.
- Tacit keeps diagnostic details for routine background checks for 24 hours if they succeeded without issues and have no linked records. This also applies to older entries and reports that depend on them. Retention for recordings, transcripts and failed requests is unchanged.

### 0.36.6 (2026-12-25)

- A busy database while updating a past day no longer stops today's timeline from updating.
- Tacit retries missed activities separately and can summarize a day while a few entries are still pending. When the AI marks a request as unanswered but also cites a substantive reply, Tacit keeps the verified result.

### 0.36.5 (2026-12-24)

- Tacit uses fewer AI requests to update tasks and projects by reusing results when the underlying records and facts are unchanged.
- If a short project summary fails, Tacit can retry it without rewriting the detailed version, as long as nothing has changed.

### 0.36.4 (2026-12-23)

- Fixed a sync loop that could repeatedly clear and reload the timeline. If your timeline is stuck, it will repopulate as sync catches up after the update.

### 0.36.3 (2026-12-23)

- Meetings and other tasks now appear separately on the timeline, even when they overlap or belong to the same project. A substantial meeting can stay visible even if you only listened and no decision was made.
- As Tacit works through a backlog, it checks for newly finished meetings between recordings. After three meetings, an older everyday recording gets a turn.
- In fast local mode, Tacit can transcribe parts of a meeting while it is still in progress. It saves progress encrypted on this computer and publishes the transcript after the meeting ends.

### 0.36.2 (2026-12-23)

- Once Tacit saves the first speech from a recognized meeting, the timeline shows its recording and transcription status. When a batch starts, meetings go ahead of ordinary recordings.
- Fixed a layout issue that could make Tacit stop responding when you expanded a long conversation on the timeline.

### 0.36.1 (2026-12-22)

- When you resume capture or re-read history, Tacit skips AI messages and browser visits from pauses saved since this update. It cannot reconstruct pauses that older versions never saved.
- Find a corrected transcript by the date and source of the original recording, even if you made the correction later. Search marks older versions and leaves the day’s overview out of results limited to a narrower time range.
- If image understanding slows down or waits to retry, Tacit keeps saving the screenshots you’ve allowed it to store locally. Summaries retry sooner after a model becomes available again.
- If you choose to delete local data when uninstalling Tacit and some keys can’t be removed, the uninstaller now tells you what to check in Keychain Access.

### 0.36.0 (2026-12-22)

- Open Settings › AI › AI processing to choose models for all four tasks. Image understanding can use the same Codex account or API connection as your summaries, or a model of its own.
- Before sharing window screenshots, approve the selected model. Tacit checks it with a generated image first. Once it passes, image understanding runs automatically. Changing the model or service address requires fresh approval. If verification fails, your other tasks keep running.

### 0.35.0 (2026-12-22)

- In Settings › AI › Image understanding, choose a summary model and reuse its saved key. You can now use OpenAI-compatible endpoints, including custom URLs, or the Anthropic API. Existing MiniMax settings are preserved.
- After you confirm, Tacit sends a generated color chart first. It sends screenshots only if the model reads the chart correctly. If the connection becomes unavailable, uploads pause. Switching models or addresses requires your confirmation again.

### 0.34.0 (2026-12-22)

- Choose Cloudflare R2, Backblaze B2, InfiniCLOUD or Jianguoyun when backing up or restoring data. You can still enter a custom S3 or WebDAV address.
- Estimate the size of your first backup, then see how much space your backups use and how much the next one may add. Tacit warns you when estimated usage approaches your provider’s free storage or monthly upload allowance.
- Choose how many backups to keep and preview how much space you can free up. Tacit keeps the latest 3 by default. Confirming cleanup permanently deletes content found only in the backups you remove. Local originals stay intact.

### 0.33.1 (2026-12-22)

- When you set up automatic backup or click “Back up now”, Tacit backs up text, including private records, along with saved recordings and screenshots. Everything is encrypted. Existing schedules keep their previous selection until a manual backup succeeds. Including media may increase cloud storage costs.
- Manage screenshots in Settings › Sources › Screen and web. Choose how long to keep them, keep them indefinitely or clear local copies. The separate save switch is gone. Clearing screenshots leaves text records and existing backups intact.
- “Full data backup” is now “Database backup”. It saves text and summary settings for migration. Use automatic backup to include recordings and screenshots.
- If the first backup to a local folder is interrupted, the next automatic attempt still includes recordings and screenshots.

### 0.33.0 (2026-12-21)

- In Settings › General › Automatic backup, save encrypted history to a local folder or your own S3 or WebDAV storage. Text includes private records. Recordings and key screenshots are separate options. Upgrading preserves your selection.
- Keep the full key backup in a password manager. Copy it again after you first delete a conversation segment so a new computer can verify the deletion. Restore text to an empty library or save recordings and screenshots separately as unencrypted files.
- Other authorized admin computers can search new, shareable Android transcripts even when the main computer is off. Undelivered copies are end-to-end encrypted and kept for up to 7 days.
- Official Tacit Sync turns on by default after the first phone or computer pairing. Legacy mailboxes switch over without changing pairings or permissions. If you turned the relay off or chose self-hosted Tacit Sync, that choice stays in place.

### 0.32.0 (2026-12-21)

- Open a screenshot entry to see the foreground window again. New installations with a local hub keep selected images encrypted on this computer for 30 days. Upgrades keep your choice or ask before saving. Adjust retention or clear images in Settings › Data and maintenance.
- In Settings › AI, choose MiniMax-M3.1-Flash and confirm before any images are sent. Online descriptions are off by default. Once enabled, images can be sent even when local storage is off. Clearing images keeps searchable descriptions.
- The timeline groups consecutive follow-ups in the same AI session and shows the latest progress. Expand the group to read the original entries.

### 0.31.2 (2026-12-21)

- If you chat past midnight, Simple view keeps the whole conversation on the day it started. A link on the next day takes you back to it.
- The timeline groups segments from the same AI thread when they’re no more than 30 minutes apart. You see the latest progress first. Expand the group to read each segment in order.
- The timeline now sorts by the most recent activity. Time spent waiting for a reply doesn’t move an item up the list. Previews take up at most two lines.

### 0.31.1 (2026-12-20)

- Searching years of saved records offline is faster. Opening a result now reads just the records you need. If nothing matches offline, Tacit tells you it searched only this Mac.
- Fixed a mix-up between your messages and other people's in narrow WeChat windows with the chat list hidden.
- While you’re choosing where to keep your history on first launch, `tacit status` now shows that recording is paused.
- If you correct a record after an AI tool finds it, opening the original search result now tells the tool how to read the correction.

### 0.31.0 (2026-12-20)

- Your Mac and Windows PC can share one timeline. Choose one computer to keep the shared history. When the other computer loses its connection, it keeps recording and can search non-private text already saved on that computer. Pending records sync when it reconnects.
- In Settings → Devices, an administrator can rename a computer or phone. Both computers show the same name. Your system name, pairings and the devices listed on past records stay the same.
- Search can now filter results by project. The timeline also shows the correct source icons for more apps.
- If another device has edited a record since you opened it, Tacit asks you to reload before you edit or delete it. Update both computers to use this protection.
- After you remove part of a conversation, you can delete one remaining piece and still play the others. The computer that recorded it removes the audio for the deleted piece.

### 0.30.0 (2026-12-18)

- **Phone sync now requires Android 0.28.0.** If only one device has been updated, each keeps recording locally. Sync resumes with the same pairing once both are up to date.
- When you ask about a date, Tacit checks for later changes to the plan. If the evidence is weak, you can read the matching passage.
- Switching questions clears the previous answer. Opening a result brings the matching row into view, and screen excerpts show the matching line.
- When choosing an update download, Tacit now tests the sources using the same network session settings as the updater.

### 0.29.2 (2026-12-18)

- The **relay mailbox** in Settings no longer shows as disconnected for up to a minute while Tacit is busy saving or organizing your records.

### 0.29.1 (2026-12-18)

- **AI conversations** you branch in Claude Code, including branches of branches, are now saved once. The timeline no longer lists the same conversation two or three times, and organizing it uses less of your model allowance. Conversations already saved more than once stay as they are.
- New **timeline** titles and descriptions no longer wrap file names in backticks.
- A **record** you just deleted no longer reappears in the Mac window for a few minutes when its original text was still loading.
- After a phone pairs with this Mac again, **deleting** its earlier recordings on the phone now removes them here too. The phone needs Android 0.27.1.

### 0.29.0 (2026-12-17)

- **Recordings** turn into text sooner, especially while your Mac is busy with something else.
- If the AI service refuses one activity while Tacit is **organizing**, only that activity stays a draft. The rest of the day still gets written up, and Tacit no longer keeps retrying and using up your model allowance.
- Very short recordings in a row now fold into one line in the **timeline**. A conversation without a title shows something you said instead of “Conversation”. Opening an activity no longer repeats its title and time.
- **Ask** now quotes a conversation one speaker per line, and shows each quote once.
- AI tools searching your history, and phones loading the timeline from this Mac, wait less for an **answer**.
- Fixed an endless spinner when you opened a second **record** from a link while one was already open.

### 0.28.0 (2026-12-17)

- **AI tools** that can run terminal commands, such as Claude Code, Codex and Antigravity, can now act in Tacit when you ask. They can list what you haven’t finished, mark a task as done, rename a project, organize today, pause recording or open yesterday’s meeting. For tools you already connected, start a new session after updating.
- **Deleting** stays with you. An AI tool can only open **Delete recent records** for you. If you paused recording yourself, only you can resume it. Everything a tool changes is listed under **Settings › Privacy › What AI has read**. If it marks the wrong task or picks the wrong project name, ask it to undo the change.
- Fixed a **security issue**. If you opened an AI tool in a project you don’t trust, files in that project could run code on your Mac through the Tacit connection. Updating fixes the tools you connected in Settings. If you added one by hand, such as Cursor, TRAE or VS Code, add it again from **Settings › AI › Other AI tools**.
- Fixed a rare problem where opening Tacit while it was organizing could leave it unable to save new **records** until it restarted.

### 0.27.0 (2026-12-17)

- If one audio input stops working, Tacit restarts that input and keeps the other one running. **Recording** stays paused after wake or relaunch if you paused it. Tacit also flags gaps when it can’t save audio.
- Open a **search result** in a long chat to see the matching message and the messages around it. You can expand the rest of the chat. If one source is unavailable, you can still read the other results and retry the missing part.
- **Timeline** titles and details better distinguish completed work from checks that are still pending. Conversations that happened at the same time are less likely to get mixed together. Tacit skips inherited messages in a new Claude Code branch after verifying that it already saved the originals.
- Update both devices to sync older **shared text** when the phone connects directly to your Mac. Grant **Manage shared records** in the device menu to let that phone edit, correct, highlight and delete shared records. Existing pairings keep their permissions. This grant does not include private records or device management.

### 0.26.1 (2026-12-15)

- **Settings › Sources › AI sessions** now lists all 16 tools together, each with its own icon and a separate row. Tools stay in the same order when you change a switch or scan for new sessions.

### 0.26.0 (2026-12-15)

- In **Settings › Sources › AI sessions**, you can now turn recording on or off for each of 16 tools and see when Tacit last saved a conversation from each one.
- Tacit now reads local chats from QwenWork, Doubao Work, TRAE, Cursor and VS Code Copilot Chat. All five start on. Doubao Work and TRAE may only have part of a conversation available locally. Tacit skips encrypted chats.
- Turning off a tool keeps earlier records. When you turn it back on, Tacit skips messages from the time it was off.
- Fixed missing WorkBuddy and CodeBuddy messages and some missing Copilot CLI prompts. After the update, Tacit checks local logs for missed messages from the past seven days. Gemini CLI startup instructions no longer appear as your questions.
- In Settings, free up space under **General**, import older records under **Sources**, and check the summary schedule and usage under **AI**. You can now send and accept invitations under **Devices**.

### 0.25.0 (2026-12-15)

- In conversations recorded on this Mac, a prominent play button now marks each available clip. Click the time to play or stop it.
- Open **Settings › AI** to connect Qwen Code, Kimi Code, CodeBuddy, Qoder CLI and DeepSeek Harness if they’re installed on this Mac.
- While Tacit writes a summary on this Mac, three lines appear one by one in the menu bar icon and disappear when it’s done.
- When Tacit is set to Chinese, the update window now shows download and installation progress in Chinese too.

### 0.24.0 (2026-12-14)

- Confirming **Delete this activity…** now closes the dialog at once, and the activity leaves the timeline, project pages and search while Tacit finishes in the background. If the deletion fails, the activity comes back with the reason. Deleting records also no longer stalls for several seconds while Tacit is organizing.
- On macOS 15 and earlier, the toolbar, the setup checklist and the menu bar panel now look as tidy as on macOS 26.
- A paired phone no longer waits several seconds for this Mac when it opens conversations.

### 0.23.0 (2026-12-14)

- Phones with Tacit 0.21.0 can now keep this Mac's originals, so a segment you have opened once stays readable when the phone is away from the Mac or offline. When the phone reaches this Mac on the same network, it also fills in the last 30 days in the background. Screen and browser records keep only the app, title and time on the phone.
- After you correct a record or take it out of organizing, the phone keeps showing that day instead of dropping it until the next update.
- Scrolling a busy day or a long transcript is smoother.
- Built-in source icons are redrawn without square backgrounds, and AI app icons read clearly in dark mode.

### 0.22.1 (2026-12-14)

- When the model service reports that it’s overloaded, Tacit pauses organizing for at least 15 minutes. If the service repeatedly times out, Tacit shows when it will try again.
- Choose **Organize now** to see why a request is waiting and when it will resume. If some drafts remain unfinished, Tacit shows how many it will retry in the next round.

### 0.22.0 (2026-12-14)

- Open a recording to see a short summary, expandable key points and the conversation by speaker. Click a timestamp with a play icon to hear the audio kept on this Mac. Tacit highlights the current passage and follows individual sentences when timing is available.
- Local transcription still defaults to **Fast**. Choose **Precise** (1.88 GB) or **High accuracy** (4.70 GB) for future recordings on this Mac. Each model downloads only after you confirm. The new modes can use familiar terms that match the sentence.
- Choose **Transcribe again** for a single conversation. Only unedited passages with retained audio and reliable timing are eligible. Your original transcript, manual edits and default model stay intact.
- The reading view keeps short answers such as “no”, breaks up long turns and removes obvious stutters. It can correct names when the conversation supports the spelling.
- In **Settings › AI**, search for a provider or model, authorize OpenRouter in your browser and test changes before applying them. Keys are now saved separately by API and address. If an old key was shared across addresses, you may need to enter it again.
- Check AI tool permissions and recent queries in Settings, or start setup for TRAE China and VS Code. WeChat and installed plugins are grouped under **Sources**. Existing plugins still work, but installing new ones from a folder is hidden for now.
- Type 0930 or 09:30 when adding a note. Sidebar rows take less space, and the filtered timeline makes it clear that **Organize all drafts** covers the whole day.

### 0.21.1 (2026-12-13)

- Selected rows have more space in the main sidebar and in Settings. Click the daily count below the recording controls to see what your AI tools read.
- Choose a language from the menu in **Settings › General**. The automatic backup row shows whether backups are on, when the last one finished or what went wrong. Text size and theme color no longer appear in Settings. Your existing choices are kept, and the **View** menu still resizes reading text.
- In **Settings › Advanced › Data management**, you can sync missing records, free up space, create and verify backups, import or export text records, and open the data folder.
- Expand a recording or AI session on the timeline to see who said what. When the activity and the recording share a title and time range, click the excerpt to open the full recording.

### 0.21.0 (2026-12-13)

- When you ask what to do next on a project, Tacit prompts your AI tool to check what you said before it asks you to repeat your goals. Project search can now find earlier decisions and take the tool back to your own words.
- After a project lookup, searches and timeline requests on the same MCP connection stay in that project even if the tool leaves out the folder. Ask explicitly for a review across projects when you need one.
- Tacit saves completed Codex and Claude Code exchanges on the next scan. After 10 quiet minutes, Tacit can assign the conversation to an existing task before the next summary. Smaller batches can use more model requests.
- Tacit skips Codex sessions marked as subtasks or automated approval reviews, including any still waiting to be sent. Previously saved originals stay in your history. Regular conversations are still recorded.
- When you ask if a delivery is complete, Ask can use the item name and batch number to find a receipt that arrived after a delay notice.

### 0.20.0 (2026-12-13)

- Delete part of a recording: open it, choose **Show original transcript**, select the lines, right-click and choose **Delete this part…**. The lines and their audio are deleted for good, and the rest keeps its times. Works for recordings made after this update.
- A sudden power loss no longer corrupts your history or loses records that were already saved.
- Without an AI model, **Is this your voice?** shows before the prompt to set up a model.

### 0.19.0 (2026-12-12)

- Change who said a line: right-click it in a recording's original text and choose **Change speaker**. Summaries, search and AI tools follow, and **Restore original speaker** undoes it.
- After you correct a record, Ask answers from the corrected text, also under a source or date filter. When it can't confirm an amount, it lists only the quotes that state one.
- Day overviews and timeline entries keep amounts and dates you settle or change.
- AI tool search marks hits on a version you later corrected. Searching for a single Chinese character is faster.

### 0.18.0 (2026-12-12)

- Screen text is kept for 48 hours. On upgrade, older screen text and its highlights are cleared; titles, apps, URLs and durations stay.
- Connected AI tools can no longer read private records. You can still find and read them in Tacit.
- Exclude apps or websites from future screen and browsing history in **Settings › Sources**. **Sources** also flags long gaps in AI conversations and WeChat falling back to screen reading.
- The timeline folds minor items, shows long stretches in one app or site, and opens **Week in review…** from the **…** menu. Matching Mac and phone recordings of one conversation are grouped.
- Ask keeps your filters for follow-ups, tells proposals from decisions, checks every matching record for counts and durations, and shows the related quotes when it can't verify a number.
- Citations open the exact passage. Long conversations without a summary jump in 10-minute steps. Sharing previews just the summary or first paragraph by default.

### 0.17.0 (2026-12-11)

- Ask from Search with ⌘↩ or press Return when there are no matches.
- On an empty day, jump to the nearest day with records or add a note. Use ↑/↓ to select an activity, Return or Space to expand it, and Esc to collapse it.
- The menu bar shows a waveform while recording. Updated source icons and setup prompts. Fixed stale results after deletion, secret masking and truncated English daily summaries.

### 0.16.0 (2026-12-11)

- Type a whole question in **Search** and click **Ask** (or press ⌘↩). The answer cites the records it came from, and **Ask a follow-up** keeps going.
- Conversations open in an easier-to-read version. A few words in another language are listened to again and replaced or folded away, while the original transcript stays as it was. You can name a speaker within one conversation, fix a line, and hover a passage to **Play this part**.
- When a timeline segment is a single recorded conversation, it now uses that conversation's own summary, so the timeline, menu bar and widget all say the same thing. The menu bar's **Now** shows today's latest timeline segment, and the panel no longer has a search box.
- The day overview is written after the day ends. **… › Organize now** organizes today's drafts right away. Right-click a draft segment to rewrite or delete it, rename or merge projects, and mark items done or dropped.
- Recordings can be transcribed by a cloud provider: in **Settings › Sources › Recording › Transcription**, choose Alibaba Cloud Model Studio, SiliconFlow or another OpenAI-compatible service. Only the speech clips are uploaded, and a clip falls back to the local model if the provider fails.
- Model settings include presets for DeepSeek, Alibaba Cloud Model Studio, Kimi, Zhipu, Volcano Engine Ark (Doubao), MiniMax, SiliconFlow, Tencent Hunyuan, Baidu Qianfan, StepFun and OpenRouter.
- In WeChat on your phone or Mac, select messages, choose Merge and Forward, then send them to Tacit through Other apps. Messages Tacit already read from the WeChat window are not saved twice. If a forwarded chat was filed under the wrong chat, choose **Wrong Chat…** on the record to separate it. A long message that screen text misreads a little is now saved once.
- Connecting Claude Code or Codex also installs six ready-made commands and a skill. Results returned to AI tools are shorter and can be limited to one project.
- **Settings › Advanced › Data › Export and import** saves every text record to a folder (one Markdown file per day plus `records.jsonl`) and can read such a folder back.
- Appearance, theme color and a new **Text size** setting are on **Settings › General**, and the View menu can zoom. The desktop widget follows your theme color.
- With the sidebar collapsed, the toolbar still has search, projects and the capture status.
- When loading, organizing or transcription fails, **Report** next to the error shows exactly what would be shared before you open GitHub or copy it.
- Large days, project pages and search open faster and no longer jump around. Records deleted while a sync stopped midway are now withdrawn.
- A phone running Tacit 0.14.0 for Android can copy this Mac's summary model and cloud transcription settings.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.16.0)

### 0.15.0 (2026-12-07)

- In a conversation summary, select a key point to jump to the words it came from; they are briefly highlighted. Short conversations get fewer key points and long ones up to seven.
- Summaries spell names the way your projects and earlier confirmed speakers are spelled, when the transcript supports it.
- Supported meeting apps are transcribed and saved even before you confirm your voice, and your own speech in such a meeting is shown as **Me** until then. Only system audio from the time the meeting app is using the microphone is saved.
- Outside meetings, Tacit skips microphone clips that sound like music or singing, including when you sing along. Talking over background music is still recorded. The music model downloads in the background after recording starts.
- Other people in a conversation are numbered **Speaker 1**, **Speaker 2** in the order they speak, and a voice that says only a few words stays **Others**. Once your voice is confirmed, Tacit keeps only your voice.
- When AI tools search your records and few exact matches turn up, Tacit adds a few close matches labelled as such. An empty result says whether nothing has been recorded yet or nothing matched.
- Claude Code and Codex sessions keep your messages and the assistant's final replies, without the progress notes in between.
- Past days show basic Timeline entries before they are summarized, and a paired phone receives recent past days too.
- Browser history keeps being read after you delete the newest visits, and many settings, empty pages and messages are worded more clearly.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.15.0)

### 0.14.1 (2026-12-05)

- Updating from inside Tacit no longer stops with **Update Error!**. This happened on some versions, for example when updating 0.13.0 to 0.14.0. Tacit 0.14.1 includes everything in 0.14.0.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.14.1)

### 0.14.0 (2026-12-05)

- When a Timeline entry that is still waiting (a hollow dot) is summarized while you're looking, ink fills the dot and the new title appears in place. A new or updated overview for the day is written out line by line.
- On a Mac whose records no AI tool has looked up yet, the first lookup adds a line at the top of the Timeline, such as **Claude Code read your records for the first time**, with what it searched for and how many records it read. **See what it read** opens **Privacy › What AI has read**. When you reopen the window, **N AI reads today** counts up from the number you saw last time.
- The welcome window for new users writes an ensō, and the setup checklist shows **All set** before it closes.
- Reading pages use larger text with more space between lines and no divider lines. An empty or loading page says one quiet sentence.
- Expanding a recording or an AI session on the Timeline lists its first six turns by speaker; **Read the whole conversation** or **Read the whole session** opens the rest. **Me** is marked in the accent color.
- The sidebar footer, the menu bar panel and the detailed Timeline line up on the same edges. While recording is paused, the sidebar and the menu bar panel show **Paused** with **Until 10:47** underneath; the old single line was cut off and stayed in English.
- When you open today's Timeline on a phone with Tacit 0.12.0, this Mac right away summarizes the entries that have been quiet for half an hour, as it already does when you open today on the Mac.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.14.0)

### 0.13.0 (2026-12-05)

- Tacit has a new icon, an ensō, and each row on the Timeline is easier to read.
- **Settings** is now six pages: **General**, **Sources**, **AI**, **Devices**, **Privacy** and **Advanced**. **General** shows whether **Automatic backup** is on, and **Privacy › What AI has read** lists what your AI tools looked up.
- The Timeline toolbar keeps only **‹ Today ›** and **…**. Use **…** to add a note (⌘N), open **All records for this day**, or show only some sources or devices; while that filter is on, the toolbar shows **Only: …** so you can clear it. Each activity also shows when it started and ended, and a note you add appears on its day right away.
- An open record shows **Copy** and **…**. Chats open with the messages around them, AI sessions read by speaker, AI replies keep their bold text, code and links, and Tacit keeps your place when you edit or switch pages.
- The menu bar panel has a search box: type and press Return to see the results in the main window. Search also remembers your recent searches, and **Marked quotes only** appears once you have marked something.
- New users can get started with one click, and choosing a model provider fills in its recommended model.
- If a model service's content review refuses part of your records, Tacit skips that part and keeps summarizing the rest, instead of telling you to check your model settings.
- Source status on the **Sources** page now follows the app's language, and VoiceOver can reach the menus that only show an icon.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.13.0)

### 0.12.0 (2026-12-04)

- **WeChat conversations** now records the chat you have open even when WeChat isn’t in front. It reads messages directly from WeChat and recognizes them from the screen only when it can’t. In busy chats, messages are no longer missed because the time label has scrolled out of view.
- On the Timeline, work you pause or step away from for less than 10 minutes stays in one entry. Group chats you don’t reply to no longer get entries of their own. You can still search them.
- Messages that AI tools send on their own, such as when they resume a session, no longer appear as your words.
- The controls above the Timeline now fit on one line. **Delete recent records** is in the **…** menu, and recordings you can still transcribe are at the bottom of the page.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.12.0)

### 0.11.0 (2026-12-04)

- On today’s timeline, **Delete recent records** removes the last 15, 60 or 180 minutes from every device. You see the exact period and number of records before confirming.
- Expand an activity to exclude it from summaries. The original records stay readable, and summaries that used them are removed.
- Select text in a public record to mark it, then find it later through search.
- **Settings › Maintenance › Encrypted incremental backup** saves a restore point to a folder you choose, about once a day. When you set up a new computer, Tacit asks whether to start fresh or restore from a backup. Back up the recovery key and original audio separately.
- **Settings › Maintenance › Diagnostics › Report a problem** shows which recording switches and permissions each device had at a time you choose.
- On Macs without Apple’s developer tools, Tacit no longer triggers the system prompt to install them.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.11.0)

### 0.10.0 (2026-12-03)

- On days with activity from several devices, you can filter the timeline by device.
- When you change time zones, activities near midnight appear on the local date they started. The day’s overview follows those activities, and corrections still apply to the original entry.
- Select clips from a saved recording to transcribe them locally with Whisper. The first use downloads a model of about 574 MB.
- Use **Settings › Maintenance › Full data backup** on the computer that stores your history to back up encrypted text records and summarization settings. Keep original audio and recovery keys separately.
- Your AI tools can look up records by date, source or device without a keyword, and cite the passage they read from a specific version.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.10.0)

### 0.9.1 (2026-12-02)

- In Settings, use Tab or Shift+Tab to move past a help button. Press Esc once to close the help and keep keyboard focus on the button.
- Pinned help follows light and dark appearance and closes when its button moves out of view.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.9.1)

### 0.9.0 (2026-12-02)

- Settings now opens in the sidebar. Choose a light or dark appearance and an accent color in General. When you leave Settings, you return to the record or search you were reading.
- Devices & Connections brings together device permissions, Tailscale direct connections and the encrypted relay mailbox. The AI Tools page lists session recording separately from tools that can query your history.
- The timeline keeps gaps between activities and shows the recorded app name when a native icon is unavailable. Search by date and source even if you can't remember a keyword. Open the original to copy a quote with its source and time.
- Add WeChat or a local file plugin from Data Sources. For files, review the requested paths before installation and turn the plugin on when you're ready.
- Listen to a missed recording on the Mac that captured it and select clips to transcribe. In Maintenance, you can check whether a text backup opens with your key and see how much local space you can free.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.9.0)

### 0.8.0 (2026-12-01)

- Tacit keeps WeChat messages on the correct day when a timestamp says “Yesterday” and waits for a readable date when the day is unclear. It also checks group names against the selected chat and can pick up short replies you send.
- Tacit can restart its background service if macOS previously disabled it. Quitting during a recording no longer waits indefinitely for the microphone or transcription worker.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.8.0)

## Android

### 1.4.0 (2027-01-02)

- **Keep one phone recording.** Before the audio expires, choose **Keep just this recording** in the conversation. The whole recording stays on this phone through expiry and routine space cleanup.
- **Decide whether to keep an interview before it starts.** With daily recording on, get everyone’s permission, tap **Start interview** and choose **Keep this audio indefinitely on this phone**. Interviews last up to 60 minutes and end if interrupted. Retention for everyday recordings, calls and meetings stays the same.
- **Save a phone backup to your own drive.** In **Settings › Cloud backup**, tap **Save encrypted backup file**. Store the file’s recovery key separately, then choose a drive or save the file on your phone. On a new phone, tap **Restore from file** and use the matching key.
- **Share a backup drive with your computer.** Syncing text alone leaves phone audio out of the backup. Allow the phone to join on the main computer, then join from **Settings › Cloud backup** on the phone. The phone encrypts its backup before sending it over a direct connection. Save the key separately and check the upload in your computer’s drive app.
- **Replay one line on the original phone.** After joining the computer’s drive backup, enable **Long-term storage** and complete a backup. When local audio is gone, **Play from archive** works over a direct connection to the main computer if Tacit can verify the line’s position. For direct S3 or WebDAV backups, choose **Play from backup**. If the connection drops, retry beside the same line.

### 1.3.0 (2027-01-02)

- **Pick up where you left off.** Open a conversation and go back to the timeline. The same entry stays in place, even if you jumped to it with the time ruler.
- **Open the timeline one day at a time.** Tacit loads the text for the selected day first, so there’s less to read into memory before the first entries appear.
- **Find a line in a long conversation.** Tap **Previous match** or **Next match** to move between results. Go past the last match to return to the first.
- **Remember a familiar voice.** Press and hold a speaker’s words and choose **Who is this…**. With their consent, select **Remember this voice on this phone**. Next time, Tacit can suggest a name for you to confirm. Entering a name alone doesn’t save a voiceprint.
- **Review saved voices.** In **Settings › Saved voices**, rename or forget a sample, or play it while the audio is available. Voiceprints are encrypted on this phone and excluded from sync and backups. They remain available for matching after the audio expires, until you forget them or delete the source record.

### 1.2.0 (2027-01-01)

- Share images, audio and video to Tacit from your gallery, voice recorder or file manager, or pick files in Tacit. Search for text on screen or a phrase you heard, then tap a timestamp to play the matching part.
- Tacit keeps an encrypted copy of each imported file on this device. Clearing recordings leaves that copy in place. Backups and sync don’t include the original media, so keep your source files.
- In **Settings › Free up space**, expand the storage total to see how much space recordings, imported files and models use. Removing an unused transcription model keeps your recordings, text and any model that’s selected or in use.
- On narrow screens with large text, the confirmation button now shows the full sentence count when you delete part of a conversation.

### 1.1.0 (2026-12-30)

- A bolder start time lines up with each timeline entry. With larger text, the time moves above the entry. The strip at the top shows when you had activity during the day.
- For a quiet reply, open **Untranscribed recordings** and check the time down to the second. Play the clip, then tap **Transcribe on device** to process just that clip. The transcript labels the voice **Unidentified speaker**.
- This extra check applies to new daily recordings. Tacit can keep a quiet reply together even when it spans two audio files. Its audio follows your retention and encrypted backup settings. Earlier recordings, calls and meetings keep their existing rules.
- Playback and deletion are on opposite sides of the list. The confirmation dialog shows the time of the clip you are about to delete.

### 1.0.1 (2026-12-28)

- The status bar and notifications now use Tacit’s sound ring for recording, call reminders and pairing.
- Start times stand out on the timeline. If the full time range won’t fit on one line, the end time moves to the next. Both times stay readable with larger text and a 12-hour clock.
- The arrows stay in place as you move between today and earlier days.

### 1.0.0 (2026-12-28)

- Look for the new sound ring on your home screen. The timeline, conversation reader, share preview and settings make better use of small screens and larger text sizes.
- If an untranscribed recording grows while the delete prompt is open, deletion stops. You can compare the old and new durations and go back to review the recording.
- If cleanup is interrupted, retry it from today’s timeline. Removing audio alone keeps the transcript. New backups that could include the pending audio wait until cleanup finishes.
- Your phone can save new recordings while earlier ones are still being transcribed. The transcription queue no longer stalls after a failed cleanup or retry.

### 0.32.0 (2026-12-26)

- The timeline uses softer colors and shows when you have recordings. Search highlights matching words and tells you when some history has yet to sync to your phone.
- Long conversations stay intact during sync. If your computer runs an older version that cannot receive one, the conversation stays queued on your phone.
- On Android 14 and later, Tacit tries to reconnect internet call and meeting recording after an update if you had it enabled. Daily recording must be running and wireless debugging available. If you turned the feature off, it stays off.
- When you shorten audio retention, the preview includes recordings still being recovered. If you retry a failed deletion of recent recordings, Tacit keeps the start time you confirmed.
- Lossless compression saves space on recordings and supported offline models. Models may take longer to load the first time. Before downgrading, stop recording and playback, then open Settings › Original audio retention › Restore for older versions and wait for Restored.

### 0.31.0 (2026-12-22)

- Stopping recording now releases the microphone even if Tacit can’t save the setting. If it can’t save the backup stop marker either, you’ll see a warning that recording may resume after a restart.
- After a cloud restore, passages you withdrew stay out of summaries. Edits rejected because of a version conflict and later edits based on them stay as drafts on the phone.
- Before switching phones, update both phones to 0.31.0 or later and make a new backup on the old phone. Older apps can’t read the new backups. You can still restore older backups, but any status they never saved can’t be recovered.
- If deleting a record retires the previous restore point and the next backup fails, Tacit tells you there’s no backup to restore. Make a new backup on the original phone before switching devices.

### 0.30.0 (2026-12-22)

- Choose Cloudflare R2, Backblaze B2, InfiniCLOUD or Jianguoyun when backing up or restoring data. You can still enter a custom S3 or WebDAV address.
- Estimate the size of your first backup, then see how much space your backups use and how much the next one may add. Tacit warns you when estimated usage approaches your provider’s free storage or monthly upload allowance.
- Choose how many backups to keep and preview how much space you can free up. Tacit keeps the latest 3 by default. Confirming cleanup permanently deletes content found only in the backups you remove. Local originals stay intact.

### 0.29.1 (2026-12-22)

- When you set up cloud backup or tap “Back up now”, Tacit encrypts and uploads text and saved recordings together, including private text and recordings of private conversations. Voiceprints stay on the phone.
- Upgrading keeps your existing backup selection. After a successful manual backup, daily backups include the same content. This may increase data use and cloud storage costs.

### 0.29.0 (2026-12-21)

- In Settings › Cloud backup, back up encrypted text directly to your own S3 or WebDAV storage. Private text and recordings are separate options. Recordings can include private conversations.
- Keep your phone recovery key separately. On a new phone, restore missing text and sync eligible records to paired computers. You can also save an unencrypted ZIP file of WAV recordings.
- Other authorized admin computers can search new, shareable Android transcripts even when the main computer is off. Undelivered copies are end-to-end encrypted and kept for up to 7 days.
- Official Tacit Sync turns on by default after the first phone or computer pairing. Legacy mailboxes switch over without changing pairings or permissions. If you turned the relay off or chose self-hosted Tacit Sync, that choice stays in place.
- The phone timeline groups consecutive follow-up questions in the same AI conversation. Expand the group to read each one.

### 0.28.2 (2026-12-21)

- If you chat past midnight, Simple view keeps the whole conversation on the day it started. A link on the next day takes you back to it.
- The timeline groups segments from the same AI thread when they’re no more than 30 minutes apart. You see the latest progress first. Expand the group to read each segment in order.
- The timeline now sorts by the most recent activity. Time spent waiting for a reply doesn’t move an item up the list. Previews take up at most two lines.

### 0.28.1 (2026-12-20)

- If the phone falls too far behind saving audio, Tacit keeps the clips already in the queue and pauses recording to avoid running out of memory. The home screen and notification tell you when this happens. Audio during the pause is lost. Everyday recording resumes when space is available if recording is still enabled and permitted. An interrupted call cannot resume recording automatically.
- Fixed a case where transcription could miss the start of a word at the boundary between recording files.
- If memory runs low during a second transcription pass, Tacit releases the speech model and keeps the first transcript.

### 0.28.0 (2026-12-18)

- **Phone sync now requires Mac 0.30.0.** With an older computer, including Windows 0.4.1, sync pauses. The phone keeps recording locally. Once the Mac and phone are both up to date, pending records sync without pairing again.
- Opening a local conversation takes you back to the right recording. Times in the transcript and the correction screen now agree.

### 0.27.2 (2026-12-18)

- While your computer is asleep or out of reach, **Recent operations** shows that the phone is waiting for it, instead of adding “Sync failed” with a report button every 15 minutes. Real sync errors are still listed and can be reported.

### 0.27.1 (2026-12-18)

- **What you say** no longer shows up twice. When your computer also recorded the conversation, the phone no longer adds a faint row of your words next to it.
- **Disconnecting** from the computer now sends your recent deletions first. If they can’t reach the computer, Tacit asks before disconnecting, because what you deleted would stay on the computer.
- After you pair with the same computer again, **deleting** earlier recordings on the phone also removes them from the computer. The computer needs Mac 0.29.1.

### 0.27.0 (2026-12-17)

- **What you say** now shows up first. While Tacit is open, your own words appear faintly in the timeline a few seconds after you finish, even if you only said one sentence. They stay on this phone, search and AI tools can’t see them, and they’re removed when the original audio expires. Tap them to transcribe the whole conversation. Once you’ve spoken for 20 seconds, that happens automatically. Now and then, someone else’s voice may be mistaken for yours.
- **Conversations** turn into text sooner. When you stop talking, Tacit starts right away instead of waiting for the next 30 seconds of recording.
- **Ask** now quotes a conversation one speaker per line, and the answer is still there when you come back from a source.
- A conversation without a title shows something you said instead of “Conversation”. After you update Tacit on your Mac, very short recordings in a row fold into one line in the **timeline**.
- Before you **delete** a shared record, the dialog shows the words you’re about to remove. If you scan an invite meant for a computer, Tacit now says so instead of calling it expired.

### 0.26.2 (2026-12-17)

- If Android closes Tacit or replaces the app during everyday recording, reopening Tacit can recover the **unfinished recording** up to the last encrypted save. The last moments may still be missing. Clearing original audio from the Mac also clears matching audio waiting to be saved on the phone.
- After an update or restart, Tacit checks the calling apps you approved and restores your **recording preference**. Recording stays off if you turned it off. You can see gaps and clips still waiting for transcription.
- **Offline search** now includes shared text saved on your phone. Update both devices to sync recent text first and older records over a direct connection to your Mac. After an interruption, sync resumes from the last saved page. This excludes original audio, private records, screen text and web page bodies.
- Grant **Manage shared records** on your Mac to edit, correct, highlight and delete shared records from your phone. Existing pairings keep their permissions. If someone edited the record elsewhere, you can compare both versions before deciding what to do.
- **Sync** skips repeat requests for phone records already on the device. A completed sync cancels the need to retry. After an interruption, a previous speaker rename or audio cleanup can no longer count as confirmation of a different one.

### 0.25.0 (2026-12-16)

- On Android 14 and later, you can turn on **Auto-record calls and meetings** in Settings. Tacit tries to record both sides in supported apps such as WeChat and DingTalk. Each call or meeting is saved separately and encrypted on your phone. Results vary by device and app. Carrier calls are excluded.
- The switch is off by default. The first time you turn it on, Tacit guides you through pairing on trusted Wi-Fi. Pairing grants Tacit broad debugging access on this phone. Once Tacit confirms automatic recording is on, you can disconnect from Wi-Fi.
- If automatic recording stops unexpectedly, tap the alert to return to the switch and turn it back on for future calls.

### 0.24.0 (2026-12-15)

- Recording, transcription, summaries and background activity now sit together in Settings. If something needs attention, the notice appears beside the setting.
- Audio retention, storage cleanup, import and export, and recent activity are grouped together. The option to delete recent recordings sits separately at the bottom of Settings.
- Tap **Appearance** to choose light mode, dark mode or the system setting. Your current accent color stays in place, but you can no longer change it.
- **Software update** now shows the installed version below the heading so you can compare it with the available update.
- On a paired phone, the timeline now identifies conversations from QwenWork, Doubao Work, TRAE, Cursor and VS Code Copilot Chat recorded on your Mac.

### 0.23.0 (2026-12-15)

- As on Mac, recording details now start with a short summary. Expand it to see the full text and any key points, then switch between **Conversation** and **Transcript** below.
- Speaker names, times and play buttons sit above the text, leaving the full width for each paragraph. When audio is still available on this phone, tap play to listen or choose **Listen by line** to hear individual sentences in a merged paragraph.
- Conversations that cross midnight still appear on the day they started. If the next day’s timeline groups part of the conversation with records from another device, tap **Conversation on this phone** to open the whole conversation.

### 0.22.0 (2026-12-14)

- At home, syncing with the computer starts about 2 seconds sooner. On mobile data alone, the phone no longer tries home network addresses first, which saved about 7 seconds of waiting before it reached the computer.
- With Tacit 0.24.0 on the computer, opening conversations no longer waits several seconds.

### 0.21.0 (2026-12-14)

- The timeline opens about as soon as you launch Tacit, instead of waiting several seconds for recordings to load. Phone conversations open faster too.
- Computer segments you have opened stay readable when you are away from the Mac or offline. When the phone reaches the Mac on the same network, Tacit also fills in the last 30 days in the background. This needs Tacit 0.23.0 on the Mac; with an older Mac, originals are read on demand as before.
- The first launch after this update reorganizes the recording index once, which can take several seconds. After that, do not install 0.20.1 or earlier on this phone: an older version would lose the recording audio (transcripts stay).
- Built-in source icons are redrawn without square backgrounds, and AI app icons read clearly in dark mode.

### 0.20.1 (2026-12-14)

- When your phone summarizes conversations on its own, Tacit now pauses the queue if the model service is overloaded or times out repeatedly. **Settings › Advanced › Phone conversation summaries** shows why the queue paused and when it can resume. Tacit retries automatically.

### 0.20.0 (2026-12-14)

- **Settings › Advanced › Phone conversation summaries** now shows your current service and model first. Search by service or model name, pick a preset such as DeepSeek, Alibaba Cloud Model Studio or OpenRouter, or enter a custom OpenAI-compatible address.
- Tacit tests manual changes before saving them. If the test fails, your previous settings stay in place. Tacit won’t reuse your API key for a different service address or workspace.
- With Mac 0.22.1 or later, **Organize now** keeps showing progress even after two minutes. You can see when a paused request will resume and how many drafts still need another attempt.

### 0.19.1 (2026-12-14)

- Speech settings now show the size and download progress under the right model or hardware acceleration option. The progress bar and controls have room to wrap on small screens.
- You can leave the page while the **Precise** model downloads, even when you choose **Transcribe again** for a single recording. Return to check progress, cancel the download or retry after a failure.
- The timeline and Settings show the same app update download. If it finishes while you’re on another screen, tap **Install** when you’re ready.

### 0.19.0 (2026-12-14)

- Local transcription still defaults to **Fast**. Choose **Precise** for Mandarin and mixed Chinese and English. The 1.88 GB model downloads only after you confirm. It can use familiar terms that match the sentence. Changing modes does not reprocess old recordings.
- Choose **Transcribe again** on the phone that recorded the conversation. Precise updates only unedited passages with retained audio and reliable timing. Your original transcript, manual edits and default model stay intact.
- The reading view keeps short answers such as “no”, breaks up long turns and removes obvious stutters. It can correct names when the conversation supports the spelling.
- The timeline keeps the device filter visible and easier to clear, even with larger text. **Organize all drafts** still covers the whole day when you filter by device.

### 0.18.2 (2026-12-13)

- In a conversation, use the switch beside the heading to choose the readable transcript or the original. During playback, the current sentence stays highlighted until you stop or move to the next sentence.

### 0.18.1 (2026-12-13)

- When you ask if a delivery is complete, Ask can use the item name and batch number to find a later receipt even if the first result only mentions a delay. Your date, source and highlights filters still apply.

### 0.18.0 (2026-12-13)

- Delete part of a recording made on this phone: in **Show original transcript**, long-press the first line, choose **Delete this part…**, tap the last line and confirm. Needs Tacit 0.20.0 or later on the Mac, for recordings made after both are updated.
- Records saved on the phone are kept through a sudden power-off.

### 0.17.0 (2026-12-12)

- Change who said a line: long-press it in a transcript and choose **Change speaker…**. **Restore original speaker** undoes it.
- With a Mac on 0.17.0 or earlier, Ask no longer drops your date or source filter to get an answer.

### 0.16.0 (2026-12-12)

- The first recording asks for the microphone before notifications. After **That's me**, earlier conversations are transcribed in the background, and new clips are saved while older ones are processing.
- **Cancel** and **Save** stay above the keyboard while you edit a transcript or a name.
- Open **Week in review** from the calendar. Ask shows what it searched, uses the phone's time zone, tells proposals from decisions and shows the related quotes when it can't verify a number.
- Citations jump to the matching line. Long conversations without a summary jump in 10-minute steps. Sharing previews just the summary or first paragraph by default.

### 0.15.1 (2026-12-11)

- On an empty day, the link to yesterday now sits directly below the message.

### 0.15.0 (2026-12-11)

- Browse adjacent days and continue into yesterday at the bottom. Search includes computer timelines already on your phone. If nothing matches, you can ask across your records.
- Recording and connection settings are grouped together. Details show sources and a checkmark confirms copying. Fixed edited transcripts appearing deleted after relay sync and improved secret masking.

### 0.14.1 (2026-12-11)

- If recording was on when your phone restarts or Tacit updates, a **Recording stopped** notification appears. Tap it to keep recording. Android doesn't let apps turn the microphone back on by themselves.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.14.1)

### 0.14.0 (2026-12-11)

- Type a question in search and tap **Ask**. When the phone is connected to your computer, the answer comes from all the computer's records, just like on Mac. Otherwise it uses the phone's summary model and only this phone's conversations. Tap a number in the answer to open the line it came from.
- Conversations open in an easier-to-read version. A few words in another language are listened to again on the phone and replaced or folded away, while the original transcript stays as it was. You can name a speaker within one conversation, fix a line, and long-press a segment recorded on this phone to rewrite or delete it.
- Recordings can be transcribed by a cloud provider: in **Settings › Advanced › Speech transcription › Transcription**, choose Alibaba Cloud Model Studio, SiliconFlow or another OpenAI-compatible service. Only the speech clips are uploaded, and a clip falls back to the phone's model if the provider fails.
- After pairing with a Mac running Tacit 0.16.0, the phone asks once whether to use the computer's summary model and cloud transcription settings, API keys included. You can also tap **Use computer settings** later. Each device keeps its own settings afterwards.
- The phone's summary model settings include presets for DeepSeek, Alibaba Cloud Model Studio, Kimi, Zhipu, Volcano Engine Ark (Doubao), MiniMax, SiliconFlow, Tencent Hunyuan, Baidu Qianfan, StepFun and OpenRouter.
- In WeChat, select messages, choose Merge and Forward, then Forward to other apps, and pick **Tacit** to save the chat. This needs the phone to be connected to your computer.
- **Settings › Advanced › Export and import** saves this phone's text records to a ZIP file and can import it again.
- When you can view the computer's timeline, **Organize now** next to today's unorganized segments organizes them right away.
- Appearance and theme color are shown directly in **Settings › Advanced**.
- If reading the microphone fails, for example while another app is recording, Tacit reopens it and keeps recording instead of stopping.
- The timeline no longer keeps loading on phones with thousands of recordings, and the app starts faster. When something fails, **Report** shows what would be shared before you send it.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.14.0)

### 0.13.0 (2026-12-07)

- Search the conversations saved on this phone from the button beside **Settings**. Opening a result takes you to the matching words. **Copy** and **Share** give the readable text with its title, summary and speakers.
- In a conversation summary, tap a key point to jump to the words it came from. With Tacit 0.15.0 on the computer, long conversations can have up to seven key points, and summaries written on the phone spell names the way the computer knows them.
- A sentence spoken across the 30-second boundary between two recording files is recognized as one sentence, instead of losing the part at the boundary.
- If Tacit crashes while recording, Android starts recording again by itself about a second later.
- The home screen can download the speech models, and explains how long to talk before Tacit asks whether a voice is yours.
- **Untranscribed recordings** shows each recording's reason, and a recording whose transcription failed can be retried.
- After disconnecting from the computer, the phone keeps recognizing your voice and keeps the computer's audio retention. Shortening the retention asks first when it would delete original audio.
- Tacit keeps only your voice and opens faster, because it no longer stores a voiceprint for every sentence.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.13.0)

### 0.12.0 (2026-12-05)

- When a Timeline entry that is still waiting is summarized while you're looking, ink fills its dot. A new or updated overview for the day is written out line by line.
- Opening today's Timeline asks your computer to summarize the entries that have been quiet for half an hour right away, instead of at the next round on the hour. The computer needs Tacit 0.14.0.
- Pairing with a computer writes an ensō, then shows **Connected** and the computer's name.
- Reading pages use larger text with more space between lines and no divider lines, and **Me** is marked in the accent color.
- In **Settings**, group labels and notes line up with the text in the rows.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.12.0)

### 0.11.0 (2026-12-05)

- Tacit has a new icon, an ensō, and each entry on the Timeline is easier to read.
- **Settings** now starts with five rows: **Recording**, **Delete recent recordings**, **Connected computer**, **Audio retention** and **Advanced**. **Speech transcription**, **Phone conversation summaries**, **Background operation**, **Appearance** and **Free up space** moved to **Advanced**, and any of them that needs attention also shows on the first page.
- Chats and AI sessions open in place, and you come back to where you were. AI replies keep their bold text, code and links, and a corrected record shows the corrected text.
- Each activity on the Timeline shows when it started and ended.
- If the model service's content review refuses a conversation, **Phone conversation summaries** skips that conversation and keeps summarizing the rest, instead of reporting a settings problem.
- Disconnecting from the computer on the phone now also removes the phone from the computer's device list. The computer needs Tacit 0.13.0.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.11.0)

### 0.10.1 (2026-12-04)

- **Untranscribed recordings** no longer lists clips of noise that Tacit has already checked.
- **Settings › Free up space** can now delete the audio of a transcribed conversation even when some of its clips were only noise. The transcript is kept.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.10.1)

### 0.10.0 (2026-12-04)

- **Settings › Delete recent recordings** permanently removes the last 15, 60 or 180 minutes of this phone’s recordings and transcripts, including the part being recorded now. The connected computer deletes its copy at the next sync.
- At the end of a phone conversation, choose **Exclude from summaries** to keep the transcript out of future summaries.
- When recording is off, Tacit reminds you to tell people before recording in-person conversations.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.10.0)

### 0.9.0 (2026-12-03)

- On days with activity from several devices, choose a device on the timeline to see its activities.
- When your phone and computer use different time zones, the timeline groups activities and recordings by the date they started on your phone’s clock. The day’s overview follows the activities shown.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.9.0)

### 0.8.0 (2026-12-02)

- Connect your phone to Tacit on Mac or Windows from Settings. You can read the Tailscale and relay mailbox instructions before pairing. After pairing, the connection page shows the computer's name, mailbox status and last successful sync.
- Tap a line in a transcript to hear the original on the phone that recorded it, when the matching audio is still available.
- Choose the app's appearance and accent color in Settings. Free Up Space shows how much space the timeline cache and transcribed audio each use, so you can choose what to clear.
- When you switch computers, the pairing screen explains which earlier transcripts can be sent. Recordings stay on the phone, and edits to an earlier transcript go back to the computer that holds it.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.8.0)

## Windows

### 1.4.0 (2027-01-02)

- **Save a sentence from your screen.** In your local library, choose **Select a quote › Save excerpt** and check the text and source. After the screen text expires in 48 hours, you can still find the excerpt in **Search › Excerpts**. Deleting the source or making it private removes the excerpt too.
- **Add a decision to a conversation.** Select a passage in the transcript and choose **Quote in a note**. You can revisit the wording you quoted. Removing the quote keeps what you wrote. Excerpts and quote links stay in the local library and its encrypted backups, out of reach of paired devices and AI tools.
- **Keep one recording.** Before the audio expires, choose **Keep this recording** on the computer that recorded it. Check the start and end times. The entire recording is protected from expiry and routine space cleanup. Other recordings keep their usual schedules.
- **Back up to your own drive.** Open **Settings › General › Automatic backup › Cloud drive…** and select a synced folder from Google Drive or another provider. If your Baidu Netdisk or Aliyun Drive client has no synced folder, save an encrypted file and upload it manually. Check the upload in your drive app.
- **Replay a line after local audio expires.** Turn on **Long-term storage** under **Automatic backup** and complete a backup first. In the original computer’s local library, choose **Play from archive** when Tacit can verify the line’s position. For audio recorded on another device, join the backup and enable long-term storage on that device. Keep each device’s recovery key separate from the backup.

### 1.3.0 (2027-01-02)

- **Play clips back to back.** Fixed a crash that could occur when you started a second audio preview on Windows.
- **Get a name suggestion from a familiar voice.** With the speaker’s consent, select **Remember this voice on this computer** when naming them. Next time you name a speaker, Tacit can suggest a match for you to confirm. Entering a name alone doesn’t save a voiceprint.
- **Review saved voices.** In **Settings › Privacy › Saved voices**, rename or forget a sample, or play it while the audio is available. Voiceprints are encrypted on this computer and excluded from sync and backups. They remain available for matching after the audio expires, until you forget them or delete the source record.
- **Keep the original in view.** You can scroll a long overview separately at larger text sizes. The sidebar, date controls and source icons follow the Mac layout. Window controls stay in the top right.
- **Look up records from another computer.** Open **Settings › AI › MCP server URL** on the computer that holds your records. Connect an AI tool on another device over Tailscale or SSH. It gets read-only access to non-private records. You can revoke its key at any time.

### 1.2.0 (2027-01-01)

- The reader, settings and tray panel now run without WebView2. You need Windows 10 version 1809 or later, or Windows 11 (x64). Your records and pairings carry over. Appearance, text size and sidebar preferences start at their defaults.
- With the local background service running, use `tacit import` or the `history_import` MCP tool to import images, audio and video. Search for text in an image or words in a recording. The Windows app doesn’t yet offer a picker or drag and drop for these files.
- Tacit keeps an encrypted copy of each imported file on this device. Clearing recordings leaves that copy in place. Backups and sync don’t include the original media, so keep your source files.
- In **Settings › General › Free up space on this computer**, expand the storage total to see how much space recordings, imported files and models use. You can remove an unused transcription model, keep your recordings and text, and download the model again later.
- **Back up now** and daily backups keep your existing selection. If you’ve only backed up text, check **Settings › General › Automatic backup** before clearing local files. You can add recordings or screenshots there.
- Tacit uses lossless compression when it saves space on new window screenshots. Existing screenshots and retention periods stay the same. Tacit can clear temporary files left by interrupted model downloads or compression after an hour of inactivity.

### 1.1.0 (2026-12-30)

- In **Settings › Sources**, search by app or activity. Select an AI tool to see when Tacit last saved a message, search its conversations or import the past seven days from that tool alone. Import starts only when you choose it.
- Search handles common Chinese terms more efficiently in long histories. When you ask about an earlier decision, Tacit checks more of the original messages before choosing which lines to cite.
- If a direct sync loses its reply, Windows can ask for the same page through the encrypted relay without resending an edit.
- If you change a paired phone’s management permissions while it syncs, it keeps the offline history it still has permission to view.
- Recording keeps the microphone’s audio continuous across processing batches. When the input disconnects, Tacit passes on the samples it has already received.

### 1.0.1 (2026-12-28)

- The taskbar tray now shows Tacit’s sound ring while recording, paused, summarizing or waiting for your attention.
- In **Settings › General › Appearance**, the three previews now show a centered timeline without the empty strip on the left.

### 1.0.0 (2026-12-28)

- The new sound ring appears in the installer and the app. The timeline, conversation reader and settings now share a consistent look in light and dark mode. The current sentence stands out during playback.
- In a narrow window, opening a record brings its details into view. Press Escape to return to the row you were reading. Expanding a search result keeps matches highlighted on both sides of a conversation.
- When restoring on first launch, you can retry a startup failure without losing the backup you picked or starting recording.
- If an update is interrupted while replacing the background service, the installer can put the previous files back. Retrying an interrupted cloud backup also checks what was already saved.
- Audio files without a complete recording entry now count as incomplete in backups. Tacit keeps the files on this computer.

### 0.11.0 (2026-12-26)

- Open Decisions and evidence in a conversation to see what changed and which messages explain why. If a search comes up empty, try a shorter keyword without losing your date, source or project filters.
- The timeline uses softer colors and shows when you were active throughout the day. Search highlights matching words and warns you when it could only check some records.
- When Tacit rereads AI conversations, it skips deleted messages and those from periods when you paused recording. After you withdraw a correction, connected computers can show the previous version if it is still available to you.
- If transcription keeps failing, you can listen to the recording and retry the affected section before the audio expires.
- Before moving to a new computer, test a backup in a temporary library. Local checks include recordings and screenshots. Cloud checks verify the media list only, so they cannot confirm that each file is intact.
- Tacit keeps diagnostic details for routine background checks for 24 hours if they succeeded without issues and have no linked records. This also applies to older entries and reports that depend on them. Retention for recordings, transcripts and failed requests is unchanged.

### 0.10.5 (2026-12-25)

- A busy database while updating a past day no longer stops today's timeline from updating.
- Tacit retries missed activities separately and can summarize a day while a few entries are still pending. When the AI marks a request as unanswered but also cites a substantive reply, Tacit keeps the verified result.

### 0.10.4 (2026-12-24)

- Tacit uses fewer AI requests to update tasks and projects by reusing results when the underlying records and facts are unchanged.
- If a short project summary fails, Tacit can retry it without rewriting the detailed version, as long as nothing has changed.

### 0.10.3 (2026-12-23)

- Fixed a sync loop that could repeatedly clear and reload the timeline. If your timeline is stuck, it will repopulate as sync catches up after the update.

### 0.10.2 (2026-12-23)

- Meetings and other tasks now appear separately on the timeline, even when they overlap or belong to the same project. A substantial meeting can stay visible even if you only listened and no decision was made.
- After the first speech from a meeting is saved, the timeline shows whether Tacit is recording, waiting for transcription or retrying.
- As Tacit works through a backlog, it checks for newly finished meetings between recordings. After three meetings, an older everyday recording gets a turn.
- In fast local mode, Tacit can transcribe parts of a meeting while it is still in progress. It saves progress encrypted on this computer and publishes the transcript after the meeting ends.

### 0.10.1 (2026-12-22)

- When you resume capture or re-read history, Tacit skips AI messages and browser visits from newly saved pauses. If you see **Recording status not saved**, choose **Retry saving** before restarting. Otherwise, Tacit may import activity from that pause.
- Find a corrected transcript by the date and source of the original recording, even if you made the correction later. Search marks older versions and leaves the day’s overview out of results limited to a narrower time range.
- If image understanding slows down or waits to retry, Tacit keeps saving the screenshots you’ve allowed it to store locally. Summaries retry sooner after a model becomes available again.

### 0.10.0 (2026-12-22)

- Open Settings › AI › AI processing to choose models for all four tasks. Image understanding can use the same Codex account or API connection as your summaries, or a model of its own.
- Before sharing window screenshots, approve the selected model. Tacit checks it with a generated image first. Once it passes, image understanding runs automatically. Changing the model or service address requires fresh approval. If verification fails, your other tasks keep running.

### 0.9.0 (2026-12-22)

- In Settings › AI › Image understanding, choose a summary model and reuse its saved key. You can now use OpenAI-compatible endpoints, including custom URLs, or the Anthropic API. Existing MiniMax settings are preserved.
- After you confirm, Tacit sends a generated color chart first. It sends screenshots only if the model reads the chart correctly. If the connection becomes unavailable, uploads pause. Switching models or addresses requires your confirmation again.

### 0.8.0 (2026-12-22)

- Choose Cloudflare R2, Backblaze B2, InfiniCLOUD or Jianguoyun when backing up or restoring data. You can still enter a custom S3 or WebDAV address.
- Estimate the size of your first backup, then see how much space your backups use and how much the next one may add. Tacit warns you when estimated usage approaches your provider’s free storage or monthly upload allowance.
- Choose how many backups to keep and preview how much space you can free up. Tacit keeps the latest 3 by default. Confirming cleanup permanently deletes content found only in the backups you remove. Local originals stay intact.

### 0.7.1 (2026-12-22)

- When you set up automatic backup or click “Back up now”, Tacit backs up text, including private records, along with saved recordings and screenshots. Everything is encrypted. Existing schedules keep their previous selection until a manual backup succeeds. Including media may increase cloud storage costs.
- Manage screenshots in Settings › Sources › Screen and web. Choose how long to keep them, keep them indefinitely or clear local copies. The separate save switch is gone. Clearing screenshots leaves text records and existing backups intact.
- “Full data backup” is now “Database backup”. It saves text and summary settings for migration. Use automatic backup to include recordings and screenshots.
- If the first backup to a local folder is interrupted, the next automatic attempt still includes recordings and screenshots.

### 0.7.0 (2026-12-21)

- In Settings › General › Automatic backup, save encrypted history to a local folder or your own S3 or WebDAV storage. Text includes private records. Recordings and key screenshots are separate options. Upgrading preserves your selection.
- Keep the full key backup in a password manager. Copy it again after you first delete a conversation segment so a new computer can verify the deletion. Restore text to an empty library or save recordings and screenshots separately as unencrypted files.
- Other authorized admin computers can search new, shareable Android transcripts even when the main computer is off. Undelivered copies are end-to-end encrypted and kept for up to 7 days.
- Official Tacit Sync turns on by default after the first phone or computer pairing. Legacy mailboxes switch over without changing pairings or permissions. If you turned the relay off or chose self-hosted Tacit Sync, that choice stays in place.

### 0.6.0 (2026-12-21)

- Open a screenshot entry to see the foreground window again. New installations with a local hub keep selected images encrypted on this computer for 30 days. Upgrades keep your choice or ask before saving. Adjust retention or clear images in Settings › Data and maintenance.
- In Settings › AI, choose MiniMax-M3.1-Flash and confirm before any images are sent. Online descriptions are off by default. Once enabled, images can be sent even when local storage is off. Clearing images keeps searchable descriptions.
- The timeline groups consecutive follow-ups in the same AI session and shows the latest progress. Expand the group to read the original entries.

### 0.5.5 (2026-12-21)

- Searching a large offline history and opening records saved on this PC are faster. If nothing matches, Tacit tells you it searched only this PC. Reconnect and click **Retry** to search both activities and original records again.
- In narrow WeChat windows, Tacit could mistake a long message you sent for one you received. It now checks the bubble color when the positions overlap.
- Tacit now reads a stable browser history directly. If the browser is still writing or has pending changes, Tacit can use a temporary copy and removes it after reading.

### 0.5.4 (2026-12-21)

- In Simple view, a conversation that continues past midnight stays together on the day it started. Click **From yesterday** on the next day to read it there too.
- Segments from the same AI thread now share one row when they’re no more than 30 minutes apart. The row shows the latest progress. Expand it to read the segments in order and open their original records.
- The most recent activity comes first. Waiting for a reply doesn’t move an item up the list. Previews take up at most two lines, and folded minor items show just a count.
- When an AI tool opens an older search result, Tacit tells it if the text has since been corrected and how to read the correction.

### 0.5.3 (2026-12-20)

**Before upgrading from 0.4.0 or 0.4.1, back up your data and keys.** Save original recordings separately. Copy any older screen text you need to keep. Tacit now removes screen text from the database and search index 48 hours after each activity ends. This applies to existing records, too. App names, titles, URLs and durations remain available. Notes and transcripts are unaffected.

- Your Windows PC and Mac can share one timeline. Choose one computer to keep the shared history. The other computer keeps recording offline, lets you search non-private text saved locally and sends pending records when it reconnects.
- In Settings → Devices, an administrator can rename computers and phones. Both computers show the same name. System names, pairings and past records stay as they were.
- The window buttons now minimize, maximize, restore and close the window. Closing it leaves Tacit recording in the system tray. The timeline also picks up the Codex desktop icon when you have both the app and the command line tool installed.
- You can filter search results by project. If a record changes on another device, Tacit asks you to review it again before you edit or delete it.
- You can now restore a backup to an empty database that Tacit has already set up.

After upgrading, export a new key backup that includes your audio key. Avoid downgrading because older versions may be unable to read the new keys.

### 0.4.1 (2026-12-18)

- **Security update for AI tool connections.** When an AI tool starts Tacit in a project folder, Tacit now ignores that folder’s Bun settings, environment files and local Git executable. The update rewrites connections Tacit created. If you pasted a connection by hand, copy the new command from Tacit and replace the old one.

See [GitHub Releases](https://github.com/JinSooo/tacit/releases) for the Windows release history.
