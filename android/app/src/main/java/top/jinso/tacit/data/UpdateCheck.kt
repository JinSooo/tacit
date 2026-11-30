package top.jinso.tacit.data

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean

/** The newest Android build listed in the website's `latest.json`. */
data class AppUpdate(
    val version: String,
    val page: String,
    val apk: String? = null,
    val sha256: String? = null,
) {
    /** True when the feed carries both an HTTPS APK URL and its SHA-256 digest for in-app install. */
    val canInstallInApp: Boolean get() = apk != null && sha256 != null
}

object UpdateManifest {
    const val URL = "https://tacit.jinso.top/latest.json"
    private val SHA256_REGEX = Regex("^[0-9a-fA-F]{64}$")

    /**
     * Accepts `{"android":{"version":"x.y.z","url":"https://…","apk":"https://…","sha256":"<64 hex>"}}`
     * newer than [current]. `apk` and `sha256` are optional; if either is missing or invalid, both are
     * dropped so the client falls back cleanly to opening [page].
     */
    fun newer(current: String?, body: String): AppUpdate? {
        val parts = current?.let(::components) ?: return null
        val android = runCatching { JSONObject(body).getJSONObject("android") }.getOrNull() ?: return null
        val version = android.optString("version")
        val url = android.optString("url")
        val latest = components(version) ?: return null
        if (!isHttpsUrl(url)) return null
        val order = compare(latest, parts)
        if (order <= 0) return null

        val rawApk = android.optString("apk").takeIf { it.isNotBlank() }
        val rawSha = android.optString("sha256").takeIf { it.isNotBlank() }
        val inApp = rawApk != null && rawSha != null && isHttpsUrl(rawApk) && SHA256_REGEX.matches(rawSha)
        return AppUpdate(
            version = version,
            page = url,
            apk = if (inApp) rawApk else null,
            sha256 = if (inApp) rawSha!!.lowercase() else null,
        )
    }

    internal fun isHttpsUrl(url: String): Boolean {
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        return uri.scheme == "https" && !uri.host.isNullOrEmpty()
    }

    internal fun compare(a: List<Int>, b: List<Int>): Int =
        a.zip(b).firstOrNull { (x, y) -> x != y }?.let { (x, y) -> x.compareTo(y) } ?: 0

    /** `0.7.1` → [0, 7, 1, 0]; non-numeric versions (dev builds) return null. */
    internal fun components(version: String): List<Int>? {
        val pieces = version.split(".")
        if (pieces.size !in 1..4) return null
        val numbers = pieces.map { piece ->
            if (piece.isEmpty() || !piece.all { it in '0'..'9' }) return null
            piece.toIntOrNull() ?: return null
        }
        return numbers + List(4 - numbers.size) { 0 }
    }

    internal fun sha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(65_536)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                digest.update(buffer, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}

/**
 * Reads `latest.json` at most once a day while the app is open; a newer Android build shows one line on the
 * timeline and can be downloaded, SHA-256 verified, and handed to the system installer in-app.
 * Requests carry no cookies and no device details, and background check failures stay quiet until the next try.
 */
class UpdateCheck(private val appContext: Context, private val current: String) {
    enum class Manual { CHECKING, UP_TO_DATE, FAILED }

    sealed interface Install {
        data object Idle : Install
        data class Downloading(val percent: Int?) : Install
        data object NeedsPermission : Install
        data object Failed : Install
    }

    data class State(
        val latest: AppUpdate? = null,
        val skipped: String? = null,
        val manual: Manual? = null,
        val install: Install = Install.Idle,
    ) {
        /** What the timeline offers: the newest build unless the user skipped that version. */
        val available: AppUpdate? get() = latest?.takeIf { it.version != skipped }
    }

    private val prefs = appContext.getSharedPreferences("update", Context.MODE_PRIVATE)
    private val mutable = MutableStateFlow(State(skipped = prefs.getString(SKIPPED, null)))
    val state: StateFlow<State> = mutable.asStateFlow()
    private val downloading = AtomicBoolean(false)

    private val updatesDir: File get() = File(appContext.cacheDir, "updates")
    private fun apkFile(version: String): File = File(updatesDir, "Tacit-$version.apk")

    /** Called whenever the timeline opens. */
    suspend fun checkIfDue() {
        withContext(Dispatchers.IO) { pruneOldApks() }
        prefs.getString(BODY, null)?.let(::apply)
        if (System.currentTimeMillis() - prefs.getLong(CHECKED_AT, 0) >= DAY_MS) fetch()
    }

