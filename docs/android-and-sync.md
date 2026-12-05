English | [简体中文](zh/android-and-sync.md)

# Connect an Android phone to Tacit

Your phone can record and transcribe on its own. Pair it with Tacit on a Mac, Windows PC or server to see the same timeline on both devices. Original audio stays on the phone.

## Pair your phone

1. On a Mac with admin access, open **Settings › Devices › Add device** (on a Windows PC, **Settings › Devices & connections › Devices › Add device**). Choose **Phone**. The single-use invite lasts 10 minutes.
2. On Android, open **Settings › Connect to a computer**. Scan the code or paste the invite link.
3. The connection page now shows the host name and last sync. With the default **View** permission, the phone also shows the host’s timeline alongside its own recordings.

**Switching computers?** The new host receives eligible past transcripts. A transcript with a private original or correction stays within its original pairing. The previous host keeps copies it already received. To correct an earlier upload, open it on the host that received it.

## How devices connect

![A phone connects directly to Tacit over LAN or Tailscale. When the host is unreachable, an optional mailbox holds encrypted records for later delivery.](../site/src/assets/sync-routes.svg)

| When | What to do |
| --- | --- |
| Both devices are on the same local network | Scan the invite. Leave **Direct address** blank for automatic discovery. |
| The phone is on cellular or another Wi-Fi network | Join the same Tailscale network on the phone and the computer running the host. Allow the devices to reach each other. If needed, enter the host’s Tailscale address and device port under **Direct address**, for example `100.101.102.103:47824`. The host must be online. |
| The host is asleep or unreachable | An admin can set up a **Relay mailbox** under **Settings › Devices** on Mac (shown once there is a second device) or **Settings › Devices & connections** on Windows. The phone leaves encrypted records there. The host picks them up when it reconnects, and the mailbox deletes delivered messages. |

On Android, **Settings › Connect to a computer** lists Tailscale and the relay mailbox even before pairing. Once paired, the row may show the computer’s name. **Configured** means the phone has mailbox settings. **Last sync** shows the last completed sync. If the phone needs a direct sync to refresh its settings, reconnect over LAN or Tailscale.

Admins can view mailbox usage, change the mailbox, or turn it off on the computer. Existing pairings remain valid. The public relay has space and request limits. You can also host one on Cloudflare Workers or Docker. [Relay deployment guide](../relay/README.md)

## Choose what the phone can see

| Permission | Devices | What it allows |
| --- | --- | --- |
| **Collect** | Phone, Mac, Windows | Upload its own records and conversation summaries. Receive corrections, deletions, voiceprint and retention settings. |
| **View** | Phone (default), Mac, Windows | Also read the shared timeline, day overview, projects and today’s drafts. Open a record to fetch its non-private text. |
| **Admin** | Mac, Windows | Manage devices, models and settings. View private records temporarily in memory. Requires an admin invite from the host that expires in five minutes. |

Change a phone’s permission or remove it in **Settings › Devices** on Mac or **Settings › Devices & connections › Devices** on Windows. Removing the phone stops future sync. Records already delivered stay on the host. The phone can then clear the old connection and keep recording locally.

Pairing the same phone with the same host again uses the permissions on the new invite. If the phone and host can verify the earlier pairing, the phone still receives deletion and summary-exclusion notices for its earlier transcripts.

## Use Android on its own

Recording, transcription and keys stay on the phone. For optional summaries, open **Settings › Advanced › Phone conversation summaries** (also shown on the Settings home when something needs attention) and choose an OpenAI-compatible service. Enabling it sends non-private transcripts to that service. Public endpoints require HTTPS. Local and LAN endpoints can use HTTP.

## How Android recording works

Android focuses exclusively on capturing spoken conversations when you are away from your computer. It does not read your screen, SMS, call logs, photos, files, location, or calendar.

- **Permissions**: Only Microphone, Camera (requested only when you tap Scan QR), Notifications (for the ongoing recording indicator), and system background keep-alive settings (checked under **Settings › Advanced › Background operation**, which also appears on the Settings home when something needs attention—helpful on customized Android skins such as HyperOS).
- **Starting and resuming**: Tap **Enable** on first launch to grant microphone permission and start recording. If the phone restarts or the system stops recording, open Tacit again to resume. You can stop recording in Settings or from the notification. The notification indicates whether Tacit is starting, recording, paused while audio plays through the speaker, or waiting for the microphone.
- **Smart filtering**:
  - **Speaker playback pause**: When your phone plays audio through its own speakers (videos, music, games), recording pauses automatically and notes it at the top of the page. Using headphones or Bluetooth keeps recording active.
  - **Music filter**: A local audio classifier (`ced-tiny`) filters out singing and music before speaker matching.
  - **Your voice threshold**: A conversation is only transcribed and uploaded when segments matched to your confirmed voice total at least 20 seconds. Unmatched clips are listed at the bottom of the day under **Untranscribed recordings** so you can listen, delete, or confirm and transcribe a clip within the retention window.
- **Voiceprint & chip acceleration**: Confirm your voice under **Settings › Advanced › Speech transcription** (all segments confirmed as you merge into a single **Me** entry where you can review or undo individual clips; other speakers simply appear as **Speaker N** / **Others**). On supported Snapdragon 8 Gen 3 devices, you can optionally enable **Chip-accelerated transcription** (Qualcomm QNN NPU) for faster, lower-power on-device transcription.

On the phone that recorded a conversation, expand a speaker's turn and tap a sentence to hear its original audio. You can also play it from the individual record. Playback is available for lines that can be matched to a retained clip. Overlapping or redacted lines show text only. The transcript stays readable after the original audio expires or is cleared. On an unpaired phone, use **Settings › Original audio retention**. If shortening the period would delete clips, Tacit asks you to confirm first.

## Connecting Mac to a standalone server

If you want a 24/7 background service on a Linux server or Windows PC with Docker instead of running it on your Mac:

1. Deploy the server following [Server deployment](server-deployment.md) and generate a 5-minute **Admin** invite link.
2. On Mac, open **Settings › Advanced › Background service**, click **Connect…** next to **Remote service**, and paste the invite link.
3. Tacit imports your Mac's non-Private raw records, notes, and corrections to the remote server while keeping your previous local database intact as a local backup until you choose to delete it.

You can switch back to local mode or reconnect to the saved remote service from the same page. Before reopening local history, Tacit checks the remote service for imported records you deleted, made Private, or excluded from summaries. If the remote service is too old to confirm exclusions, update it first, then retry the import or switch back.
