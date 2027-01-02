package top.jinso.tacit.backup

import java.io.IOException
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Base64
import java.util.Locale
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import org.json.JSONObject

internal enum class CloudIssue { ADDRESS, ACCESS, FULL, OFFLINE, MISSING, INVALID, CHANGED, BUSY, LOCAL, OUTPUT, LIMITED, UNSUPPORTED, PARTIAL, AUDIO_CLEANUP }
internal class CloudFailure(val issue: CloudIssue, val writeRejected: Boolean = false) : IOException(issue.name)
internal fun cloudCheck(ok: Boolean, issue: CloudIssue = CloudIssue.INVALID) {
    if (!ok) throw CloudFailure(issue)
}

internal fun ByteArray.hexText(): String = buildString(size * 2) {
    val symbols = "0123456789abcdef"
    for (b in this@hexText) {
        append(symbols[(b.toInt() and 255) ushr 4])
        append(symbols[b.toInt() and 15])
    }
}
internal fun sha256(value: ByteArray) = MessageDigest.getInstance("SHA-256").digest(value)
internal fun hmac(key: ByteArray, value: String) = Mac.getInstance("HmacSHA256").run {
    init(SecretKeySpec(key, "HmacSHA256"))
    doFinal(value.toByteArray())
}

internal enum class Provider { S3, WEBDAV }

// Credentials are only serialized into the phone's SQLCipher vault.
internal class CloudAccount(
    val provider: Provider, val endpoint: String, val user: String, val password: String,
    val bucket: String = "", val region: String = "",
    val preset: BackupPreset = BackupPreset.valueOf(provider.name),
) {
    fun base(): URI {
        val uri = try { URI(endpoint) } catch (_: Exception) { throw CloudFailure(CloudIssue.ADDRESS) }
        fun valid(value: String, max: Int) = value.isNotBlank() && value.length <= max && value.none { it.isISOControl() }
        cloudCheck(valid(endpoint, 2048) && uri.scheme == "https" && !uri.host.isNullOrBlank() && uri.rawUserInfo == null &&
            uri.rawQuery == null && uri.rawFragment == null && uri.port in -1..65535 && uri.port != 0 &&
            uri.normalize() == uri && valid(user, 512) && valid(password, 2048), CloudIssue.ADDRESS)
        if (preset == BackupPreset.PAN123) {
            cloudCheck(provider == Provider.WEBDAV, CloudIssue.ADDRESS)
            checkPan123Base(uri)
        }
        if (provider == Provider.WEBDAV) {
            cloudCheck(':' !in user, CloudIssue.ADDRESS)
            return URI(uri.toASCIIString().trimEnd('/') + "/")
        }
        cloudCheck(uri.path in listOf("", "/") && bucket.matches(Regex("[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]")) &&
            ".." !in bucket && region.matches(Regex("[a-z0-9-]{1,63}")), CloudIssue.ADDRESS)
        return URI("https://" + uri.rawAuthority.lowercase(Locale.ROOT) + "/" + bucket + "/")
    }

    fun localJson(): JSONObject = JSONObject().put("provider", provider.name).put("endpoint", endpoint)
        .put("user", user).put("password", password).put("bucket", bucket).put("region", region)
        // Older versions call valueOf on preset. They can still use this WebDAV account.
        .put("preset", if (preset == BackupPreset.PAN123) Provider.WEBDAV.name else preset.name)
        .apply { if (preset == BackupPreset.PAN123) put("webdavPreset", "pan123") }

    companion object {
        fun fromLocal(data: JSONObject) = CloudAccount(Provider.valueOf(data.getString("provider")), data.getString("endpoint"),
            data.getString("user"), data.getString("password"), data.getString("bucket"), data.getString("region"),
            if (data.optString("webdavPreset") == "pan123") BackupPreset.PAN123
            else BackupPreset.valueOf(data.optString("preset", data.getString("provider"))))
            .also { if (it.preset == BackupPreset.PAN123) it.base() }
    }
}