    /** The settings button: check now regardless of the last check and keep the result on that line. */
    suspend fun checkNow() {
        if (mutable.value.manual == Manual.CHECKING) return
        mutable.update { it.copy(manual = Manual.CHECKING) }
        val ok = fetch()
        mutable.update { it.copy(manual = if (!ok) Manual.FAILED else if (it.latest == null) Manual.UP_TO_DATE else null) }
    }

    /** Leaving Settings drops the last manual result so the button is back next time; otherwise "Up to date" stuck until restart. */
    fun clearManual() {
        mutable.update { if (it.manual == Manual.CHECKING) it else it.copy(manual = null) }
    }

    fun skip() {
        val version = mutable.value.latest?.version ?: return
        prefs.edit().putString(SKIPPED, version).apply()
        mutable.update { it.copy(skipped = version, install = Install.Idle) }
    }

    /**
     * Downloads the APK if not already cached & verified, checks the system "install unknown apps"
     * permission, and either launches the installer or guides the user to grant it.
     * Falls back to opening the Release page when the feed does not include an APK URL + SHA-256.
     */
    suspend fun startUpdate(context: Context) {
        val update = mutable.value.latest ?: return
        if (!update.canInstallInApp) {
            openPage(context, update.page)
            return
        }
        val expectedSha = update.sha256!!
        val apkUrl = update.apk!!
        if (!downloading.compareAndSet(false, true)) return
        try {
            val target = apkFile(update.version)
            val cachedOk = withContext(Dispatchers.IO) {
                target.isFile && runCatching { UpdateManifest.sha256Hex(target) == expectedSha }.getOrDefault(false)
            }
            if (!cachedOk) {
                mutable.update { it.copy(install = Install.Downloading(null)) }
                val ok = downloadAndVerify(apkUrl, expectedSha, target)
                if (!ok) {
                    mutable.update { it.copy(install = Install.Failed) }
                    return
                }
            }
            launchInstallerOrPermission(context, target)
        } finally {
            downloading.set(false)
        }
    }

    /** After returning from the system "install unknown apps" screen, continue installing automatically. */
    suspend fun resumePendingInstall(context: Context) {
        if (mutable.value.install != Install.NeedsPermission) return
        if (!context.packageManager.canRequestPackageInstalls()) return
        val update = mutable.value.latest ?: return
        val expectedSha = update.sha256 ?: return
        val target = apkFile(update.version)
        val valid = withContext(Dispatchers.IO) {
            target.isFile && runCatching { UpdateManifest.sha256Hex(target) == expectedSha }.getOrDefault(false)
        }
        if (!valid) {
            mutable.update { it.copy(install = Install.Failed) }
            return
        }
        launchInstallerOrPermission(context, target)
    }

    private suspend fun launchInstallerOrPermission(context: Context, apk: File) {
        withContext(Dispatchers.Main) {
            if (!context.packageManager.canRequestPackageInstalls()) {
                mutable.update { it.copy(install = Install.NeedsPermission) }
                val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                runCatching { context.startActivity(intent) }.onFailure {
                    mutable.update { it.copy(install = Install.Failed) }
                }
                return@withContext
            }
            val uri = runCatching {
                FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
            }.getOrNull()
            if (uri == null) {
                mutable.update { it.copy(install = Install.Failed) }
                return@withContext
            }
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            runCatching {
                context.startActivity(intent)
                mutable.update { it.copy(install = Install.Idle) }
            }.onFailure {
                mutable.update { it.copy(install = Install.Failed) }
            }
        }
    }

