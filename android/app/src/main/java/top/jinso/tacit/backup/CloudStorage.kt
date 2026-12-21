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

internal enum class CloudIssue { ADDRESS, ACCESS, FULL, OFFLINE, MISSING, INVALID, CHANGED, BUSY, LOCAL, OUTPUT }
internal class CloudFailure(val issue: CloudIssue) : IOException(issue.name)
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
) {
    fun base(): URI {
        val uri = try { URI(endpoint) } catch (_: Exception) { throw CloudFailure(CloudIssue.ADDRESS) }
        fun valid(value: String, max: Int) = value.isNotBlank() && value.length <= max && value.none { it.isISOControl() }
        cloudCheck(valid(endpoint, 2048) && uri.scheme == "https" && !uri.host.isNullOrBlank() && uri.rawUserInfo == null &&
            uri.rawQuery == null && uri.rawFragment == null && uri.port in -1..65535 && uri.port != 0 &&
            uri.normalize() == uri && valid(user, 512) && valid(password, 2048), CloudIssue.ADDRESS)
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

    companion object {
        fun fromLocal(data: JSONObject) = CloudAccount(Provider.valueOf(data.getString("provider")), data.getString("endpoint"),
            data.getString("user"), data.getString("password"), data.getString("bucket"), data.getString("region"))
    }
}

private val signingClock = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'", Locale.ROOT).withZone(ZoneOffset.UTC)

// Path-style S3. Bucket names and the flat object names have no escaping or query parameters.
internal fun s3Headers(account: CloudAccount, uri: URI, method: String, body: ByteArray, now: Instant): Map<String, String> {
    val time = signingClock.format(now)
    val day = time.take(8)
    val scope = "$day/" + account.region + "/s3/aws4_request"
    val host = if (uri.port == 443) uri.host else uri.rawAuthority
    val hash = sha256(body).hexText()
    val signed = "host;x-amz-content-sha256;x-amz-date"
    val canonical = "$method\n" + uri.rawPath + "\n\nhost:$host\nx-amz-content-sha256:$hash\nx-amz-date:$time\n\n$signed\n$hash"
    val toSign = "AWS4-HMAC-SHA256\n$time\n$scope\n" + sha256(canonical.toByteArray()).hexText()
    val signing = listOf(day, account.region, "s3", "aws4_request").fold(("AWS4" + account.password).toByteArray()) { key, part ->
        try { hmac(key, part) } finally { key.fill(0) }
    }
    val signature = try { hmac(signing, toSign).hexText() } finally { signing.fill(0) }
    return mapOf("x-amz-date" to time, "x-amz-content-sha256" to hash, "Authorization" to
        "AWS4-HMAC-SHA256 Credential=" + account.user + "/$scope, SignedHeaders=$signed, Signature=$signature")
}

internal class RemoteBytes(val bytes: ByteArray, val tag: String? = null)
internal interface PhoneStorage {
    fun read(name: String, limit: Int, head: Boolean = false): RemoteBytes?
    fun put(name: String, bytes: ByteArray, priorTag: String? = null, create: Boolean = false)
}

internal class HttpPhoneStorage(
    private val account: CloudAccount,
    private val open: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
) : PhoneStorage {
    private val base = account.base()
    override fun read(name: String, limit: Int, head: Boolean) = request(if (head) "HEAD" else "GET", name, limit)
    override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean) {
        request("PUT", name, 0, bytes, priorTag, create)
    }

    private fun request(method: String, name: String, limit: Int, body: ByteArray? = null,
                        priorTag: String? = null, create: Boolean = false): RemoteBytes? {
        require(name.matches(Regex("[a-z0-9-]{1,160}")))
        val uri = base.resolve(name)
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
            if (body != null) {
                c.doOutput = true
                if (create) c.setRequestProperty("If-None-Match", "*")
                if (priorTag != null) c.setRequestProperty("If-Match", priorTag)
                c.setRequestProperty("Content-Type", "application/octet-stream")
                c.setFixedLengthStreamingMode(body.size)
                c.outputStream.use { it.write(body) }
            }
            when (val status = c.responseCode) {
                404 -> if (body == null) return null else throw CloudFailure(CloudIssue.ADDRESS)
                401, 403 -> throw CloudFailure(CloudIssue.ACCESS)
                412, 409 -> throw CloudFailure(CloudIssue.CHANGED)
                507, 413 -> throw CloudFailure(CloudIssue.FULL)
                in 300..399, 400, 405 -> throw CloudFailure(CloudIssue.ADDRESS)
                else -> cloudCheck(if (method == "PUT") status in listOf(200,201,204) else status == 200, CloudIssue.OFFLINE)
            }
            val tag = c.getHeaderField("ETag")?.takeIf { it.matches(Regex("\"[!#-~]{1,192}\"")) }
            if (method != "GET") return RemoteBytes(byteArrayOf(), tag)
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
            return RemoteBytes(out.toByteArray(), tag)
        } catch (error: CloudFailure) { throw error }
        catch (_: IOException) { throw CloudFailure(CloudIssue.OFFLINE) }
        finally { c.disconnect() }
    }
}
