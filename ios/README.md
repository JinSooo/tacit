# Tacit for iPhone · 0.3.0 (11)

[简体中文](README.zh-CN.md)

Record conversations, search and listen back on an iPhone running iOS 18 or later. Recording starts off. You can record offline from the start and transcribe offline after the first model download.

## First recording

Tacit downloads about 286 MB of speech models the first time it needs them. Recording can start immediately. If the phone is offline, Tacit keeps the audio in its encrypted queue. Once the models are ready, it processes the remaining audio under the usual voice, consent and retention rules. Reopen Tacit when connected to resume interrupted work. You can also tap **Retry download** on the timeline. A saved time confirms local storage only. Voice matching, transcription and search come later.

When upgrading from a version that bundled the models, iOS replaces the app bundle. The first use after that upgrade requires a download. Existing recordings and text stay on the phone. Later updates reuse verified models in app data.

1. Get everyone’s consent. Tap **Start recording** on the timeline and allow microphone access. **Waiting for audio** means no audio block has been saved yet. Check the input and the saved time under **Recording**. Tap **Stop** or **Stop recording** to turn off the microphone. If you see **Saving to iPhone**, the last part is still being written. If the phone runs out of space, free some space and tap **Retry saving**. Retrying after a manual stop leaves the microphone off.
2. For a short recording, wait for local processing to finish. Expand **Untranscribed recordings**, open the conversation and choose **Transcribe** → **Transcribe on this iPhone**. This covers only clips already saved at confirmation and may include other speakers.
3. When **Is this your voice?** appears, listen before tapping **Yes**. Tacit automatically transcribes a conversation once it recognizes 20 seconds of your speech in that conversation.
4. Search for a few words and tap the result to find the matching line. Play the line or use the play button at the top to listen in sequence. The bottom bar returns you to the current line. Recording pauses throughout playback. Disconnecting headphones stops playback. Tacit attempts to resume recording only if it was enabled and iOS allows it.

Tap the date above the timeline to open a calendar. Dots mark days with records. Tap the month to choose a date directly. The timeline lists the most recent activity first. The darker time on the left is the time of the entry. A lighter time below it marks the end. With larger text, the times move above the entry. For a recording that crosses midnight, each line in the transcript and the playback bar also show the date.

The ends of the time ruler show the span of the day’s records. Tap the ruler to jump to the nearest entry. Drag horizontally to preview a time, then lift your finger to go there. Short marks show where entries start. Orange shows only activity with known start and end times.

### When a word is hard to hear

If part of a conversation has no text, find the clip by time and tap play. The iPhone boosts quiet replies during playback without changing the recording or the system volume. Listen to the surrounding lines when checking names, numbers or a word like “not”. A noisy room can hide a short reply, and a tap can sound like a word.

When a short clip sounds like a steady motor or a two-tone signal, manual transcription may leave it without text. You can still play the original while it is available. A very faint voice under a louder tone may still be missed.

Choose **Transcribe remaining audio** → **Transcribe on this iPhone** to process the saved clips that still have no text. They may include other speakers. This confirmation does not cover anything recorded later.

Your iPhone checks for isolated replies near a tap or between other voices. Clips found only on this second pass do not count towards your 20 seconds of speech and never go to a cloud transcription service. Until you confirm, they stay on this iPhone and follow your audio retention setting. Once transcribed, your usual sync and backup settings apply.

### Before audio expires

The seven-day default also applies to untranscribed recordings. The iPhone timeline warns you a day before important recordings expire, including recordings saved from Apple Watch. With one-day retention, the warning appears six hours ahead. Expand a grouped warning to see each recording. Ambient phone recordings may only appear under **Untranscribed recordings**. Open one to see its deadline.

Open a recording and tap **Keep 7 more days**. Its currently playable, untranscribed clips stay on this iPhone for one more week from the earliest deadline. You can undo the extension before that deadline. It applies once and leaves existing transcripts, other recordings and later audio unchanged. If the phone hasn’t divided the audio into conversations yet, you can change retention for all recordings.

Extending retention does not back up or upload audio. After the original deadline you can still play the clips or transcribe them manually on this iPhone. Tacit stops using them for voice identification and automatic transcription. Saved text remains when the audio expires. Explicit deletions and cleanup requests from the computer still apply. If you select a longer global retention period, the later deadline applies.

## Record on Apple Watch

Install Tacit on a watch running watchOS 11 or later. With everyone’s consent, open the app on the watch and tap the dot in the centre of the ring. Tap the outlined square to cancel while Tacit gets ready. Once Tacit saves the first audio, the square fills in and the timer starts. Tap the filled square to stop. You can lower your wrist or leave the phone behind. To play an original still on the watch, tap the recordings icon below the ring. By default your paired iPhone receives and transcribes the audio. You can instead pair the watch directly with your own Mac or Windows PC.