private val signingClock = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'", Locale.ROOT).withZone(ZoneOffset.UTC)

// Path-style S3. Bucket names and the flat object names have no escaping. Only validated B2 version IDs may appear in a query.
internal fun s3Headers(account: CloudAccount, uri: URI, method: String, body: ByteArray, now: Instant): Map<String, String> {
    val time = signingClock.format(now)
    val day = time.take(8)
    val scope = "$day/" + account.region + "/s3/aws4_request"
    val host = if (uri.port == 443) uri.host else uri.rawAuthority
    val hash = sha256(body).hexText()
    val signed = "host;x-amz-content-sha256;x-amz-date"
    val canonical = "$method\n" + uri.rawPath + "\n" + uri.rawQuery.orEmpty() + "\nhost:$host\nx-amz-content-sha256:$hash\nx-amz-date:$time\n\n$signed\n$hash"
    val toSign = "AWS4-HMAC-SHA256\n$time\n$scope\n" + sha256(canonical.toByteArray()).hexText()
    val signing = listOf(day, account.region, "s3", "aws4_request").fold(("AWS4" + account.password).toByteArray()) { key, part ->
        try { hmac(key, part) } finally { key.fill(0) }
    }
    val signature = try { hmac(signing, toSign).hexText() } finally { signing.fill(0) }
    return mapOf("x-amz-date" to time, "x-amz-content-sha256" to hash, "Authorization" to
        "AWS4-HMAC-SHA256 Credential=" + account.user + "/$scope, SignedHeaders=$signed, Signature=$signature")
}

internal class RemoteBytes(
    val bytes: ByteArray, val tag: String? = null, val length: Long = bytes.size.toLong(), val version: String? = null,
    val weakTag: Boolean = false,
)
internal interface PhoneStorage {
    fun canDelete(obj: RemoteBytes) = obj.tag != null
    fun delete(name: String, tag: String, version: String?)
    fun read(name: String, limit: Int, head: Boolean = false): RemoteBytes?
    fun put(name: String, bytes: ByteArray, priorTag: String? = null, create: Boolean = false,
        beforeRetry: (() -> Unit)? = null)
}

