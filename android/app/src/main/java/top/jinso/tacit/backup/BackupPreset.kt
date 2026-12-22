package top.jinso.tacit.backup

import java.net.URI

internal const val DEFAULT_KEEP = 3
internal val keepRange = 1..100_000
internal const val JIANGUOYUN_ROOT = "https://dav.jianguoyun.com/dav/"

internal enum class BackupPreset(
    val provider: Provider, val storageBytes: Long = 0, val monthlyUploadBytes: Long = 0,
) {
    R2(Provider.S3, 10_000_000_000),
    B2(Provider.S3, 10_000_000_000),
    INFINICLOUD(Provider.WEBDAV, 20_000_000_000),
    JIANGUOYUN(Provider.WEBDAV, monthlyUploadBytes = 1_000_000_000),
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
            JIANGUOYUN -> {
                val folder = input.trim('/')
                cloudCheck(folder.none { it.isISOControl() || it == '\\' || it == '%' } &&
                    (folder.isEmpty() || folder.split('/').all { it.isNotBlank() && it != "." && it != ".." }), CloudIssue.ADDRESS)
                JIANGUOYUN_ROOT + if (folder.isEmpty()) "" else URI(null, null, "/$folder/", null).toASCIIString().drop(1)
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

internal data class BackupUsage(val versions: Int, val used: Long, val added: Long, val upload: Long) {
    fun warn(preset: BackupPreset, uploadedThisMonth: Long) = when {
        preset.storageBytes > 0 -> used + added >= preset.storageBytes * 9 / 10
        preset.monthlyUploadBytes > 0 -> uploadedThisMonth + upload >= preset.monthlyUploadBytes * 9 / 10
        else -> false
    }
}