### After an interruption

[Start recording in the foreground on the watch](https://developer.apple.com/forums/thread/750432). An arrow below the ring means Tacit is waiting for the microphone. Within 15 seconds of a brief interruption, Tacit can try to resume once if the app is in the foreground, the same input is available and watchOS allows it. Tap the outlined square to cancel. If the arrow moves into the centre, tap it to resume manually. If notifications are enabled, **Resume recording** on a current alert can also start the app. After you stop, revoke access or restart the watch, recording needs a new tap.

You choose how long to record. The watch cannot guarantee uninterrupted all-day recording. Allow about 115 MB per hour of audio, or 2.77 GB per day, plus room for temporary files and transfers. Low battery, low storage or excessive heat can end recording early.

### Send new recordings directly to your computer

Use a build of Tacit with Apple Watch support on both devices. The computer must store your history locally. You can leave your iPhone behind.

1. Connect both devices to the same private network. In **Settings → Devices** on your computer, add an Apple Watch. Leave the address visible.
2. While stopped, tap the computer below the ring on the watch. Enter the address exactly as shown, including the port if present. Allow local network access if asked.
3. Check both groups of four digits. Confirm on both screens only if they match. If the numbers differ, cancel and start over.

**After you stop**, keep Tacit open on the watch, with recording and playback idle. Tap the waveform to see each file. A connection problem pauses transfer. Open Tacit again on the same network to resume. If the computer has a new address, use **New address** to verify it. Disconnecting sends future recordings back to the paired iPhone. Old recordings stay bound to their original destination.

If you see an exclamation mark on the computer icon, tap it to check the connection. If the watch can’t read the pairing information, you can still record and listen. Clips recorded during this time stay on the watch and won’t sync after you repair the pairing. Pair again or confirm **Use iPhone** to send future recordings to that device.

**What goes to the computer.** Each file can contain up to 30 minutes, including pauses and other voices. If a voice profile is available, the computer may receive the encrypted audio before it knows who spoke. It compares voices locally and transcribes automatically only after recognizing 20 seconds of your speech in that file. Without a profile or with less than 20 seconds of audio, the watch asks before sending audio. If you see **Review before transcribing**, listen first. **Transcribe this clip** authorizes the entire selected file, including other speakers. It does not authorize adjacent files.

**What stays.** The computer processes the audio in memory, saves the text and never sends watch audio to a cloud transcription service or the relay. Existing sync and summary settings still apply to text. **Text on computer** means the original remains playable on your watch until it is cleared. Once the watch reconnects, the computer’s retention period and explicit audio cleanup apply to fully transcribed files. Files still waiting for a result stay on the watch. Deleting a watch original cannot recall audio already sent or remove saved text on the computer.

**Storage on the watch.** New recordings you start after choosing a computer use lossless compression on the watch. Quiet speech and pauses are preserved. Quiet surroundings usually save space. A noisy recording can take up as much space as uncompressed audio. Existing recordings and those bound for iPhone keep their original format. Recording continues even if your voice isn’t recognized.

### Switch to iPhone

While the watch is recording, open Tacit on your unlocked iPhone. When the devices can communicate live, look for **Watch recording** on the timeline and tap **Handoff**.

- **Switch to iPhone now**. Keep Tacit open on the unlocked iPhone. Once the phone saves audio, the watch checks that the same input is still recording before it stops. Wait for **Handoff active**. If you see **Recording on iPhone** or **Recording here** with a prompt to check the watch, the phone is recording and the watch may still be recording too. **Stop here** stops only the iPhone. Check the watch separately.
- **Allow auto handoff this time**. The phone can take over when the watch starts charging. After an interruption, the phone first gives the watch seven seconds to resume. Tap **Cancel** during that wait to prevent the switch. When either event happens, iPhone must already be unlocked, showing Tacit and able to reach the watch. Unlocking, reconnecting or reopening Tacit won’t trigger a switch. Neither will resuming a watch recording while the watch stays on its charger. Turn this off under **Handoff**, or **Options** while disconnected.
- **Record on both devices**. Stop each device separately. If enough speech overlaps and the match is unambiguous, the timeline groups the two recordings. Expand the entry to open or play either original. Both are kept independently.

When the timeline shows **Watch paused**, tap **Continue on iPhone**. If a status reply goes missing, the phone checks once more in the foreground without sending a second stop command. If the watch is still interrupted and the phone has saved its first audio, the phone can keep recording even if the final confirmation is lost. Check both devices if the timeline shows that both are recording or the watch status is unknown.

To switch back after a confirmed handoff, tap Record on the watch. The phone ends that handoff only after the watch saves new audio and the phone hears back about that recording. If you cancel while the watch is starting, the phone keeps recording. A recording you started separately on the iPhone stays independent. The timeline shows gaps under two minutes when it can link both endpoints to the same interruption. Device clocks can differ. A missing gap indicator does not prove continuous coverage.

**The microphone determines which settings apply.** Only the receiving iPhone or the computer you chose transcribes watch audio, using local models. For audio captured by the phone after a switch, your iPhone settings apply. If cloud transcription is enabled, eligible clips go to your selected service.

### Find recordings sent to iPhone

Long recordings save in 30-minute parts while the timer keeps running. The phone keeps each part available separately. When recordings line up and share enough matching speech, expand the timeline entry to see every source. A matching time alone is not enough. The 20-second threshold for recognizing your voice applies to each part. A manual transcription approval covers only the selected clips.

After you stop, a clock below the ring means the encrypted original is waiting on the watch. Tap the status icon to check pending recordings, retry delivery or delete a watch copy. A number indicates how many copies remain. If two icons appear, the left one explains a recording problem and the right one opens the list. If you see a crossed-out microphone or a lock in the centre, tap it for help.

An arrow pointing to a phone means the iPhone has taken over recording. Any number beside it counts copies still waiting on the watch. Open Tacit on the paired iPhone. A brief checkmark on the watch means the phone has confirmed saving the audio. All parts of one recording go to the same phone. Let the original phone receive them before switching phones. If the audio is too old, extend retention on the original phone and retry.

Find the recording by its original time on the iPhone. Before there’s a transcript, tap **Play** to listen. For several consecutive clips, **Play all** is available when every clip can be played. Listening grants no permission to transcribe. If the clips change or expire while you’re confirming a transcription, review the remaining audio and confirm again.

The watch checkmark confirms that the phone saved the audio. Clips without saved text stay out of iPhone backups. To keep them longer, open the recording on iPhone and follow [Before audio expires](#before-audio-expires). Once transcribed, the phone’s settings for text sync, backup and summaries apply. Earlier versions cannot identify a watch recording in a restored backup.

Deleting recent recordings on the iPhone covers files it has received, including those still waiting to be saved. Files already in transit may arrive later.

- **Already saved on the phone.** The watch automatically removes its copy on confirmation, even if you’ve since deleted the phone copy.
- **Partly or fully deleted before the phone saved it.** The watch keeps the original. To remove that copy too, tap the copies icon below the ring, check the time and delete the original on the watch.

When you clear audio across devices, the iPhone also checks watch files that arrived but have yet to enter the library. For an unprocessed recording that spans the cutoff, the phone keeps the samples after the cutoff. Expired audio cannot authorize transcription. Previously saved text remains available.

After a partial deletion, the phone checks whether it still recognizes 20 seconds of your speech before automatically transcribing more audio. Saved text outside the deletion stays available. You can delete a whole watch conversation on the phone. Deleting individual lines requires original capture information the watch does not produce.

## Import photos, audio or video

In Photos, Voice Memos or Files, select items and choose **Share → Tacit → Save**. The extension encrypts the files in a separate inbox on this iPhone. Open Tacit to move them into your library and start recognition. If space is low, free some space and reopen Tacit. A completed delivery stays in the inbox until the library acknowledges it. Keep the source files.

Tap **+** on the timeline to select photos and videos from Photos, or a mix of photos, audio and videos from Files. You can also press and hold a file in Files and choose **Open With → Tacit**. Review the selection and tap **Save**. You can add a title and description, change the date and time or mark the group private. The same options are available in the share extension. Each item saves separately, so a failed item leaves the others intact.

Expand a group on the timeline, or search by filename, title, description or recognized text. Tap a time beside speech or on-screen text to play from there. Tacit samples video frames and may miss brief text. Speech recognition uses only models already installed on this iPhone. You can save and play files while the models are missing, then tap **Retry recognition** in the item once the models are ready. Playback depends on the formats this iPhone can decode.

Tap **Link media** in a local conversation or an imported item. Select one or more existing imports, or add files from Photos or Files. Links follow the privacy setting of the current record. The same item can appear in multiple conversations and records with its original title and description. Use the menu beside a linked item to **Unlink and keep file**. Deleting a conversation also leaves the imported files intact.

Tacit encrypts copies, text and links on this iPhone. It leaves them out of sync, backups, text archives and recording expiry, and does not attribute the speech to you. Keep your source files. Private and non-private imports are deduplicated separately. Selecting identical content with the same privacy setting opens the existing record. Confirm **More → Delete import** to remove that copy, its text and all its links. This library skips the same file if you select it again with the same privacy setting. A copy with the other setting is unaffected.

## Find a WeChat message

In WeChat, select messages, merge and forward them, then share the ZIP with Tacit. You can also choose **Settings → WeChat history → Import**. Check the dates and speakers, identify yourself or select **None of these**, then tap **Save to Tacit**. Only the selected text is imported. Tacit skips image-only and video-only messages and does not read WeChat in the background.

Tap the new-message count to jump to the first addition. Search **WeChat history** by chat name, sender or wording. Tap a match to see the surrounding messages. WeChat’s export has no stable chat ID. Different sets of speakers can appear separately. Restored messages and older imports without a verified group remain individually searchable.

## Preview of 0.3.0

- The timeline warns you before untranscribed watch recordings saved on iPhone expire. Open a recording to keep it for 7 more days.
- iPhone checks for short replies masked by taps and keeps quiet onsets across processing boundaries.
- When watch recording is interrupted, tap **Continue on iPhone** in the timeline. The phone checks watch status once more if a reply goes missing.
- After an interruption, check the recording status and the time of the last saved sample. If iOS advises against automatic resumption or resets its media services, tap **Resume recording** when ready. Stopping recording keeps it off, even after reopening.
- If a write fails, keep Tacit open, free up space and tap **Retry saving**. A pending recording must finish saving before restoring a backup with audio.
- The timeline, conversation view and settings use clearer spacing, type and controls in light and dark mode.
- When you open a quoted conversation, timestamps and search matches stay with the corresponding speaker. You can return to the original wording from a desktop answer.

## Changes in 0.2.5

- If audio input cuts out just before you stop recording, the timeline now marks the gap from the last saved sample. It also marks the gap if storage filled up and you stopped after freeing space. Missing audio cannot be recovered.
- Expiry reminders move on to the next recording even when the phone is offline. They follow capture time, skip unreadable audio and reflect completed cleanup. Retention and transcription permissions stay the same.

## Changes in 0.2.4

The timeline points to important unfinished recordings before audio expires. It shows the earliest one a day ahead, or six hours ahead with one-day retention. Open the conversation to review it. For queued audio you can adjust retention. A reminder never extends retention or grants permission to transcribe or upload.

## Changes in 0.2.3

- Speech models download when first needed. The timeline and settings show the download size. An interrupted download keeps the manual retry action available even when the capture queue is empty.
- **Stop recording** remains available during startup, interruptions and recovery. The input monitor keeps running while you scroll and measures progress independently of changes to the system clock.
- New recordings use lossless compression when it saves space. Upgrading leaves existing clips in place. Avoid installing 0.2.2 over this build. It cannot read compressed clips directly. Export and verify an encrypted backup before changing versions. Backups exclude work still in the recording queue.
- Read **Settings → Privacy policy** offline for details of microphone access, model downloads, sync and external services.

## Changes in 0.2.2

- When a queued audio block cannot be read, Tacit keeps it, reports the problem and processes the readable blocks on either side separately. If a saved clip is missing, other sentences can still be transcribed. A time-range deletion or retention change that cannot be verified stops without claiming success.
- While automatic transcription waits to retry, open that conversation and choose **Transcribe → Transcribe on this iPhone** to try the saved audio locally now.
- If the app exits during shutdown after you switched recording off, reopening it closes the gap indicator and keeps recording off.

## Changes in 0.2.1

- Stopping a recording or changing the audio route now preserves the final samples held by the sample rate converter.
- If cloud transcription fails and the local model also fails to start, Tacit retries after one minute while the app can run. It checks permissions again and leaves the microphone off if you stopped recording.
- Importing a newer archive can add missing sentences to an earlier import without replacing your edits or pins. Conflicting records, privacy settings and known deletions prevent unsafe restores.

## Using Tacit

- Open a conversation to switch between the reading view and the transcript. Find a phrase, play continuously, or press and hold a line to correct its text, reassign the speaker or name a participant. Edits keep the original text. Review shared text before sending it. Press and hold a timeline entry to edit its local description or highlight it.
- Open **Settings → WeChat history** to review imports and [find a message in context](#find-a-wechat-message).
- **Settings → Connect computer** accepts a QR code or invitation link from Tacit on a Mac or Windows PC. Allow local network access for direct sync. A manual address and an encrypted relay are supported. The computer controls whether the phone can send only, view history or also manage shared records. With viewing access, browse days and weeks, filter by device, open originals, search and request organization. Pull to refresh when the computer is available. Clearing the viewing cache preserves pending shared edits. Revoking access or disconnecting removes the cached history and can discard unconfirmed edits.
- Computer search identifies results from an incomplete local copy, including searches with matches. Check the connection and search again after the missing history has synced.
- **Ask** can use phone conversations or a connected computer. Follow citations back to the original lines. Configure a compatible service in **Conversation summaries** for phone summaries and model answers. Original text, playback and local search work without a model account. **App health** shows microphone access, capture status, retry actions and a preview of diagnostic information.

## Where the data goes

Recording, cloud speech, pairing, backups and automatic summaries start off. Model downloads use public files and send no recordings or transcripts. Tacit verifies each file before use and excludes downloaded models from backups. New local speech clips use lossless compression when it saves space. Existing clips remain readable. Older builds may be unable to play newly compressed clips.

- Pairing or pairing again sends eligible past and future transcripts, imported WeChat text, supported corrections, speaker names and summaries to the chosen computer. Deletions propagate on sync. Recent recording and sync status and retry taps use fixed event codes and times for up to seven days. The computer can supply an initial voiceprint if the phone has no confirmed voice. Device sync leaves the audio on the iPhone. This build speaks the existing phone protocol and some computer versions may label it Android.
- **Transcription service** defaults to this iPhone. Choosing and enabling Alibaba Cloud Model Studio, SiliconFlow or an OpenAI-compatible service sends eligible audio to that provider. For reprocessing, check the selected conversation and destination. Edited lines are protected. The reading view can be reverted. Enabling summaries sends eligible text to the configured provider. You can review and test settings copied from your computer before enabling them.
- **Local text archive** exchanges unencrypted phone ZIPs with Android. They contain daily Markdown, JSON Lines, a manifest, original and corrected text, and imported WeChat messages. Private text is excluded unless selected. To restore a Tacit ZIP, choose **Verify and import archive** under **Local text archive**. The preview counts older Android usage records, notifications and notes that this iPhone skips. The original files stay intact. Eligible imported records sync to a connected computer.
- **Local encrypted backup** includes original and corrected text, private records and eligible audio. Opening **Local encrypted backup** checks the number of eligible text entries and audio clips and their combined size. A single file holds up to 64 MiB of text and decoded audio (80 MiB maximum file size). At 16 kHz, 16-bit mono, audio alone fills this in just under 35 minutes. If the recordings take the backup above that limit, choose **Save encrypted backup folder**. Tacit saves encrypted blocks in a new folder in Files. Allow free space for a temporary copy. The limit on text still applies. Keep the entire folder together and store your recovery key separately. Your selected file service may sync the backup.
- To check a backup before switching phones, choose **Verify and restore backup**, then select the file or the entire backup folder. Tacit verifies all included recordings before showing the preview. You can cancel without adding records. You can verify a backup while recording. Stop recording to restore a backup that includes audio. Recording can restart once the restore finishes. Restoring adds missing records and applies the current audio retention period. This iPhone remembers deletions from encrypted backups when you later import an older archive from another phone. Importing never removes an existing local copy.
- **Cloud backup** uses your WebDAV or S3-compatible storage, includes private records, imported text and eligible recordings, and can incur charges. After a successful backup, the next foreground visit at least 24 hours later triggers another attempt. Audio is encrypted in blocks. Restore text separately or save audio as an unencrypted WAV ZIP. Keep the iPhone recovery key separately. Credentials, pairing, voiceprints, unsaved speech and computer caches are outside these archives. The encrypted backup format and recovery key are specific to iPhone.
- Stopping backup or expiring local audio leaves older cloud files in place. Record deletion invalidates older restore points after the storage service acknowledges the change. An offline device, a saved export or a separate copy can still have old data. A restore cannot infer a deletion it has never seen. Keep a separate copy of anything irreplaceable.

## Build from the repository root

Use a Mac with Xcode, an iPhone simulator runtime, and the Tingting Mandarin system voice. The setup script verifies SHA-256 checksums, reuses local models when available and synthesizes test utterances. Downloads and test audio stay under the ignored `ios/.build` directory. Only the test target bundles the model files. Run `bun ios/speech-models.ts` after updating the shared speech catalog to regenerate the app's download manifest.

Install Bun and Rust 1.97 or later. Run `rustup target add aarch64-apple-ios aarch64-apple-ios-sim`. On an Intel Mac use `x86_64-apple-ios` for the simulator target. The setup script builds NSH for the device and simulator in `ios/.build/nsh`. Xcode bundles the same reader as Android as local bytecode. The first build needs the locked Cargo packages and the pinned NSH compiler. To check just the reader, run `bun scripts/mobile-ui.ts check`.

```sh
ios/prepare.sh
open ios/Tacit.xcodeproj
```

Select the Tacit scheme and an iPhone simulator. To run on your own devices, choose the same signing team for Tacit, Tacit Watch and TacitShare. In the project’s Build Settings, set `TACIT_IOS_BUNDLE_ID` to your existing iPhone bundle ID for Debug and Release. Use your own unique ID on first install. Leave each target’s `PRODUCT_BUNDLE_IDENTIFIER` intact. Xcode appends `.watchkitapp` for the watch and `.share` for the share extension.

In Signing & Capabilities, check that both Tacit and TacitShare use the same [App Group](https://developer.apple.com/documentation/xcode/configuring-app-groups). For `org.example.legacy` this is `group.org.example.legacy.media`. Both profiles must allow that group. The extension has a separate inbox key and no access to the main library.

Check the embedded provisioning profiles for their expiration dates. Before upgrading or renewing, stop both recorders, confirm delivery of pending watch files, back up and keep the old signed archive. Use the original team and iPhone ID. Increase all three build numbers to the same value. After verification, install over the existing app. Uninstalling first can permanently erase local records.

For an unsigned device build, run the following command.

```sh
xcodebuild -project ios/Tacit.xcodeproj -scheme Tacit -configuration Release \
  -derivedDataPath ios/.build/Xcode -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
```

## Test with fictional data

Select an iPhone simulator and use Product → Test in Xcode, or substitute its UDID below.

```sh
xcodebuild -project ios/Tacit.xcodeproj -scheme Tacit -showdestinations
xcodebuild -project ios/Tacit.xcodeproj -scheme Tacit -derivedDataPath ios/.build/Xcode \
  -destination 'platform=iOS Simulator,id=<UDID>' -parallel-testing-enabled NO test
```

The tests use temporary databases and synthetic audio without requesting microphone access. Mandarin samples exercise the bundled Silero VAD, speaker embeddings, SenseVoice and local search. They also check that playback and transcription preserve the first words of the second sentence across batch boundaries. Controlled inputs cover missing frames, dead input, recognition failures, crash recovery, speaker confirmation, search visibility and deletion. To run the capture, playback and native rendering cases alone, append `-only-testing:TacitTests/CaptureTests -only-testing:TacitTests/PhoneAudioTests -only-testing:TacitTests/RecordingRenderTests` to the test command. The render tests attach simulated states to the test result. They do not test a physical microphone. The [phone recording cases](../schema/fixtures/phone-recording.json) and [text exchange fixture](../schema/fixtures/phone-export/README.md) also run on Android.

The simulator suite skips the live computer test unless an isolated server is configured. With Bun and the repository dependencies installed, use a dedicated simulator. This command starts a temporary local hub and tests pairing, replay, edits, speaker names, summaries, WeChat, deletion and changes to viewing permissions. It does not use your computer’s records or an external model.

```sh
UDID='<UDID>'
xcodebuild -project ios/Tacit.xcodeproj -scheme Tacit -derivedDataPath ios/.build/Xcode \
  -destination "platform=iOS Simulator,id=$UDID" -parallel-testing-enabled NO build-for-testing
phoneSuite=$(ls -t ios/.build/Xcode/Build/Products/Tacit_iphonesimulator*.xctestrun | head -1)
bun ios/verify-hub.ts "$phoneSuite" "$UDID"
```

The iPhone suite covers receipt, replay and local storage with synthetic watch files. To exercise the watch interface and recording queue, install a watchOS runtime and run the companion scheme on a dedicated simulator.

~~~sh
xcodebuild -project ios/Tacit.xcodeproj -scheme 'Tacit Watch' -showdestinations
WATCH_UDID='<WATCH_UDID>'
xcodebuild -project ios/Tacit.xcodeproj -scheme 'Tacit Watch' -derivedDataPath ios/.build/WatchXcode \
  -destination "platform=watchOS Simulator,id=$WATCH_UDID" -parallel-testing-enabled NO test
~~~

Run both simulator hosts on the same Mac with the phone suite and device IDs above. The watch records offline. The test checks that the locked phone withholds its receipt, deletes the second part at the file boundary before import, and answers later inquiries after lost replies. The live handoff test drops the initial status reply, takeover confirmation and first resolution reply. It verifies a single takeover, cancels a return to the watch, then starts there again. It checks both devices’ saved audio and verifies that the phone keeps recording until the new watch audio is saved. A temporary loopback mailbox carries the sealed files, public recipient key, readback digest, receipts and handoff messages in memory. System background delivery and Bluetooth still require paired hardware.

~~~sh
xcodebuild -project ios/Tacit.xcodeproj -scheme 'Tacit Watch' -derivedDataPath ios/.build/WatchXcode \
  -destination "platform=watchOS Simulator,id=$WATCH_UDID" build-for-testing
watchSuite=$(ls -t ios/.build/WatchXcode/Build/Products/Tacit\ Watch_*.xctestrun | head -1)
plutil -extract TacitWatchTests.TestHostPath raw "$watchSuite"
bun ios/verify-watch-phone.ts "$phoneSuite" "$UDID" "$watchSuite" "$WATCH_UDID"
~~~

Check the printed host path for `Debug-watchsimulator/Tacit Watch.app`. The suite name alone can be misleading.

To test direct transfer, prepare the synthetic voice and local speech models, build the macOS audio worker and run the broker on the same Mac. It opens an isolated test library. Check for a successful transfer with one worker call and one receipt. Add `--lan` for the computer’s private network address and `--long` to exercise a complete 30-minute file.

~~~sh
scripts/fetch-audio-lib.sh
collector/swift.sh build --product ra-audio-worker
bun ios/verify-watch.ts "$watchSuite" "$WATCH_UDID" collector/.build/debug/ra-audio-worker --long
~~~

For an accelerated day of synthetic audio, add `'OTHER_SWIFT_FLAGS=$(inherited) -D WRIST_ENDURANCE' SWIFT_OPTIMIZATION_LEVEL=-O` before `test` in either simulator command. Select `-only-testing:TacitTests/WatchTransferTests` to limit the iPhone run to watch transfers. Use a dedicated simulator with several GB free. The watch tests compare the recorded samples with their inputs at 16 and 48 kHz. The iPhone test receives 48 parts in reverse order and reads back the audio. These tests do not measure battery life, background recording time or radio reliability.

To check timing under load, use `'OTHER_SWIFT_FLAGS=$(inherited) -D WRIST_PACED' SWIFT_OPTIMIZATION_LEVEL=-O` in the simulator test command instead. Each run takes just over 30 minutes. If test timeouts are enabled, allow at least 40 minutes per test. Select one target at a time.

- Apple Watch uses `-only-testing:TacitWatchTests/WatchExperienceTests/testPacedCaptureAcrossARealHalfHourBoundary`. A synthetic input delivers 20 ms packets through the normal recording timer and crosses the 30-minute file boundary. Both files must decrypt to the original samples, including the partial last packet.
- iPhone uses `-only-testing:TacitTests/PhoneAudioTests/testPacedPhoneCaptureSurvivesABusyVault`. A competing transaction holds the local database for 2.4 seconds during a 48 kHz stream. The test checks for a single microphone activation, continuous timestamps and an exact match to a separately resampled copy.

Neither test turns on a physical microphone. [WatchConnectivity file transfer](https://developer.apple.com/documentation/watchconnectivity/wcsession/transferfile%28_%3Ametadata%3A%29) requires physical devices.

## Release checks

For a device build without test assets, use `ios/prepare.sh --app-only`. Run the simulator tests above with the full test fixtures before release. Check the published model files separately on an unmetered network. The following command uses the built test suite and downloads about 286 MB into a temporary test directory.

```sh
bun test ./ios/speech-models.test.ts
bash ios/verify-download.sh "$phoneSuite" "$UDID"
python3 -B -m unittest ios/test_verify_release.py
```

After setting up development signing in Xcode, run these commands from the repository root. Replace the fictional `org.example.legacy` with your existing iPhone bundle ID and `Previous.xcarchive` with the path to the previous signed archive.

```sh
PHONE_ID='org.example.legacy'
xcodebuild -project ios/Tacit.xcodeproj -scheme Tacit -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$PWD/ios/.build/Tacit.xcarchive" \
  TACIT_IOS_BUNDLE_ID="$PHONE_ID" archive
python3 ios/verify-release.py ios/.build/Tacit.xcarchive --channel development \
  --expected-bundle-id "$PHONE_ID" --previous Previous.xcarchive
```

Omit `--previous` only for the first installation. Without the old build, this check can’t confirm signing and keychain continuity. Development checks require `--expected-bundle-id`. App Store checks accept only the official ID. Run `python3 ios/verify-release.py Payload/Tacit.app --channel app-store` on the app exported for App Store Connect. Validate the export in Xcode and review the provider disclosures in App Store Connect before distributing.

## Capture and deletion limits

- Tacit records microphone input. An active recording can continue with the [screen locked or the app in the background](https://developer.apple.com/documentation/avfaudio/avaudiosession/category-swift.struct/playandrecord). [Calls can take priority](https://developer.apple.com/documentation/avfaudio/avaudiosession/setactive%28_%3Aoptions%3A%29). Tacit cannot capture both sides of phone or third-party calls such as WeChat. Interruptions and device changes can leave gaps. Reopen the app if iOS terminates it. Missed audio cannot be recovered. Sync and scheduled backup rely on foreground time. Android startup services, APK updates and hardware-specific models are not available here.
- To delete a range of lines, open the original transcript and press and hold a line. This option requires an online computer, an eligible recording made with this version, full registration of the original lines, available audio and a conversation that ended over ten minutes ago. Check the affected copies before confirming. Older or edited recordings may only support whole-conversation deletion.
- The recorder attempts its first encrypted write after about 750 ms of input, then about every two seconds. Stopping flushes a shorter final block. If storage fills up, the pending block stays in memory for retry. Abrupt termination can lose uncommitted samples.
- Analysis processes about 30 seconds at a time and keeps an unfinished tail. For speech that passes the music filter, playback and transcription include up to 750 ms before the detected start to preserve the first words. This portion may include ambient sound and does not count toward speaker confirmation. The remaining audio is discarded, so misclassified speech may be lost. Mono 16 kHz PCM16 uses about 115 MB per retained hour plus database overhead.
- Listen before confirming your voice. Automatic transcription of a full conversation requires 20 seconds of matched speech. Shorter personal previews stay out of search. Manually transcribing an untranscribed conversation covers only clips already selected when confirming and includes other speakers.
- Audio expires after seven days by default, including pending and untranscribed audio. Change the duration or disable automatic removal in Settings. [Extending a recording](#before-audio-expires) only affects the selected local audio. Saved text remains searchable. Deleting a conversation or a recent interval removes the corresponding text and audio. A recent interval ends when you confirm. Phrases and queued phone blocks that cross its start are removed in full. New microphone input is kept separately while earlier watch audio is being processed. Forget the confirmed voiceprint separately.
- Audio, transcripts and speaker vectors are encrypted in SQLite. The key stays in the device keychain and the record directory is excluded from system backups. Removing the app, losing the device or losing the key can permanently lose all local records. Make a backup before changing devices.

## Physical-device checks still required

Use an isolated test installation, fictional lines and consenting participants. Log the device, OS, start and end times, temperature, battery change, search latency and actual gaps.

1. Deny and grant microphone permission, stop manually, and check the system indicator and app status. Reopen after stopping and verify recording stays off.
2. Lock the phone in airplane mode for at least an hour. Speak distinct markers at intervals. Check timestamps, speakers, search, playback, missing lines, duplicates and clipped words.
3. Test Bluetooth changes, speaker playback and call interruptions. Verify the actual input, historical gaps and the first line after resumption. Disconnect headphones during continuous playback and check that no following line plays out loud. Stop during an interruption and verify recording stays off.
4. Terminate the test app during recording and during processing. Reopen and verify the last committed clip, pending work and gaps. Track battery use, heat, memory and backlog over multiple days.
5. Delete a conversation and a recent interval, shorten retention, then restart. Verify search, transcripts, audio and queued work. Saved text should survive normal audio expiry.
6. On a test computer, verify QR pairing over the LAN and relay, revoke viewing access and check offline behavior. Exercise optional model services and cloud restore with dedicated test accounts. Verify upgrades in place without removing the previous app.
7. Keep the phone out of range and the watch lowered. Record across two 30-minute boundaries, speaking distinct fictional markers on either side of each split. Reconnect with the phone locked. After unlocking, check the time, both ends and playback of each part. Every part should arrive once. Check the matching acknowledgments on the watch.
8. On isolated test installations, try a lost receipt, a full phone, thermal limits, expired retention, simultaneous recording, deletion before retry and switching test phones. Verify which copies remain and where files went. Measure temperatures and battery use on both devices. Test the full claimed duration on the corresponding hardware before making any endurance claim.
9. Interrupt the watch with a brief call, a long call, an alarm and Siri. Measure the time from the system allowing resumption to the first saved audio. Cancel, revoke permission, stop and reboot in separate runs. Verify zero unintended microphone starts.
10. On a paired test set, start charging with Tacit active, the phone locked, the devices disconnected and auto handoff disabled. Check both originals, alerts, stop controls and which device is recording when returning to the watch. Test a lost confirmation in each direction. Stop on the phone or change its input while a request is in flight. Verify that a late request cannot stop the watch and that no stop is repeated. Make sure independent recordings can still be played separately.
11. Target 12 hours on a regular Series watch and 24 hours on a single Ultra charge. Log actual start, stop, gaps, battery, thermal state, outstanding files and playback. These are test targets. Hardware results are still pending.
12. Leave the phone behind. Pair to a test Mac and a test Windows PC in separate runs. Check the watch keyboard and local network prompts, mismatched codes, wrist-down pauses during transfer, offline playback, a changed IP address, a revoked pairing and an interrupted retry. Listen for distinct fictional phrases either side of a 30-minute boundary. Compare storage and remaining charge after eight hours. Confirm each file appears only once and that a new destination never receives old audio.
