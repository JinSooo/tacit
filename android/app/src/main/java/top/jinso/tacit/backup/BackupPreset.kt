package top.jinso.tacit.backup

import java.net.URI

internal const val DEFAULT_KEEP = 3
internal val keepRange = 1..100_000
private const val PAN123_HOST = "webdav.123pan.cn"

internal enum class BackupPreset(
    val provider: Provider, val storageBytes: Long = 0, val monthlyUploadBytes: Long = 0,
    val davRoot: String? = null,
) {
    R2(Provider.S3, 10_000_000_000),
    B2(Provider.S3, 10_000_000_000),
    INFINICLOUD(Provider.WEBDAV, 20_000_000_000),
    JIANGUOYUN(Provider.WEBDAV, monthlyUploadBytes = 1_000_000_000, davRoot = "https://dav.jianguoyun.com/dav/"),
    PAN123(Provider.WEBDAV, davRoot = "https://$PAN123_HOST/webdav/"),
    S3(Provider.S3),
    WEBDAV(Provider.WEBDAV);

    fun account(address: String, region: String, bucket: String, user: String, password: String): CloudAccount {
        val area = when (this) {
            R2 -> "auto"
            B2, S3 -> region.trim()
            else -> ""
        }
        val input = address.trim()
        val endpoint = when (this) {
            R2 -> {
                cloudCheck(input.matches(Regex("[0-9a-fA-F]{32}")), CloudIssue.ADDRESS)
                "https://${input.lowercase()}.r2.cloudflarestorage.com"
            }
            B2 -> {
                cloudCheck(area.matches(Regex("[a-z]{2}(-[a-z]+)+-[0-9]{3}")), CloudIssue.ADDRESS)
                "https://s3.$area.backblazeb2.com"
            }
            JIANGUOYUN, PAN123 -> {
                if (this == PAN123) cloudCheck(!input.startsWith('/') && "//" !in input &&
                    address.none { it.isISOControl() || it in ":?#" }, CloudIssue.ADDRESS)
                val folder = input.trim('/')
                cloudCheck(validDavFolder(folder), CloudIssue.ADDRESS)
                checkNotNull(davRoot) + if (folder.isEmpty()) "" else URI(null, null, "/$folder/", null).toASCIIString().drop(1)
            }
            else -> input
        }
        return CloudAccount(provider, endpoint, user.trim(), password, bucket.trim(), area, this).also {
            val base = it.base()
            if (this == INFINICLOUD) {
                cloudCheck(base.host.lowercase().matches(Regex("[a-z0-9-]+[.](teracloud[.]jp|infini-cloud[.]net)")) &&
                    base.port in listOf(-1, 443) && base.path != "/", CloudIssue.ADDRESS)
            }
        }
    }
}

private fun validDavFolder(folder: String) = folder.none { it.isISOControl() || it == '\\' || it == '%' } &&
    (folder.isEmpty() || folder.split('/').all { it.isNotBlank() && it != "." && it != ".." })

// Also validate stored accounts. Decode once, then require the same path a folder
// entered in the form would produce (no encoded separators or double escaping).
internal fun checkPan123Base(uri: URI) {
    val root = "/webdav/"
    val folder = uri.path.removePrefix(root).removeSuffix("/")
    cloudCheck((uri.rawAuthority.equals(PAN123_HOST, true) || uri.rawAuthority.equals("$PAN123_HOST:443", true)) &&
        uri.rawPath.startsWith(root) && validDavFolder(folder) && folder.none { it in ":?#" } &&
        URI(null, null, uri.path, null).toASCIIString().equals(URI(uri.toASCIIString()).rawPath, true), CloudIssue.ADDRESS)
}

internal data class BackupUsage(val versions: Int, val used: Long, val added: Long, val upload: Long) {
    fun warn(preset: BackupPreset, uploadedThisMonth: Long) = when {
        preset.storageBytes > 0 -> used + added >= preset.storageBytes * 9 / 10
        preset.monthlyUploadBytes > 0 -> uploadedThisMonth + upload >= preset.monthlyUploadBytes * 9 / 10
        else -> false
    }
}
