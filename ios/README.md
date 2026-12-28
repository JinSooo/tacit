# Tacit for iPhone · 0.3.0 (10)

[简体中文](README.zh-CN.md)

Record conversations, search and listen back on an iPhone running iOS 18 or later. Recording starts off. You can record offline from the start and transcribe offline after the first model download.

## First recording

Tacit downloads about 286 MB of speech models the first time it needs them. Recording can start immediately. If the phone is offline, Tacit keeps the audio in its encrypted queue. Once the models are ready, it processes the remaining audio under the usual voice, consent and retention rules. Reopen Tacit when connected to resume interrupted work. You can also tap **Retry** on the timeline.

When upgrading from a version that bundled the models, iOS replaces the app bundle. The first use after that upgrade requires a download. Existing recordings and text stay on the phone. Later updates reuse verified models in app data.

1. Inform everyone and get their consent. Tap **Enable** on the timeline and allow microphone access. **Recording** means the first audio block has been saved. Tap **Stop recording** to end the conversation.
2. For a short recording, wait for local processing to finish. Expand **Untranscribed recordings**, open the conversation and choose **Transcribe** → **Transcribe on this iPhone**. This covers only clips already saved at confirmation and may include other speakers.
3. When **Is this your voice?** appears, listen before tapping **Yes**. Tacit automatically transcribes a conversation once it recognizes 20 seconds of your speech in that conversation.
4. Search for a few words and tap the result to find the matching line. Tap its play button to listen. Recording pauses during playback and attempts to resume afterwards.

## Preview of 0.3.0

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
- Choose **Settings → Import from WeChat** or open a supported merged-forward ZIP in Tacit. Review the sender and chat before saving. Tacit imports selected text, skips media and checks for duplicates. It does not read WeChat in the background.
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

```sh
ios/prepare.sh
open ios/Tacit.xcodeproj
```

Select the Tacit scheme and an iPhone simulator. For a first device installation, select your signing team and use a unique bundle identifier if needed. Check the embedded provisioning profile for the expiration date. Before updating or renewing the signature, stop recording. Keep the same signing team and bundle identifier and install the new build over the existing app. Uninstalling first can permanently erase local records. For an unsigned device build, run the following command.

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

The tests use temporary databases and synthetic audio without requesting microphone access. Mandarin samples exercise the bundled Silero VAD, speaker embeddings, SenseVoice and local search. They also check that playback and transcription preserve the first words of the second sentence across batch boundaries. Controlled inputs cover missing frames, dead input, recognition failures, crash recovery, speaker confirmation, search visibility and deletion. The [phone recording cases](../schema/fixtures/phone-recording.json) and [text exchange fixture](../schema/fixtures/phone-export/README.md) also run on Android.

The simulator suite skips the live computer test unless an isolated server is configured. With Bun and the repository dependencies installed, use a dedicated simulator. This command starts a temporary local hub and tests pairing, replay, edits, speaker names, summaries, WeChat, deletion and changes to viewing permissions. It does not use your computer’s records or an external model.

```sh
UDID='<UDID>'
xcodebuild -project ios/Tacit.xcodeproj -scheme Tacit -derivedDataPath ios/.build/Xcode \
  -destination "platform=iOS Simulator,id=$UDID" -parallel-testing-enabled NO build-for-testing
suite=$(ls -t ios/.build/Xcode/Build/Products/Tacit_*.xctestrun | head -1)
bun ios/verify-hub.ts "$suite" "$UDID"
```

## Release checks

For a device build without test assets, use `ios/prepare.sh --app-only`. Run the simulator tests above with the full test fixtures before release. Check the published model files separately on an unmetered network. The following command uses the built test suite and downloads about 286 MB into a temporary test directory.

```sh
bun test ./ios/speech-models.test.ts
bash ios/verify-download.sh "$suite" "$UDID"
python3 ios/verify-release.py Tacit.xcarchive --channel development --previous Previous.xcarchive
```

Omit `--previous` only for the first installation. For distribution, run `python3 ios/verify-release.py Payload/Tacit.app --channel app-store` on the app exported for App Store Connect. The local check rejects development profiles and test assets. Validate the export in Xcode and review the provider disclosures in App Store Connect before distributing.

## Capture and deletion limits

- This build records microphone input. It does not capture both sides of phone or WeChat calls. Calls and route changes can interrupt recording. Reopen the app if the system terminates it. Missed audio cannot be recovered. Sync and scheduled backup rely on foreground time. Android startup services, APK updates and hardware-specific models are not available here.
- To delete a range of lines, open the original transcript and press and hold a line. This option requires an online computer, an eligible recording made with this version, full registration of the original lines, available audio and a conversation that ended over ten minutes ago. Check the affected copies before confirming. Older or edited recordings may only support whole-conversation deletion.
- The recorder commits encrypted audio roughly every two seconds. Abrupt termination can lose uncommitted samples. Analysis processes about 30 seconds at a time and keeps an unfinished tail. For speech that passes the music filter, playback and transcription include up to 750 ms before the detected start to preserve the first words. This portion may include ambient sound and does not count toward speaker confirmation. The remaining audio is discarded, so misclassified speech may be lost. Mono 16 kHz PCM16 uses about 115 MB per retained hour plus database overhead.
- Listen before confirming your voice. Automatic transcription of a full conversation requires 20 seconds of matched speech. Shorter personal previews stay out of search. Manually transcribing an untranscribed conversation covers only clips already selected when confirming and includes other speakers.
- Audio expires after seven days by default, including pending and untranscribed audio. Change the duration or disable automatic removal in Settings. Saved text remains searchable. Deleting a conversation or recent interval removes matching text and audio, including whole phrases and queued blocks crossing the cutoff. Forget the confirmed voiceprint separately.
- Audio, transcripts and speaker vectors are encrypted in SQLite. The key stays in the device keychain and the record directory is excluded from system backups. Removing the app, losing the device or losing the key can permanently lose all local records. Make a backup before changing devices.

## Physical-device checks still required

Use an isolated test installation, fictional lines and consenting participants. Log the device, OS, start and end times, temperature, battery change, search latency and actual gaps.

1. Deny and grant microphone permission, stop manually, and check the system indicator and app status. Reopen after stopping and verify recording stays off.
2. Lock the phone in airplane mode for at least an hour. Speak distinct markers at intervals. Check timestamps, speakers, search, playback, missing lines, duplicates and clipped words.
3. Test Bluetooth changes, speaker playback and call interruptions. Verify gaps and the first line after resumption. Stop during an interruption and verify recording stays off.
4. Terminate the test app during recording and during processing. Reopen and verify the last committed clip, pending work and gaps. Track battery use, heat, memory and backlog over multiple days.
5. Delete a conversation and a recent interval, shorten retention, then restart. Verify search, transcripts, audio and queued work. Saved text should survive normal audio expiry.
6. On a test computer, verify QR pairing over the LAN and relay, revoke viewing access and check offline behavior. Exercise optional model services and cloud restore with dedicated test accounts. Verify upgrades in place without removing the previous app.
