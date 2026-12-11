package top.jinso.tacit.ui

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.FileDownload
import androidx.compose.material.icons.outlined.FileUpload
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.InvalidPhoneArchive
import top.jinso.tacit.data.PhoneArchiveChanged
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.data.readPhoneArchive
import top.jinso.tacit.data.writePhoneArchive
import top.jinso.tacit.ui.components.*
import java.io.IOException
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.zip.ZipException

private const val ZIP_TYPE = "application/zip"
private val exportStamp = DateTimeFormatter.ofPattern("yyyyMMdd-HHmm", Locale.ROOT)
private enum class ArchiveAction { EXPORT, IMPORT }

@Composable
internal fun PhoneArchiveSettings(app: TacitApp, notify: (String) -> Unit) {
    val strings = uiStrings()
    val resolver = LocalContext.current.contentResolver
    val scope = rememberCoroutineScope()
    var includePrivate by rememberSaveable { mutableStateOf(false) }
    var choosing by rememberSaveable { mutableStateOf(false) }
    var action by remember { mutableStateOf<ArchiveAction?>(null) }
    var transfer by remember { mutableStateOf<Job?>(null) }

    fun start(uri: Uri?, next: ArchiveAction) {
        choosing = false
        if (uri == null || action != null) return
        action = next
        val include = includePrivate
        transfer = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val progress = currentCoroutineContext()
            try {
                // Enter the IO block even if Back or Cancel arrive before the dispatcher starts it.
                // The original coroutine still controls cancellation, including cleanup of the SAF file.
                val result = withContext(NonCancellable + Dispatchers.IO) {
                    if (next == ArchiveAction.EXPORT) {
                        // Lazy so setup failures also go through the writer's document cleanup.
                        val snapshot by lazy { app.vault.phoneExportSnapshot() }
                        writePhoneArchive(
                            open = { resolver.openOutputStream(uri, "wt") ?: throw IOException() },
                            discard = { discardExport(resolver, uri) },
                            device = app.prefs.device,
                            includePrivate = include,
                            zone = ZoneId.systemDefault(),
                            now = Instant.now(),
                            rows = { byDay -> app.vault.phoneExportRows(snapshot, byDay) },
                            check = progress::ensureActive,
                            verify = { app.vault.verifyPhoneExport(snapshot) },
                        )
                        null
                    } else {
                        progress.ensureActive()
                        val vault = app.vault
                        var wrote = false
                        try {
                            readPhoneArchive({ resolver.openInputStream(uri) ?: throw IOException() }, app.cacheDir,
                                check = progress::ensureActive) { record ->
                                vault.restorePhoneRecord(record).also { if (it) wrote = true }
                            }
                        } finally {
                            if (wrote) vault.phoneRestoreFinished()
                        }
                    }
                }
                if (result == null) notify(strings.text(R.string.phone_archive_exported))
                else notify(strings.text(R.string.phone_archive_imported, result.imported, result.skipped))
            } catch (error: CancellationException) {
                val message = when {
                    error.suppressed.isNotEmpty() -> R.string.phone_archive_cleanup_failed
                    next == ArchiveAction.IMPORT -> R.string.phone_archive_import_stopped
                    else -> R.string.phone_archive_export_stopped
                }
                notify(strings.text(message))
                throw error
            } catch (error: Exception) {
                val message = when {
                    next == ArchiveAction.EXPORT && error.suppressed.isNotEmpty() -> R.string.phone_archive_cleanup_failed
                    error is InvalidPhoneArchive || error is ZipException -> R.string.phone_archive_invalid
                    error is PhoneArchiveChanged -> R.string.phone_archive_changed
                    else -> R.string.operation_failed
                }
                notify(strings.text(message))
            } finally {
                action = null
                transfer = null
            }
        }
    }

    val create = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument(ZIP_TYPE)) {
        start(it, ArchiveAction.EXPORT)
    }
    val open = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) {
        start(it, ArchiveAction.IMPORT)
    }
    fun choose(launch: () -> Unit) {
        if (choosing || action != null) return
        choosing = true
        try { launch() } catch (_: android.content.ActivityNotFoundException) {
            choosing = false
            notify(strings.text(R.string.operation_failed))
        }
    }

    PhoneArchiveControls(
        includePrivate, { includePrivate = it }, action,
        export = { choose { create.launch("tacit-export-${exportStamp.format(LocalDateTime.now())}.zip") } },
        import = { choose { open.launch(arrayOf(ZIP_TYPE, "application/x-zip-compressed", "application/octet-stream")) } },
        cancel = { transfer?.cancel() },
    )
}

private fun discardExport(resolver: ContentResolver, uri: Uri) {
    val removal = runCatching { DocumentsContract.deleteDocument(resolver, uri) }
    if (removal.getOrNull() == true) return
    // Some providers allow a write without allowing deletion. Try to erase the partial contents in that case.
    val reset = runCatching { (resolver.openOutputStream(uri, "wt") ?: throw IOException()).close() }
    throw IOException("Document provider refused to delete the incomplete export", removal.exceptionOrNull())
        .apply { reset.exceptionOrNull()?.let(::addSuppressed) }
}

@Composable
private fun PhoneArchiveControls(
    includePrivate: Boolean, changePrivate: (Boolean) -> Unit, action: ArchiveAction?,
    export: () -> Unit, import: () -> Unit, cancel: () -> Unit,
) {
    val strings = uiStrings()
    if (action != null) {
        GroupCard {
            SettingsRow(strings.text(if (action == ArchiveAction.EXPORT) R.string.phone_archive_exporting else R.string.phone_archive_importing)) {
                TextAction(strings.text(R.string.cancel), cancel)
            }
            ProgressLine()
        }
        return
    }
    GroupCard {
        SettingsRow(strings.text(R.string.phone_archive_export), onClick = export) {
            Icon(Icons.Outlined.FileUpload, contentDescription = null, Modifier.size(18.dp), tint = tacitColors.accent)
        }
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp)
                .toggleable(includePrivate, role = Role.Checkbox, onValueChange = changePrivate)
                .padding(horizontal = GroupTextInset),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Checkbox(checked = includePrivate, onCheckedChange = null)
            Text(strings.text(R.string.phone_archive_private))
        }
        GroupDivider()
        SettingsRow(strings.text(R.string.phone_archive_import), onClick = import) {
            Icon(Icons.Outlined.FileDownload, contentDescription = null, Modifier.size(18.dp), tint = tacitColors.muted)
        }
    }
    GroupNote(strings.text(R.string.phone_archive_note))
}

@Preview(name = "导出与导入", locale = "zh", widthDp = 390, heightDp = 720, showBackground = true)
@Composable
internal fun PhoneArchivePreview() {
    ProvideUiLocalization {
        TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
            Column(Modifier.fillMaxSize().background(tacitColors.paper)) {
                PageBar(uiStrings().text(R.string.phone_archive), onBack = {})
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    PhoneArchiveControls(false, {}, null, {}, {}, {})
                }
            }
        }
    }
}
