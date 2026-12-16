English | [简体中文](zh/android-and-sync.md)

# Get started on Android and connect your devices

To record a conversation, [turn on recording](#2-turn-on-recording) and [confirm your voice](#4-confirm-your-voice). Already have a transcript? [Find a line you remember](#6-find-a-line-you-remember).

You can record, transcribe, search, and share conversations on your phone without a computer. Pair it with Tacit on a computer if you want a shared timeline. Original audio stays on the phone.

## Use Android on its own

These steps describe the current development build. See the [changelog](changelog.md) for changes in released versions.

### 1. Install Tacit

On an arm64 phone running Android 9 or later, [download the Android APK](https://tacit.jinso.top/en/download/#download-android). If GitHub is slow, use the ModelScope mirror. Open the APK and follow the installation prompt. If Android asks whether your browser or file manager can install apps, allow it, then return to the installer. Open Tacit when installation finishes.

### 2. Turn on recording

Before recording an in-person conversation, tell the other people you're recording. On the home screen, tap **Turn on** and allow microphone access. Allow notifications if you want to see the ongoing recording status. The notification says **Tacit is recording** once recording starts.

### 3. Download the speech models

On the home screen, tap **Download** next to the speech model prompt. The download is about 280 MB, and the time it takes depends on your connection. The prompt shows progress and offers **Cancel**. If the download fails, the same spot shows the reason and a **Retry** button. Wait for Tacit to verify and load the models.

### 4. Confirm your voice

With the models ready, keep recording until Tacit detects about 45 seconds of speech from the same voice. The home screen explains the wait after it detects speech. When **Is this your voice?** appears, tap **Play sample** and choose **That's me** if you hear yourself, or **Not me** to check another sample. Earlier recordings stay on your phone for the original audio retention period. Once you confirm your voice, Tacit also transcribes earlier recordings that are still available and meet the transcription requirements.

### 5. Read your first transcript

After the conversation ends, wait for Tacit to transcribe it on the phone. For automatic transcription, the conversation needs at least 20 seconds of speech recognized as yours. When the text is ready, the conversation appears on the home screen under the date it happened. Tap it to read the conversation by speaker. If it doesn't appear, check **Untranscribed recordings** at the bottom of that day or see [what to check when a recording hasn't been transcribed](troubleshooting.md#a-recording-hasnt-been-transcribed).

<img src="../site/src/assets/product/android-home-en-light.png" width="280" alt="The Android home screen lists two conversations for the day"> <img src="../site/src/assets/product/android-conversation-en-light.png" width="280" alt="A conversation opened on Android with its summary and transcript by speaker">


### 6. Find a line you remember

Tap **Search** in the top bar and enter a word or phrase from the conversation. Results are grouped by day. Tap a result to jump to the matching line. Search covers local conversations and any computer timeline already saved on this phone.

To ask a question such as “Which cover did we pick for the booklet?”, type it and tap **Ask** at the right of the search field. When the phone is connected to a computer, Tacit answers from all your records there, as on Mac. Otherwise it answers from this phone's conversations with the model set in [conversation summaries](#8-summarize-a-conversation-optional). Tap a number in the answer to open the line it came from. Private conversations are not used. Without a computer or a phone model, **Ask** doesn't appear.

### 7. Share or copy the conversation

Open the conversation and tap **Share** at the top. Choose an app in the Android share sheet to send readable text. Tap **Copy** instead if you want to paste the same text yourself. It includes the date and time, the title, summary and key points when available, and the transcript with speaker labels.

### 8. Summarize a conversation (optional)

To get a summary and key points for a conversation recorded on your phone, open **Settings › Phone conversation summaries**, configure an OpenAI-compatible model, and turn on summaries. Each new summary requires this setting to be on, including while paired. Tacit sends non-private transcripts to the service you chose. Use HTTPS for public endpoints. Local and LAN endpoints can use HTTP.

New conversation summaries use Tacit's app language on this phone. Changing the app language applies to summaries written from then on. You can read existing summaries in the language they were written in.

### Record calls and meetings

Tacit 0.25.0 adds **Settings › Auto-record calls and meetings** on Android 14 and later. Use it to record both sides of a conversation in supported apps. The switch is off by default. Daily recording works without this setup.

**Get everyone’s consent first.** While the switch is on, Tacit automatically records each new call or meeting it detects and saves it separately, encrypted on this phone. Turn the switch off before a conversation you should not record. Even when you mute yourself in a meeting app, the phone microphone may still pick up nearby voices.

#### First use

1. Turn on daily recording in Tacit, allow microphone access and recording notifications, and connect to trusted Wi-Fi.
2. Tap **Auto-record calls and meetings**, then **Open settings to pair**. In Developer options, turn on **Wireless debugging** and allow only a trusted network. Pairing grants Tacit broad debugging access to your phone. Proceed only if you accept this access.
3. Tap the **Wireless debugging** row to open its settings. Choose **Pair device with pairing code**. Leave the system dialog open, swipe down and enter the six digits in the Tacit notification. Enter the code only on this phone.
4. Return to Tacit. When **Phone paired** appears, tap **Turn on auto-recording**. Pairing alone leaves recording off.
5. When you see **Call and meeting recording is on**, tap **Done**. You can disconnect from Wi-Fi and lock the screen. Make calls and join meetings as usual. Afterward, open the date in Tacit to review each recording. No computer or separate Shizuku app is required.

To turn it on again, connect to trusted Wi-Fi and enable wireless debugging. If the pairing is still valid, just use the switch. If prompted to open Developer options, turn on wireless debugging, then return to Tacit and tap the switch again. This pairing is separate from connecting a computer for sync.

#### Supported apps

When you turn the switch on, Tacit checks for installed copies of WeChat, WeCom, QQ, Tencent Meeting, Feishu, DingTalk, Huawei Cloud Meeting, VooV Meeting, Zoom, Teams, Lark, Google Meet, Webex, Slack, Discord, Telegram, WhatsApp, WhatsApp Business, Signal and Jitsi Meet. After installing or reinstalling one of these apps, turn the switch off and on again. Carrier calls and the system voice recorder are excluded.

Results depend on your phone, app version and audio device. Daily recording may pause while a call rings so the calling app can use the microphone first. Listen-only meetings, a muted microphone or overlapping calls can leave you with one side or no recording. Before an important meeting, try a short call with consent. Check that you can hear each other during the call and that both voices are audible on playback.

#### Stopping and troubleshooting

- **Developer options is missing.** Find **Build number** in your phone’s settings and tap it seven times. The [Android guide](https://developer.android.com/studio/debug/dev-options) lists locations by model. On the [Xiaomi 14T](https://www.mi.com/global/support/faq/details/KA-503361/), tap **Settings › About phone › OS version** seven times, then open **Settings › Additional settings › Developer options**.
- **The code or notification expired.** Tacit waits up to three minutes for a reply. If the notification is gone, return to Tacit and tap **Open settings to pair** again. In Wireless debugging, open a new pairing dialog and use the new code.
- **To stop**, turn the switch off or tap **Stop auto-recording** in the ongoing notification. Daily recording continues. To revoke debugging access, forget Tacit in **Wireless debugging**, then disable wireless debugging.
- **If recording is interrupted**, tap the alert to return to the switch. Turn it on again after pausing daily recording, losing permission, an app process exit or a phone restart. Resuming daily recording or opening an alert cannot turn call recording back on. Missed audio cannot be recovered.
- **If a port cannot be found**, check trusted Wi-Fi and wireless debugging. For manual pairing, enter the port and code shown together in the pairing dialog. Use split screen to keep the dialog open. For a connection, choose **Enter port manually** and use the number at the end of **IP address and port** on the main Wireless debugging page. The two ports serve different purposes.
- **If there’s no transcript**, check **Untranscribed recordings** for that day. Automatic transcription requires at least 20 seconds of speech recognized as yours in a conversation. Your audio retention, transcription service and transcript sync settings apply.

### How Android recording works

Daily recording on Android uses the microphone. It does not read your screen, SMS, call logs, photos, files, location, or calendar. Camera permission is requested only when you scan a pairing code.

- Android doesn't let an app turn the microphone back on by itself after the phone restarts or Tacit updates. If recording was on, Tacit posts a **Recording stopped** notification; tap it to keep recording. If Android stops recording at other times, reopen Tacit to resume. You can stop recording from Settings or from the notification. If your phone often stops recording in the background, check **Settings › Background operation**.
- Daily recording pauses while audio plays through the phone's speaker and the home screen shows why. You can use headphones or Bluetooth to keep recording. Tacit filters out music and singing on the phone.
- Under **Settings › Speech transcription › My voice**, you can review or undo voice confirmations on this phone, including while paired. Supported Snapdragon 8 Gen 3 devices also offer **Chip-accelerated transcription**.

On the phone that recorded a conversation, expand a speaker's turn and tap a sentence to hear the matching original audio if the clip is still available. Overlapping or redacted lines can still be read. Transcripts remain readable after the original audio expires or is cleared. Use **Settings › Original audio retention** to change the retention period on this phone at any time. Tacit asks for confirmation if shortening it would delete clips.

## Connect to a computer

With the default **View** permission, your paired phone can read timeline entries received from the computer and show them alongside its locally saved conversations.

### Pair your phone

1. On a Mac with admin access, open **Settings › Devices › Add device** (on a Windows PC, **Settings › Devices & connections › Devices › Add device**). Choose **Phone**. The single-use invite lasts 10 minutes.
2. On Android, open **Settings › Connect to a computer**. Scan the code or paste the invite link.
3. The connection page now shows the host name and last sync. With the default **View** permission, the phone also shows the host’s timeline alongside its own recordings.
4. If the computer uses an OpenAI-compatible model for conversation summaries or cloud transcription, the phone asks once whether to use the computer's settings. Choosing **Use** copies them, API keys included, over the encrypted connection. Later you can do the same from **Use computer settings** on the conversation summary or speech transcription page. After copying, each device keeps its own settings.

<img src="../site/src/assets/product/android-paired-en-light.png" width="280" alt="The Android home screen shows AI sessions and chats from the computer alongside a phone conversation">

*A paired phone shows the computer's timeline for the same day.*

When an already paired phone upgrades, it keeps the last retention period it used and the computer's most recently synced **Me** voice, if it received one. From then on, manage both on the phone.

**Switching computers?** The new host receives eligible past transcripts. A transcript with a private original or correction stays within its original pairing. The previous host keeps copies it already received. To correct an earlier upload, open it on the host that received it.

### How devices connect

![A phone connects directly to Tacit over LAN or Tailscale. When the host is unreachable, an optional mailbox holds encrypted records for later delivery.](../site/src/assets/sync-routes.svg)

| When | What to do |
| --- | --- |
| Both devices are on the same local network | Scan the invite. Leave **Direct address** blank for automatic discovery. |
| The phone is on cellular or another Wi-Fi network | Join the same Tailscale network on the phone and the computer running the host. Allow the devices to reach each other. If needed, enter the host’s Tailscale address and device port under **Direct address**, for example `100.101.102.103:47824`. The host must be online. |
| The host is asleep or unreachable | An admin can set up a **Relay mailbox** under **Settings › Devices** on Mac (shown once there is a second device) or **Settings › Devices & connections** on Windows. The phone leaves encrypted records there. The host picks them up when it reconnects, and the mailbox deletes delivered messages. |

On Android, **Settings › Connect to a computer** lists Tailscale and the relay mailbox even before pairing. Once paired, the row may show the computer’s name. **Configured** means the phone has mailbox settings. **Last sync** shows the last completed sync. If the phone needs a direct sync to refresh its settings, reconnect over LAN or Tailscale.

Admins can view mailbox usage, change the mailbox, or turn it off on the computer. Existing pairings remain valid. The public relay has space and request limits. You can also host one on Cloudflare Workers or Docker. [Relay deployment guide](../relay/README.md)

### Choose what the phone can see

| Permission | Devices | What it allows |
| --- | --- | --- |
| **Collect** | Phone, Mac, Windows | Upload its own records and eligible conversation summaries. Receive corrections and deletions. |
| **View** | Phone (default), Mac, Windows | Also read the shared timeline, day overview, projects and today’s drafts. Open a record to fetch its non-private text. |
| **Admin** | Mac, Windows | Manage devices, models and settings. View private records temporarily in memory. Requires an admin invite from the host that expires in five minutes. |

Change a phone’s permission or remove it in **Settings › Devices** on Mac or **Settings › Devices & connections › Devices** on Windows. To disconnect from the phone, open the connection page in Settings and tap **Disconnect**. Disconnecting removes the shared timeline and access to records on the computer. Your phone keeps its settings, voice confirmations, recordings, transcripts, and the summaries it wrote. Records already delivered stay on the computer.

Pairing the same phone with the same host again uses the permissions on the new invite. If the phone and host can verify the earlier pairing, the phone still receives deletion and summary-exclusion notices for its earlier transcripts.

### Connecting Mac to a standalone server

If you want a 24/7 background service on a Linux server or Windows PC with Docker instead of running it on your Mac:

1. Deploy the server following [Server deployment](server-deployment.md) and generate a 5-minute **Admin** invite link.
2. On Mac, open **Settings › Devices › Use invite link**, paste the invite link and follow the prompts to confirm the switch.
3. Tacit imports your Mac's non-Private raw records, notes, and corrections to the remote server while keeping your previous local database intact as a local backup until you choose to delete it.

You can switch back to local mode or reconnect to the saved remote service from the same page. Before reopening local history, Tacit checks the remote service for imported records you deleted, made Private, or excluded from summaries. If the remote service is too old to confirm exclusions, update it first, then retry the import or switch back.
