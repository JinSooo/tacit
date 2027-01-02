English | [简体中文](zh/troubleshooting.md)

# Troubleshooting Tacit

If you can’t open the app, [check the first launch steps](#tacit-wont-open-or-your-system-blocks-it). If the app opens, check [missing records](#records-or-a-source-are-missing), [summaries](#summaries-arent-updating) or [transcription](#a-recording-hasnt-been-transcribed).

On Mac and Windows, click **Report** next to a Timeline, summary, or transcription error. Review the draft, then click **Open in GitHub** or **Copy**. The preview works offline. You submit the issue yourself.

If the error has no **Report** button, include what happened and roughly when. For local diagnostics, open **Settings › Data & Maintenance › Diagnostics**, click **Preview and copy…**, review the contents, and click **Copy**. If the app won't open, start with what happened and when.

Keep your data directory, key backup, and links with access tokens private.

## Trace an operation

Open **Settings › Data & Maintenance › Diagnostics › Report a problem**. Choose the time range and operation type, then generate the report. The preview lists failures the Hub could trace. Expand **Operation history** to follow the steps of an individual operation. If evidence is incomplete, include the time and the step you saw when you report the issue.

If a device was offline, reconnect it to the same Hub and generate a fresh report for the original time range. The report can show the device queue, each delivery attempt and the Hub receipt. A successful retry remains visible alongside the earlier failure. Previously generated reports keep the evidence available at the time.

An administrator of the same Hub can retrieve a report by its ID. To share it with someone else, review the preview and use **Copy report** to send them the JSON yourself. When the Hub is unreachable, the local diagnostics preview remains available.

## Tacit won't open or your system blocks it

Installation blocked? Check that the installer came from a source listed on the [Tacit download page](https://tacit.jinso.top/en/download/). If you’re unsure, download it again.

On Android, the system may ask whether your browser or file manager can install apps. After checking the source, grant permission and return to the installer. See [Install the APK](android-and-sync.md#1-install-tacit).

On Mac, drag Tacit from the disk image to Applications and open it from there. If macOS says it can't verify the developer, open **System Settings › Privacy & Security**, click **Open Anyway** under Security, and follow the prompts. Include the macOS message and Tacit version in your report. [Apple's instructions for opening the app](https://support.apple.com/en-us/102445)

On Windows, run `Tacit-<version>-setup.exe`. If Windows SmartScreen warns about an unrecognized app, confirm that you downloaded it from the project release page, click **More info**, and choose **Run anyway**. Tacit 1.1.0 and earlier also require the Microsoft Edge WebView2 Runtime (already installed on Windows 11 and most updated Windows 10 systems). See the [Windows guide](windows.md) for setup details.

## The Background service won't start

Check the **Setup checklist** at the top of the Timeline. While the service is starting, it shows **Preparing the background service…**. If preparation fails, it shows the reason along with **Prepare again** and **Open log folder**. Try **Prepare again** first. If it still fails, include the message and your diagnostics in your report, and keep the full logs on your computer.

## Records or a source are missing

For a gap earlier in the day, open **Settings › Data & Maintenance › Diagnostics › Report a problem**, choose **Capture state** and **Custom range**, and enter the local start and end times. Each device shows its last observed pause, source and permission states before the range, followed by observations inside it. For example, a microphone permission denial observed at 10:15 can explain missing recordings from that point. If a device was offline, generate a fresh report after it reconnects. An unobserved period or a marked gap leaves the cause uncertain.

Open **Settings › Sources** and select the missing source (Screen activity, Screen text, and Browser are under **Screen and web**). Check whether it's on, what permissions it has, its status, and when it last ran. You can also open **All records for this day** on the Timeline and check whether there are records for that time. On Windows, Chinese screen text requires the Windows Simplified Chinese text-recognition language pack (see the [Windows guide](windows.md)). If you haven’t added **WeChat conversations**, open **Source plugins** and click **Add and enable** next to it. Include the source name and its status in your report.

## My Mac and Windows computer show different records

Check that both computers use the same hub. Offline search covers downloaded text and locally queued records. Private text, screen and browser bodies need a live connection. Reconnect directly to the same hub to finish downloading history. On Windows, let pending records finish uploading before switching to a different hub.

If Tacit asks you to update before editing or deleting, update both the computer and its hub. If someone has already changed the record, open the latest version and compare it with your draft before trying again. To move the shared library to a new host, follow the [hub handoff steps](server-deployment.md#move-the-shared-hub-between-computers).

## Another device cannot connect to MCP

1. On the computer that stores the records, open **Settings › AI › MCP server URL**. Check for an active key and an HTTPS URL under **Other devices**. Both devices need access to each other on the same Tailscale network. Use Tailscale 1.52 or later on the host and enable HTTPS for the network.
2. Choose Streamable HTTP in the other device's MCP client. Enter the full HTTPS URL and the Bearer token. The local URL works on the host or through an SSH tunnel. Opening the URL in a browser cannot test an MCP connection. If you get a 401 response, check for a mistyped or revoked key.
3. If a proxy resets the connection, check DNS on the connecting device. On Windows, run `Resolve-DnsName orchard.example.ts.net -Type A` in PowerShell. Replace the sample name with the hostname from your URL, omitting the port and path. Compare the result with the host's address in Tailscale. If the proxy returns a synthetic address, direct only your private network's DNS suffix (for example, `.example.ts.net`) to [Tailscale MagicDNS](https://tailscale.com/docs/reference/faq/dns-resolv-conf). Windows supports [DNS rules for specific names](https://learn.microsoft.com/windows-server/networking/dns/name-resolution-policy-table). Keep the HTTPS hostname and certificate checks. If you cannot change the proxy, try [SSH forwarding](ai-tools-and-models.md#connect-by-url-on-this-computer-or-another-device).

## An AI search missed a record

In **Settings › Data & Maintenance › Run log**, open the search entry to see how many original records that page returned. A page can contain only tasks or projects. Check any later pages, then search for a shorter phrase within the same dates, source and device. If you find the intended record, check that the hub had already received it when the AI searched. Older log entries may lack the original-record count.

## Summaries aren't updating

1. Check the **Setup checklist** at the top of the Timeline. It opens automatically on first launch and shows what needs attention, such as neither Claude Code nor Codex being installed, an invalid key, or a usage limit. You can click **Test connection** right from the checklist.
2. Select the current service under **Settings › AI › AI processing**. For an error, click **View reason** to see details locally. Use **Test connection** when available. The checklist hides this button while waiting for the first summary. Click **Save** after changing models.
3. On Mac, if you use a proxy, Tacit uses the macOS HTTP/HTTPS system proxy automatically. PAC auto-proxy isn't supported yet—switch your proxy app to System Proxy / Global or TUN mode and test again.

Use **Report** beside a summary failure on the Timeline. If it’s unavailable, use the local diagnostics preview in **Settings › Data & Maintenance › Diagnostics**. Keep the details from **View reason** on your computer.

## A recording hasn't been transcribed

**On Android**, check the home screen first. If Tacit asks for microphone access, grant it and turn on recording. If the speech models are missing, tap **Download** (about 280 MB). If that fails, read the reason and tap **Retry** in the same spot. When **Is this your voice?** appears, listen and confirm your voice. The first prompt takes about 45 seconds of speech from the same voice. For clips that are still on your phone, open **Untranscribed recordings** at the bottom of the day. See [the Android guide](android-and-sync.md#use-android-on-its-own) for the full sequence.

**On Mac**, open **Settings › Sources › Recording** and check microphone access, the input device and the transcription queue. The menu bar identifies an interrupted input. Recording settings show the latest interruption and recovery for each input in this session. Updates, relaunches and wake preserve your recording choice and pause deadline. After repeated start failures, turn recording off and on to retry. Audio missed during an interruption cannot be recovered.

**On Windows**, open **Settings › Sources › Recording** and check microphone access, the input device and the transcription queue.

If the Timeline asks you to confirm your voice, do that first. Include the recording time, whether you were in a meeting and the queue status in your report.

## The timeline keeps flickering

Don't quit Tacit after it flickers. Open **Settings › Data & Maintenance › Diagnostics** and click "Preview and copy…". The "Main window reloads" section counts how often the page reloaded since Tacit opened, including the most in a single minute. It resets when Tacit quits. Include it in your report, ideally with a screen recording of the flicker.

## Tacit crashes

On Mac, open **Console**, select **Crash Reports** in the sidebar, and find the Tacit `.ips` file by time. Describe what you did just before the crash. If you need to share the report, check it for personal paths and other private details first. [Apple's guide to crash reports](https://support.apple.com/guide/console/cnsl664be99a/mac)

On Windows, describe what you did just before the crash and include your diagnostics from **Settings › Data & Maintenance › Diagnostics** (or check `%LOCALAPPDATA%\tacit-data\logs\` for recent error lines, reviewing for personal paths before sharing).
