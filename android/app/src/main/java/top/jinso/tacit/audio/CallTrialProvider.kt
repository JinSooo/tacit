package top.jinso.tacit.audio

import android.content.ContentProvider
import android.content.ContentValues
import android.content.pm.ProviderInfo
import android.database.Cursor
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.os.Process
import android.system.Os
import android.system.OsConstants
import android.system.StructTimeval
import androidx.annotation.RequiresApi
import java.io.Closeable
import java.io.FileInputStream
import java.io.FileOutputStream
import top.jinso.tacit.BuildConfig

private const val AUTHORITY = BuildConfig.APPLICATION_ID + ".calltrial"
private const val METHOD = "call-session"
private const val PIPE = "pipe"
private const val TARGETS = "targets"

/** Binder supplies the caller identity and transfers one end of an anonymous on-device pipe.
 * Neither process opens a listening socket. No audio passes through the PC or the provider.
 */
class CallTrialProvider : ContentProvider() {
    internal companion object {
        @Volatile var accept: ((ParcelFileDescriptor) -> IntArray?)? = null
    }

    override fun call(method: String, arg: String?, extras: Bundle?): Bundle? {
        if (Binder.getCallingUid() != 2000 || method != METHOD || android.os.Build.VERSION.SDK_INT < 34) return null
        val end = extras?.getParcelable(PIPE, ParcelFileDescriptor::class.java) ?: return null
        var accepted = false
        try {
            val uids = accept?.invoke(end) ?: return null
            accepted = true
            return Bundle().apply { putIntArray(TARGETS, uids) }
        } finally {
            if (!accepted) end.close()
        }
    }

    override fun onCreate() = true
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
}

internal class TrialPipe(private val end: ParcelFileDescriptor) : Closeable {
    val inputStream = FileInputStream(end.fileDescriptor)
    val outputStream = FileOutputStream(end.fileDescriptor)

    override fun close() = end.close()
}

/** Same provider lookup as Android's shell 'content call', with a file descriptor instead of text. */
@RequiresApi(34)
internal fun connectRecorder(block: (TrialPipe, Set<Int>) -> Unit) {
    check(Process.myUid() == 2000)
    val am = Class.forName("android.app.ActivityManager").getMethod("getService").invoke(null)
    val type = Class.forName("android.app.IActivityManager")
    val token = Binder()
    val holder = type.getMethod("getContentProviderExternal", String::class.java, Integer.TYPE,
        IBinder::class.java, String::class.java).invoke(am, AUTHORITY, 0, token, "TacitTrial")
        ?: error("Tacit recording provider unavailable")
    val (here, there) = ParcelFileDescriptor.createSocketPair()
    here.use { local ->
        val target = there.use { other ->
            try {
                // Set both timeouts in the creating process. The app may read/write the
                // transferred endpoint but SELinux does not permit it to change socket options.
                val timeout = StructTimeval.fromMillis(3_000)
                for (end in listOf(local, other)) {
                    for (option in listOf(OsConstants.SO_RCVTIMEO, OsConstants.SO_SNDTIMEO)) {
                        Os.setsockoptTimeval(end.fileDescriptor, OsConstants.SOL_SOCKET, option, timeout)
                    }
                }
                val info = holder.javaClass.getField("info").get(holder) as ProviderInfo
                check(info.packageName == BuildConfig.APPLICATION_ID && info.name == CallTrialProvider::class.java.name)
                val provider = holder.javaClass.getField("provider").get(holder)
                val source = android.content.AttributionSource.Builder(Process.myUid())
                    .setPackageName("com.android.shell").build()
                val call = Class.forName("android.content.IContentProvider").getMethod("call",
                    source.javaClass, String::class.java, String::class.java, String::class.java, Bundle::class.java)
                val extras = Bundle().apply { putParcelable(PIPE, other) }
                val result = call.invoke(provider, source, AUTHORITY, METHOD, null, extras) as? Bundle
                val ids = checkNotNull(result?.getIntArray(TARGETS)) { "Trial unavailable" }
                check(ids.isNotEmpty() && ids.all { it > 0 })
                ids.toSet().also { check(it.size == ids.size) }
            } finally {
                type.getMethod("removeContentProviderExternalAsUser", String::class.java, IBinder::class.java,
                    Integer.TYPE).invoke(am, AUTHORITY, token, 0)
            }
        }
        block(TrialPipe(local), target)
    }
}
