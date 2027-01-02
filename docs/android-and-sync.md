English | [简体中文](zh/android-and-sync.md)

# Get started on Android and connect your devices

To record a conversation, [turn on recording](#2-turn-on-recording) and [confirm your voice](#4-confirm-your-voice). Already have a transcript? [Find a line you remember](#6-find-a-line-you-remember).

You can record, transcribe, search and share on your phone alone. To connect a computer, [review what pairing shares](#pair-your-phone), including which settings can contain API keys.

## Use Android on its own

If you’re upgrading or pairing an older device, check [how to update](changelog.md#how-to-update) first.

### 1. Install Tacit

On an arm64 phone running Android 9 or later, [download the Android APK](https://tacit.jinso.top/en/download/#download-android). If GitHub is slow, use the ModelScope mirror. Open the APK and follow the installation prompt. If Android asks whether your browser or file manager can install apps, allow it, then return to the installer. Open Tacit when installation finishes.

### 2. Turn on recording

Before recording an in-person conversation, tell the other people you're recording. On the home screen, tap **Turn on** and allow microphone access. Allow notifications if you want to see the ongoing recording status. The notification says **Tacit is recording** once recording starts.

### 3. Download the speech models

On the home screen, tap **Download** next to the speech model prompt. The download is about 280 MB, and the time it takes depends on your connection. The prompt shows progress and offers **Cancel**. If the download fails, the same spot shows the reason and a **Retry** button. Wait for Tacit to verify and load the models.

### 4. Confirm your voice

With the models ready, keep recording until Tacit detects about 45 seconds of speech from the same voice. The home screen explains the wait after it detects speech. When **Is this your voice?** appears, tap **Play sample** and choose **That's me** if you hear yourself, or **Not me** to check another sample. Earlier recordings stay on your phone for the original audio retention period. Once you confirm your voice, Tacit also transcribes earlier recordings that are still available and meet the transcription requirements.

### 5. Read your first transcript

After the conversation ends, wait for Tacit to transcribe it on the phone. During daily recording, what you say yourself appears faintly on the home screen first. It stays on this phone and is removed when the original audio expires. The whole conversation is transcribed once Tacit recognizes at least 20 seconds of your speech in it. When the text is ready, tap the conversation to read it by speaker. If it doesn't appear, check **Untranscribed recordings** at the bottom of that day or see [what to check when a recording hasn't been transcribed](troubleshooting.md#a-recording-hasnt-been-transcribed).

In versions after 0.25.0, **Untranscribed recordings** shows why a conversation is still waiting. For a short daily conversation, play a sample and tap **Transcribe this** to include just the listed clips. If transcription finished without readable words, you can listen and tap **Retry**. Your current transcription and sync settings apply.

For a quiet reply, check the time down to the second, then tap the play button. **Transcribe on device** processes just that clip on this phone. The transcript shows **Unidentified speaker**. If two replies came seconds apart, you can listen to both and choose just one. To delete a clip, check the time in the confirmation dialog.

The home screen warns you when the first part of an important pending recording is about to expire. Tap **Review audio** to open the correct day. If the phone hasn't analyzed the audio yet, the shortcut leads to speech or retention settings. The warning appears in the last 24 hours, or the last 6 hours if you keep audio for just one day. It doesn’t extend retention or trigger another upload.

<img src="../site/src/assets/product/android-home-en-light.png" width="280" alt="The Android home screen lists two conversations for the day"> <img src="../site/src/assets/product/android-conversation-en-light.png" width="280" alt="A conversation opened on Android with its summary and transcript by speaker">


### 6. Find a line you remember

Tap **Search** in the top bar and enter a word or phrase from the conversation. Results are grouped by day. Tap a result to jump to the matching line. Search covers local conversations and any computer timeline already saved on this phone.

To ask a question such as “Which cover did we pick for the booklet?”, type it and tap **Ask** at the right of the search field. When the phone is connected to a computer, Tacit answers from all your records there, as on Mac and Windows. Otherwise it answers from this phone's conversations with the model set in [conversation summaries](#8-summarize-a-conversation-optional). Tap a number in the answer to open the line it came from. Private conversations are not used. Without a computer or a phone model, **Ask** doesn't appear.

### 7. Share or copy the conversation

Open the conversation and tap **Share** at the top. Choose an app in the Android share sheet to send readable text. Tap **Copy** instead if you want to paste the same text yourself. It includes the date and time, the title, summary and key points when available, and the transcript with speaker labels.

### 8. Summarize a conversation (optional)

To get a summary and key points for a conversation recorded on your phone, open **Settings › Phone conversation summaries**, configure an OpenAI-compatible model, and turn on summaries. Each new summary requires this setting to be on, including while paired. Tacit sends non-private transcripts to the service you chose. Use HTTPS for public endpoints. Local and LAN endpoints can use HTTP.

New conversation summaries use Tacit's app language on this phone. Changing the app language applies to summaries written from then on. You can read existing summaries in the language they were written in.

### Record calls and meetings

Tacit 0.25.0 adds **Settings › Auto-record calls and meetings** on Android 14 and later. Use it to record both sides of a conversation in supported apps. The switch is off by default. Daily recording works without this setup.

**Get everyone’s consent first.** While the switch is on, Tacit automatically records each new call or meeting it detects and saves it separately, encrypted on this phone. Turn the switch off before a conversation you should not record. Even when you mute yourself in a meeting app, the phone microphone may still pick up nearby voices.

In builds after 0.25.0, **Tacit automatically transcribes newly recorded, confirmed calls and meetings** even if you only listen or have yet to confirm your voice. If you use cloud transcription, your chosen provider receives the participants’ speech. Transcripts sync according to your current settings. Daily recording and earlier recordings keep their existing rules.

#### First use

1. Turn on daily recording in Tacit, allow microphone access and recording notifications, and connect to trusted Wi-Fi.
2. Tap **Auto-record calls and meetings**. Pairing grants Tacit broad debugging access to your phone. If you accept this access, tap **Pair via notification** or **Enter code in split screen**. For split screen, tap **Open Settings in split screen**. If Settings opens full screen, use Recents to put Tacit and Settings side by side.
3. In Developer options, turn on **Wireless debugging** for a trusted network. Tap the **Wireless debugging** row, then **Pair device with pairing code**. Leave the dialog open. Expand the Tacit notification, enter the six digits and send the reply. In split screen, enter the code directly in Tacit and tap **Pair this phone**. Enter the code only on this phone.
4. Return to Tacit. When **Phone paired** appears, tap **Turn on auto-recording**. Pairing alone leaves recording off.
5. When you see **Call and meeting recording is on**, tap **Done**. You can disconnect from Wi-Fi and lock the screen. Make calls and join meetings as usual. Afterward, open the date in Tacit to review each recording. No computer or separate Shizuku app is required.

#### After an update or restart

Upgrading from 0.25.0? **Turn the switch on once in the new version.** The old version saved only an interruption reminder. If the phone is still paired, you can skip pairing.

- An in-place update keeps the pairing on Tacit’s side. When daily recording resumes after an update or an unexpected app exit, Tacit tries to reconnect. After restarting your phone, open Tacit once. If Android asks you to open Tacit to resume daily recording, tap that notification.
- Reconnecting needs trusted Wi-Fi and **Wireless debugging**. If Wi-Fi is unavailable, Tacit waits and tries again when it connects. You can leave Wi-Fi again once recording is ready.
- **The switch remembers your choice.** While the status says recording is paused or reconnecting, calls are not recorded. Tacit can only record new calls after reconnecting. It cannot recover missed audio.

Turning off call recording or pausing daily recording clears this choice, including while Tacit is waiting for Wi-Fi. To turn it on again, connect to trusted Wi-Fi, enable wireless debugging and use the switch. You can reuse a valid pairing. Pairing a computer for sync is separate.

If Tacit says it couldn’t save your choice to turn off call recording, it has stopped recording calls for now. Free up space on your phone and turn the switch off again before restarting Tacit. Otherwise, call recording could resume when Tacit restarts.

#### Supported apps

When you turn the switch on, Tacit checks for installed copies of WeChat, WeCom, QQ, Tencent Meeting, Feishu, DingTalk, Huawei Cloud Meeting, VooV Meeting, Zoom, Teams, Lark, Google Meet, Webex, Slack, Discord, Telegram, WhatsApp, WhatsApp Business, Signal and Jitsi Meet. After installing or reinstalling one of these apps, turn the switch off and on again. Carrier calls and the system voice recorder are excluded.

Results depend on your phone, app version and audio device. Daily recording may pause while a call rings so the calling app can use the microphone first. Before an important meeting, try a short call with consent. Check that you can hear each other during the call and that both voices are audible on playback.

#### Listening and switching audio devices

- **Joining with your mic on** starts recording automatically once connected. If you mute later, Tacit can keep recording the same meeting’s playback while it can still identify it. It tries to resume both sides when you unmute. If the notification says **Mic released**, Tacit gives the call priority and only tries to record the other side for the rest of this call.
- **Joining with your mic off** can sound like waiting for someone to answer. Once you have joined, look for **Record meeting audio** in the Tacit notification. Tap it to start recording from that point. Playback duration alone cannot start recording. If you see neither the action nor a recording status, Tacit may have missed the meeting.
- **Switching headphones, Bluetooth or speaker** can leave gaps. Tacit only resumes if it can identify the same call. Overlapping calls, prolonged disconnects and audio device changes can interrupt recording. Missed audio cannot be recovered.
- **Check playback** if a recording shows a warning about a quiet side, prolonged silence or missing audio. Signal levels alone cannot tell you whether both voices are clear.

#### Stopping and troubleshooting

- **Developer options is missing.** Find **Build number** in your phone’s settings and tap it seven times. The [Android guide](https://developer.android.com/studio/debug/dev-options) lists locations by model. On the [Xiaomi 14T](https://www.mi.com/global/support/faq/details/KA-503361/), tap **Settings › About phone › OS version** seven times, then open **Settings › Additional settings › Developer options**.
- **The notification won’t accept a reply.** Tap the notification or go back to Tacit settings. Tap **Enter code in split screen** under the call recording switch. This cancels the pending reply. If the system dialog closed, open it again for a new code. If Tacit can’t find the pairing port, enter the digits after the colon in that dialog and re-enter the code.
- **The code or notification expired.** Tacit waits up to three minutes for a notification reply. Return to Tacit and choose either pairing method again. Open a new pairing dialog in Wireless debugging and use its new code.
- **To stop**, turn the switch off or tap **Stop auto-recording** in the ongoing notification. Swiping the notification away keeps recording on. Daily recording continues. To revoke debugging access, forget Tacit in **Wireless debugging**, then disable wireless debugging.
- **If recording is interrupted**, tap the notification to check the switch. If needed, allow microphone access and recording notifications. Wait for **IP address and port** in Wireless debugging and return to Tacit. If reconnection failed, tap **Retry** to reuse the apps you previously approved. If you’re turning the switch on manually, tap **Retry and turn on auto-recording**.
- **If Android no longer lists Tacit under Paired devices**, choose **Pair again**. Opening and closing the guide keeps your previous choice. Once you request a new pairing code notification or submit a code in Tacit, you’ll need to turn on auto-recording again after pairing.
- **If a port cannot be found**, check trusted Wi-Fi and wireless debugging. If the notification asks for a pairing port, keep the pairing dialog open. Reply with the number after the colon in that dialog, a space and the six-digit code. Use split screen if the notification is unavailable. For a connection, choose **Enter port manually** and use the number at the end of **IP address and port** on the main Wireless debugging page. The two ports serve different purposes.
- **If there’s no transcript**, check **Untranscribed recordings** for that day. If Tacit detected speech but got no readable words, you can still play the retained clip there. If it detected no speech at all, you may see a notification without a playable clip. Calls recorded in 0.25.0 still need 20 seconds of speech recognized as yours or a manual request to transcribe.

### How Android recording works

Daily recording on Android uses the microphone. It does not read your screen, SMS, call logs, photos, files, location, or calendar. Camera permission is requested only when you scan a pairing code.

- Android doesn't let an app turn the microphone back on by itself after the phone restarts or Tacit updates. If recording was on, Tacit posts a **Recording stopped** notification; tap it to keep recording. If Android stops recording at other times, reopen Tacit to resume. You can stop recording from Settings or from the notification. If your phone often stops recording in the background, check **Settings › Background operation**.
- When media plays through a speaker, daily recording pauses. Tacit tries to identify the output in use. A connected headset alone does not guarantee that playback is private. Some phones only report connected devices. Tacit keeps the last verified audio before a switch and filters music and singing on the phone.
- Stopping daily recording ends that conversation, even if you start again right away. Tacit finishes saving the audio already captured. A brief microphone interruption can still be part of the same conversation within ten minutes. A confirmed call or meeting stays separate from the conversations before and after it.
- If Tacit couldn’t save audio, the home screen shows when and how much was lost. Saving can resume while the notice is still visible. Tap **Got it** to dismiss it. The missing audio can’t be recovered.
- Under **Settings › Speech transcription › My voice**, you can review or undo voice confirmations on this phone, including while paired. Supported Snapdragon 8 Gen 3 devices also offer **Chip-accelerated transcription**.

On the phone that recorded a conversation, expand a speaker's turn and tap a sentence to hear the matching original audio if the clip is still available. Overlapping or redacted lines can still be read. Transcripts remain readable after the original audio expires or is cleared. Use **Settings › Original audio retention** to change the retention period on this phone at any time. Tacit asks for confirmation if shortening it would delete clips.

## Connect to a computer

Your phone sends eligible transcripts and conversation summaries to the computer. New phones get **View** access by default, so they can keep permitted text on the phone and search it offline.

Pairing syncs eligible content. For a recoverable copy of phone audio, [join the main computer’s drive backup or enable independent phone backups](privacy-and-data.md#what-can-i-recover-if-only-one-device-has-backups-on).

### Pair your phone

> [!IMPORTANT]
> **Pair only with devices you trust.** When you switch computers, the new one also receives older transcripts still eligible for sync. Original audio stays on your phone. Your previous computer keeps the copies it already received.
>
> After pairing, a phone with View access automatically retrieves eligible settings over an encrypted connection. These may include API keys. The phone receives them before it asks whether to save and use them. If you don’t want this phone to receive keys, stop before pairing.

1. On a Mac or Windows PC with admin access, open **Settings › Devices › Add device** and choose **Phone**. If Windows shows **Allow connections**, click it and approve the administrator prompt first.
2. On Android, open **Settings › Connect to a computer** and scan the QR code. Alternatively, paste the invitation link and tap **Connect**. Invitations expire after 10 minutes and work once.
3. Check the service name and last sync time. Open the home screen to see phone recordings alongside the shared timeline. Official Tacit Sync starts by default after the first pairing and relays end-to-end encrypted messages.
4. If prompted, tap **Use** to save the available settings or **Don’t use** to keep your current ones. You can copy OpenAI-compatible conversation summary settings. A Mac running its own hub can also share cloud transcription settings. To copy again later, tap **Use computer settings** on the corresponding page. Each device manages its own copy.

<img src="../site/src/assets/product/android-paired-en-light.png" width="280" alt="The Android home screen shows AI sessions and chats from the computer alongside a phone conversation">

*A paired phone shows the computer's timeline for the same day.*

When an already paired phone upgrades, it keeps the last retention period it used and the computer's most recently synced **Me** voice, if it received one. From then on, manage both on the phone.

Transcripts with a private original or correction sync only within the original pairing. To correct an earlier upload, open it on the computer that received it.

**Upgrading paired devices?** The phone requires Android app version 0.28.0 or later. The computer requires Mac app version 0.30.0 or Windows app version 0.5.0 or later. Update the computer first, then the phone. Recording can continue on both devices. Pending records sync when both are up to date. Keep the existing pairing.

### How devices connect

![A phone connects directly to Tacit over LAN or Tailscale. When the host is unreachable, a mailbox holds encrypted records for later delivery.](../site/src/assets/sync-routes.svg)

| When | What to do |
| --- | --- |
| Both devices are on the same local network | Scan the invite. Leave **Direct address** blank for automatic discovery. |
| The phone is on cellular or another Wi-Fi network | Join the same Tailscale network on the phone and the computer running the host. Allow the devices to reach each other. If needed, enter the host’s Tailscale address and device port under **Direct address**, for example `100.101.102.103:47824`. The host must be online. |
| The host is asleep or unreachable | **Official Tacit Sync** starts by default after the first pairing. The phone leaves encrypted records there. The host picks them up when it reconnects, and the mailbox deletes delivered messages. |

On Android, **Settings › Connect to a computer** lists Tailscale and the relay mailbox even before pairing. Once paired, the row may show the computer’s name. **Configured** means the phone has mailbox settings. **Last sync** shows the last completed sync. If the phone needs a direct sync to refresh its settings, reconnect over LAN or Tailscale.

Under **Settings › Devices › Relay mailbox**, admins can view usage, choose **Self-hosted Tacit Sync**, or turn the mailbox off. For self-hosting, enter the server address and an activation code if required. Existing pairings remain valid. The official service has space and request limits. You can also host one on Cloudflare Workers or Docker. [Relay deployment guide](../relay/README.md)

### Search a new transcript while the host is asleep

With the host online, pair the Android phone and a second Mac or Windows computer. Give the second computer admin access. Wait for both devices to receive their sync settings. Groups using a legacy mailbox switch to the official service automatically. The host checks the old mailbox for seven days before deleting it. If setup fails, the host keeps the previous connection and retries. Groups that turned the mailbox off or chose self-hosted Tacit Sync keep that choice.

Once the phone has delivered a new shareable transcript, the second computer can download, decrypt and search it even if the phone then goes offline. Temporary copies are read-only. Audio, private history and earlier recordings stay out of this path. The host still handles permanent history, edits and AI access. If the grant expires or changes before pickup, the regular sync path remains available when the host reconnects.

### Choose what the phone can see

| Permission | Devices | What it allows |
| --- | --- | --- |
| **Collect** | Phone, Mac, Windows | Upload its own records and eligible conversation summaries. Receive corrections and deletions. |
| **View** | Phone (default), Mac, Windows | Adds the shared timeline, daily overview, projects and drafts. Over a direct connection the phone fills in permitted older text and stores an encrypted copy for offline use. This excludes private records, screen and web page text, and original audio. |
| **Manage shared records** | Phone with View access, granted separately | Rewrite, correct, highlight or delete shared records. This doesn’t grant device management, access to private records or the ability to clear all audio. Revoking it keeps View access. |
| **Admin** | Mac, Windows | Manage devices, models and settings. View private records temporarily in memory. Requires an admin invite from the host that expires in five minutes. |

Change a phone’s permission or remove it in **Settings › Devices** on the computer. To disconnect from the phone, open the connection page in Settings and tap **Disconnect**. Disconnecting removes the shared timeline and access to records on the computer. Your phone keeps its settings, voice confirmations, recordings, transcripts, and the summaries it wrote. Records already delivered stay on the computer.

Pairing the same phone with the same host again uses the permissions on the new invite. If the phone and host can verify the earlier pairing, the phone still receives deletion and summary-exclusion notices for its earlier transcripts.

### Connecting a computer to a standalone server

If you want a 24/7 background service on a Linux server or Windows PC with Docker instead of running it on your main computer:

1. Deploy the server following [Server deployment](server-deployment.md) and generate a 5-minute **Admin** invite link.
2. On Mac or Windows, open **Settings › Devices › Use invite link**, paste the invite link and follow the prompts to confirm the switch.
3. Tacit imports this computer’s non-Private raw records, notes, and corrections to the remote server while keeping your previous local database intact as a local backup until you choose to delete it.

You can switch back to local mode or reconnect to the saved remote service from the same page. Before reopening local history, Tacit checks the remote service for imported records you deleted, made Private, or excluded from summaries. If the remote service is too old to confirm exclusions, update it first, then retry the import or switch back.