    private suspend fun downloadAndVerify(url: String, expectedSha: String, target: File): Boolean = withContext(Dispatchers.IO) {
        val dir = updatesDir
        if (!dir.exists() && !dir.mkdirs()) return@withContext false
        val part = File(dir, "${target.name}.part")
        part.delete()
        var connection: HttpURLConnection? = null
        try {
            connection = openHttpsFollowingRedirects(url) ?: return@withContext false
            val total = connection.contentLengthLong.takeIf { it > 0 && it <= MAX_APK_BYTES }
            val digest = MessageDigest.getInstance("SHA-256")
            var written = 0L
            var lastPercent = -1
            connection.inputStream.use { input ->
                part.outputStream().use { output ->
                    val buffer = ByteArray(65_536)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        written += n
                        if (written > MAX_APK_BYTES) return@withContext false
                        output.write(buffer, 0, n)
                        digest.update(buffer, 0, n)
                        if (total != null) {
                            val pct = ((written * 100L) / total).toInt().coerceIn(0, 100)
                            if (pct != lastPercent && (pct - lastPercent >= 2 || pct == 100)) {
                                lastPercent = pct
                                mutable.update { it.copy(install = Install.Downloading(pct)) }
                            }
                        }
                    }
                }
            }
            val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
            if (actualSha != expectedSha) {
                part.delete()
                return@withContext false
            }
            if (target.exists()) target.delete()
            if (!part.renameTo(target)) {
                part.delete()
                return@withContext false
            }
            // Remove older cached APKs once the new verified file is in place.
            dir.listFiles()?.forEach { file ->
                if (file.name != target.name) file.delete()
            }
            true
        } catch (_: Exception) {
            part.delete()
            false
        } finally {
            connection?.disconnect()
        }
    }

    private fun openHttpsFollowingRedirects(startUrl: String): HttpURLConnection? {
        var current = startUrl
        repeat(MAX_REDIRECTS + 1) {
            if (!UpdateManifest.isHttpsUrl(current)) return null
            val conn = URI(current).toURL().openConnection() as HttpURLConnection
            conn.useCaches = false
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 20_000
            conn.readTimeout = 60_000
            conn.setRequestProperty("User-Agent", "Tacit")
            val code = conn.responseCode
            if (code == HttpURLConnection.HTTP_OK) return conn
            if (code in setOf(301, 302, 303, 307, 308)) {
                val location = conn.getHeaderField("Location")
                conn.disconnect()
                if (location.isNullOrBlank()) return null
                current = runCatching { URI(current).resolve(location).toString() }.getOrNull() ?: return null
            } else {
                conn.disconnect()
                return null
            }
        }
        return null
    }

    private fun pruneOldApks() {
        if (downloading.get()) return
        val dir = updatesDir
        if (!dir.isDirectory) return
        val currentParts = UpdateManifest.components(current)
        dir.listFiles()?.forEach { file ->
            if (file.name.endsWith(".part")) {
                file.delete()
                return@forEach
            }
            val match = Regex("^Tacit-(.+)\\.apk$").matchEntire(file.name)
            val fileParts = match?.groupValues?.get(1)?.let(UpdateManifest::components)
            if (fileParts == null || (currentParts != null && UpdateManifest.compare(fileParts, currentParts) <= 0)) {
                file.delete()
            }
        }
    }

    private fun openPage(context: Context, page: String) {
        runCatching {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(page))
            if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
        }
    }

    private suspend fun fetch(): Boolean {
        val body = withContext(Dispatchers.IO) {
            runCatching {
                val connection = URI(UpdateManifest.URL).toURL().openConnection() as HttpURLConnection
                try {
                    connection.useCaches = false
                    connection.connectTimeout = 15_000
                    connection.readTimeout = 15_000
                    connection.setRequestProperty("User-Agent", "Tacit")
                    if (connection.responseCode != 200) return@runCatching null
                    val bytes = connection.inputStream.use { input ->
                        val out = java.io.ByteArrayOutputStream()
                        val buffer = ByteArray(4096)
                        while (out.size() <= LIMIT) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            out.write(buffer, 0, n)
                        }
                        out.toByteArray()
                    }
                    if (bytes.size > LIMIT) null else String(bytes, Charsets.UTF_8)
                } finally { connection.disconnect() }
            }.getOrNull()
        } ?: return false
        prefs.edit().putLong(CHECKED_AT, System.currentTimeMillis()).putString(BODY, body).apply()
        apply(body)
        return true
    }

    private fun apply(body: String) {
        val latest = UpdateManifest.newer(current, body)
        mutable.update { prev ->
            val resetInstall = prev.latest?.version != latest?.version
            prev.copy(latest = latest, install = if (resetInstall) Install.Idle else prev.install)
        }
    }

    private companion object {
        const val SKIPPED = "skippedVersion"
        const val CHECKED_AT = "checkedAt"
        const val BODY = "body"
        const val LIMIT = 16 * 1024
        const val MAX_APK_BYTES = 256L * 1024L * 1024L
        const val MAX_REDIRECTS = 5
        const val DAY_MS = 24 * 3600 * 1000L
    }
}
