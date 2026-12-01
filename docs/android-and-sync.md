English | [简体中文](zh/android-and-sync.md)

# Android & multi-device sync

Tacit for Android records and transcribes conversations when you are away from your Mac, and syncs end-to-end encrypted records and timelines with your Mac or self-hosted background service.

> [!NOTE]
> [Tacit for Windows](windows.md) currently runs standalone and does not sync with Mac, Android, or a remote background service yet.

## Two ways to use Android

1. **Paired with Mac (or a standalone server)**: Phone recordings and optional summaries upload over encrypted sync. With **View** permission (default for new phones), the Android home screen displays your full multi-source Timeline, Day overview, and today's drafts from the background service—while keeping any unsynced phone recordings visible too.
2. **Standalone (no Mac required)**: Recordings, transcripts, and keys stay encrypted locally on your phone. You can optionally turn on **Settings › AI summary** and enter any OpenAI-compatible endpoint (HTTPS required for public addresses; local/LAN HTTP allowed) to generate titles, summaries, and key points for each conversation directly on your phone.

## How Android recording works

Android focuses exclusively on capturing spoken conversations when you are away from your computer. It does not read your screen, SMS, call logs, photos, files, location, or calendar.

- **Permissions**: Only Microphone, Camera (requested only when you tap Scan QR), Notifications (for the ongoing recording indicator), and system background keep-alive settings (checked under **Settings › Background running**—helpful on customized Android skins such as HyperOS).
- **Always ready**: Tap **Enable** once on first launch to grant microphone permission and start recording. After that, Tacit resumes automatically whenever opened or restarted until you turn it off in Settings or the notification bar.
- **Smart filtering**:
  - **Speaker playback pause**: When your phone plays audio through its own speakers (videos, music, games), recording pauses automatically and notes it at the top of the page. Using headphones or Bluetooth keeps recording active.
  - **Music filter**: A local audio classifier (`ced-tiny`) filters out singing and music before speaker matching.
  - **Your voice threshold**: A conversation is only transcribed and uploaded when segments matched to your confirmed voice total at least 20 seconds. Unmatched clips are listed at the bottom of the day ("N more clips without your voice, not transcribed") so you can listen, delete, or confirm and transcribe a clip within the retention window.
- **Voiceprint & chip acceleration**: Confirm your voice under **Settings › Transcription** (all segments confirmed as you merge into a single **Me** entry where you can review or undo individual clips; other speakers simply appear as **Speaker N** / **Others**). On supported Snapdragon 8 Gen 3 devices, you can optionally enable **Chip-accelerated transcription** (Qualcomm QNN NPU) for faster, lower-power on-device transcription.

## Pairing and device permissions

All multi-device sync follows a **star topology**: devices sync only with one central background service (your Mac or a Docker server), never peer-to-peer. Summaries of cross-source activity (Timeline, Day overview, tasks, projects) are computed only on the background service and pushed down to View/Admin devices; raw record text is fetched on demand when you expand an item.

### Pairing a phone with Mac

1. On Mac, open **Settings › Background & connections › Devices** and click **Add phone**. Tacit creates a one-time QR code and invite link valid for 10 minutes (defaulting to **View** permission).
2. On Android, open **Settings › Connect Mac** and scan the QR code or paste the invite link.
3. Once paired, Tacit syncs your voiceprint, retention period, recordings, deletions, corrections, and—under View permission—your full Timeline.

### Permission levels

| Level | Who can hold it | What it can do |
| --- | --- | --- |
| **Collect** | Phone or Mac | Uploads its own records and conversation summaries; receives its own deletions/corrections, voiceprint, and retention settings. |
| **View** | Phone (default) or Mac | Everything in Collect, plus receives pushed Timeline, Day overview, projects, and today's drafts, and fetches non-Private raw records on demand. Cannot read Private raw records. |
| **Admin** | Mac only | Full management of devices, models, and settings, plus temporary in-memory viewing of Private records. Cannot be granted remotely without a 5-minute Admin invite created on the background service. |

You can switch a phone between **Collect** and **View** or remove any device from **Settings › Background & connections › Devices**. Removing a device keeps records already synced to the background service, immediately rejects future requests from that device, and lets you return the phone to standalone mode.

## Local network and Relay mailbox

- **Local network (direct)**: The background service listens on localhost only until you create an invite or pair a device. Once paired, devices communicate over the encrypted LAN device port using application-layer HPKE end-to-end encryption and X25519 mutual authentication—no VPN or Tailscale required (though Tailscale addresses also work).
- **Relay mailbox (optional)**: When your phone is away from home or your Mac's lid is closed, devices can exchange encrypted envelopes through a Relay mailbox. The relay handles end-to-end encrypted ciphertext only and deletes messages as soon as they are picked up.
  - The public relay requires no account and collects no telemetry, enforced by space/retention/daily request limits.
  - You can switch to your own self-hosted relay (same open-source code, deployable on Cloudflare Workers or Docker—see the [relay deployment guide](../relay/README.md)) or turn the relay off to stay LAN-only, without re-pairing your devices.
  - Under **Settings › Background & connections › Relay mailbox**, you can view today's request count and whether the relay is rate-limited.

## Connecting Mac to a standalone server

If you want a 24/7 background service on a Linux server or Windows PC with Docker instead of running it on your Mac:

1. Deploy the server following [Server deployment](server-deployment.md) and generate a 5-minute **Admin** invite link.
2. On Mac, open **Settings › Background & connections › Connect remote service** and paste the invite link.
3. Tacit imports your Mac's non-Private raw records, notes, and corrections to the remote server while keeping your previous local database intact as a local backup until you choose to delete it.

You can switch back to local mode or reconnect to the saved remote service from the same page. Deletions and Private changes made on the remote server stay synchronized with your local backup while online.