internal class HttpPhoneStorage(
    private val account: CloudAccount,
    private val open: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
) : PhoneStorage {
    private val base = account.base()
    override fun read(name: String, limit: Int, head: Boolean) = request(if (head) "HEAD" else "GET", name, limit)
    override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
        try { request("PUT", name, 0, bytes, priorTag, create) }
        catch (e: CloudFailure) {
            // Only this phone writes its private index. On an explicit rejection
            // of conditional PUT, recheck the previous version before retrying.
            if (!b2 || !e.writeRejected || e.issue != CloudIssue.UNSUPPORTED ||
                !name.endsWith("-index") || (!create && priorTag == null)) throw e
            // The conditional PUT was refused and no replacement has been sent yet.
            val prior = try { read(name, 0, true) }
            catch (failure: CloudFailure) { throw CloudFailure(failure.issue, writeRejected = true) }
            val unchanged = if (create) prior == null else prior?.tag == priorTag
            if (!unchanged) throw CloudFailure(CloudIssue.CHANGED, writeRejected = true)
            // The HEAD round trip can outlive the selection used for the rejected PUT.
            beforeRetry?.invoke()
            request("PUT", name, 0, bytes)
        }
    }

    override fun canDelete(obj: RemoteBytes) = obj.tag != null && (!b2 || obj.version != null)
    override fun delete(name: String, tag: String, version: String?) {
        cloudCheck(name.matches(Regex("tacit-phone-v1-[a-f0-9]{32}-(text|point|pcm)-[a-f0-9]{64}")))
        cloudCheck(tag.matches(strongTag))
        if (b2) {
            cloudCheck(version != null && version.matches(versionId), CloudIssue.UNSUPPORTED)
            val prior = read(name, 0, true)
            cloudCheck(prior?.tag == tag && prior.version == version, CloudIssue.CHANGED)
        }
        request("DELETE", name, 0, priorTag = if (b2) null else tag, version = version)
    }

    private val strongTag = Regex("\"[!#-~]{1,192}\"")
    private val b2 = account.provider == Provider.S3 && base.host.endsWith(".backblazeb2.com")
    private val versionId = Regex("[A-Za-z0-9_-]{1,256}")

    private fun request(method: String, name: String, limit: Int, body: ByteArray? = null,
                        priorTag: String? = null, create: Boolean = false, version: String? = null): RemoteBytes? {
        require(name.matches(Regex("[a-z0-9-]{1,160}")))
        val uri = if (method == "DELETE" && b2) {
            cloudCheck(version != null && version.matches(versionId), CloudIssue.UNSUPPORTED)
            base.resolve("$name?versionId=$version")
        } else base.resolve(name)
        val c = open(uri.toURL())
        try {
            c.instanceFollowRedirects = false
            c.useCaches = false
            c.requestMethod = method
            c.connectTimeout = 15_000
            c.readTimeout = 45_000
            c.setRequestProperty("Accept-Encoding", "identity")
            c.setRequestProperty("Cache-Control", "no-cache")
            if (account.provider == Provider.S3) {
                s3Headers(account, uri, method, body ?: byteArrayOf(), Instant.now()).forEach { (key, value) ->
                    c.setRequestProperty(key, value)
                }
            } else {
                val auth = Base64.getEncoder().encodeToString((account.user + ":" + account.password).toByteArray())
                c.setRequestProperty("Authorization", "Basic $auth")
            }
            if (priorTag != null) c.setRequestProperty("If-Match", priorTag)
            if (body != null) {
                c.doOutput = true
                if (create) c.setRequestProperty("If-None-Match", "*")
                c.setRequestProperty("Content-Type", "application/octet-stream")
                c.setFixedLengthStreamingMode(body.size)
                c.outputStream.use { it.write(body) }
            }
            fun refused(issue: CloudIssue): Nothing = throw CloudFailure(issue, writeRejected = method == "PUT")
            when (val status = c.responseCode) {
                404 -> if (method in listOf("GET", "HEAD")) return null else refused(CloudIssue.ADDRESS)
                423 -> refused(CloudIssue.OFFLINE)
                429 -> refused(CloudIssue.LIMITED)
                501 -> refused(CloudIssue.UNSUPPORTED)
                401, 403 -> refused(CloudIssue.ACCESS)
                412, 409 -> refused(CloudIssue.CHANGED)
                507, 413 -> refused(CloudIssue.FULL)
                400, 405 -> refused(CloudIssue.ADDRESS)
                in 300..399 -> throw CloudFailure(CloudIssue.ADDRESS)
                else -> cloudCheck(when (method) {
                    "PUT" -> status in listOf(200, 201, 204)
                    "DELETE" -> status == 200 || status == 204
                    else -> status == 200
                }, CloudIssue.OFFLINE)
            }
            val validator = c.getHeaderField("ETag")
            val tag = validator?.takeIf { it.matches(strongTag) }
            val objectVersion = if (b2) c.getHeaderField("x-amz-version-id")?.takeIf { it.matches(versionId) } else null
            if (method != "GET") return RemoteBytes(byteArrayOf(), tag, c.contentLengthLong, objectVersion)
            cloudCheck(c.contentLengthLong <= limit)
            val out = ByteArrayOutputStream()
            c.inputStream.use { stream ->
                val buffer = ByteArray(32768)
                while (true) {
                    val n = stream.read(buffer)
                    if (n < 0) break
                    cloudCheck(n <= limit - out.size())
                    out.write(buffer, 0, n)
                }
            }
            return RemoteBytes(out.toByteArray(), tag, version = objectVersion,
                weakTag = validator?.startsWith("W/") == true)
        } catch (error: CloudFailure) { throw error }
        catch (_: IOException) { throw CloudFailure(CloudIssue.OFFLINE) }
        finally { c.disconnect() }
    }
}
