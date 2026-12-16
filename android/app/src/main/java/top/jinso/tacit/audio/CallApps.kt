package top.jinso.tacit.audio

import android.Manifest
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Process
import android.telecom.TelecomManager

/** UID and installation time are a snapshot for this opt-in, never a durable authorization. */
internal data class CallApp(val packageName: String, val uid: Int, val title: String, val installedAt: Long)

internal object CallApps {
    // Package visibility alone (e.g. assistants in the main manifest) never grants recording access.
    val supported = setOf(
        "com.tencent.mm", "com.tencent.wework", "com.tencent.mobileqq", "com.tencent.wemeet.app",
        "com.ss.android.lark", "com.alibaba.android.rimet", "com.huawei.CloudLink", "com.tencent.voov",
        "us.zoom.videomeetings", "com.microsoft.teams", "com.larksuite.suite", "com.google.android.apps.tachyon",
        "com.cisco.wx2.android", "com.Slack", "com.discord", "org.telegram.messenger", "com.whatsapp",
        "com.whatsapp.w4b", "org.thoughtcrime.securesms", "org.jitsi.meet",
    )

    /** Freeze exactly the eligible clients installed at opt-in. Never enumerate unrelated apps. */
    fun installed(context: Context): List<CallApp> {
        val pm = context.packageManager
        val dialer = runCatching { context.getSystemService(TelecomManager::class.java)?.defaultDialerPackage }.getOrNull()
        return supported.filterNot { it == dialer }.mapNotNull { name ->
            runCatching {
                val info = pm.getPackageInfo(name, PackageManager.GET_PERMISSIONS)
                val app = info.applicationInfo ?: return@runCatching null
                // A shared UID cannot isolate an app's audio from another package.
                @Suppress("DEPRECATION")
                if (info.sharedUserId != null || app.uid == Process.myUid() ||
                    app.uid < Process.FIRST_APPLICATION_UID || !app.enabled ||
                    app.flags and ApplicationInfo.FLAG_SUSPENDED != 0 ||
                    info.requestedPermissions?.contains(Manifest.permission.RECORD_AUDIO) != true) return@runCatching null
                val label = app.loadLabel(pm).toString().lineSequence().first().trim().take(64)
                    .filterNot { it.isISOControl() || it in '\u202A'..'\u202E' || it in '\u2066'..'\u2069' }
                CallApp(name, app.uid, label.ifBlank { name }, info.firstInstallTime)
            }.getOrNull()
        }
    }

    fun stillInstalled(context: Context, app: CallApp): Boolean = runCatching {
        if (app.packageName !in supported) return false
        val info = context.packageManager.getPackageInfo(app.packageName, 0)
        val current = info.applicationInfo ?: return false
        @Suppress("DEPRECATION")
        info.sharedUserId == null && current.enabled && current.uid == app.uid && info.firstInstallTime == app.installedAt &&
            current.flags and ApplicationInfo.FLAG_SUSPENDED == 0
    }.getOrDefault(false)
}
