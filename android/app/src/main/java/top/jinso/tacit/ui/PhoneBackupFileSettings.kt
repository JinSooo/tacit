package top.jinso.tacit.ui

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import java.io.IOException
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import top.jinso.tacit.R
import top.jinso.tacit.backup.*
import top.jinso.tacit.ui.components.*

private const val PHONE_MIME = "application/octet-stream"
private val stamp = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss", Locale.ROOT)

internal enum class FileAction(val progress: Int) {
    SAVE(R.string.phone_file_saving), INSPECT(R.string.cloud_checking),
    RESTORE_TEXT(R.string.cloud_recovering), SAVE_AUDIO(R.string.phone_file_saving_audio);

    fun failure(error: Exception): Int {
        if (error.suppressed.any { it is IncompleteDocument }) return R.string.phone_archive_cleanup_failed
        return when (error.cloudIssue()) {
            CloudIssue.INVALID, CloudIssue.MISSING -> R.string.cloud_invalid
            CloudIssue.CHANGED -> R.string.cloud_changed
            CloudIssue.BUSY -> R.string.cloud_busy
            CloudIssue.AUDIO_CLEANUP -> R.string.cloud_audio_cleanup
            CloudIssue.FULL -> R.string.phone_file_too_large
            CloudIssue.OUTPUT -> R.string.phone_file_output
            else -> if (this == SAVE || this == SAVE_AUDIO) R.string.phone_file_output else R.string.phone_file_input
        }
    }
}

internal sealed interface FileTransfer {
    data object Idle : FileTransfer
    data class Picking(val action: FileAction) : FileTransfer
    class Running(val action: FileAction, val job: Job) : FileTransfer
}

internal fun ContentResolver.phoneDocumentTarget(uri: Uri) = PhoneDocumentTarget(
    open = { openOutputStream(uri, "wt") ?: throw CloudFailure(CloudIssue.OUTPUT) },
    readBack = { openInputStream(uri) ?: throw IOException() }, discard = { discardExport(this, uri) },
)

private class SelectedBackup(val uri: Uri, val verified: PhoneInspection) {
    val point get() = verified.point
}

// A provider can identify one document with both a tree URI and a document URI.
// Never truncate or discard the input if it comes back as the ZIP destination.
private fun Uri.sameDocument(source: Uri?): Boolean {
    if (source == null || !authority.equals(source.authority, ignoreCase = true)) return false
    if (path == source.path) return true
    return try { DocumentsContract.getDocumentId(this) == DocumentsContract.getDocumentId(source) }
    catch (_: IllegalArgumentException) { false }
}

@Composable
internal fun PhoneBackupFileSettings(
    service: PhoneBackupService, saving: Boolean, copy: (String) -> Boolean, notify: (String) -> Unit, close: () -> Unit,
) {
    val s = uiStrings()
    val format = uiFormat()
    val resolver = LocalContext.current.contentResolver
    val scope = rememberCoroutineScope()
    // File keys and URIs never enter a profile, saved instance state, or persistent grants.
    var secret by remember { mutableStateOf("") }
    var selected by remember { mutableStateOf<SelectedBackup?>(null) }
    var choosingAudio by remember { mutableStateOf(false) }
    var audioSelection by remember { mutableStateOf<PhoneAudioSelection?>(null) }
    var state by remember { mutableStateOf<FileTransfer>(FileTransfer.Idle) }
    var problem by remember { mutableStateOf<Int?>(null) }

    fun input(uri: Uri) = resolver.openInputStream(uri) ?: throw IOException()

    fun start(action: FileAction, uri: Uri) {
        val key = secret.trim()
        val source = selected
        val requested = audioSelection
        problem = null
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            state = FileTransfer.Running(action, checkNotNull(coroutineContext[Job]))
            try {
                when (action) {
                    FileAction.SAVE -> {
                        service.saveDocument(key, resolver.phoneDocumentTarget(uri))
                        notify(s.text(R.string.phone_file_saved))
                        close()
                    }
                    FileAction.INSPECT -> selected = SelectedBackup(uri, service.inspectDocument(key) { input(uri) })
                    FileAction.RESTORE_TEXT -> {
                        val result = service.restoreDocument(key, checkNotNull(source).point) { input(uri) }
                        notify(s.text(R.string.phone_archive_imported, result.imported, result.skipped))
                    }
                    FileAction.SAVE_AUDIO -> {
                        val choice = checkNotNull(requested)
                        check(choice.point == checkNotNull(source).point)
                        service.documentAudioZip(key, choice.point, { input(source.uri) }, resolver.phoneDocumentTarget(uri), choice.day)
                        notify(s.text(R.string.cloud_audio_saved))
                    }
                }
            } catch (cancel: CancellationException) {
                if (cancel.suppressed.any { it is IncompleteDocument }) notify(s.text(R.string.phone_archive_cleanup_failed))
                throw cancel
            } catch (error: Exception) {
                if (action != FileAction.SAVE && error.cloudIssue() in setOf(CloudIssue.MISSING, CloudIssue.CHANGED, CloudIssue.INVALID)) {
                    selected = null
                }
                problem = action.failure(error)
            } finally { state = FileTransfer.Idle }
        }
    }

    fun result(action: FileAction, uri: Uri?) {
        if (state != FileTransfer.Picking(action)) return
        state = FileTransfer.Idle
        if (uri == null) return
        if (uri.scheme != ContentResolver.SCHEME_CONTENT || uri.authority.isNullOrBlank() || uri.sameDocument(selected?.uri)) {
            problem = R.string.phone_file_picker_failed
            return
        }
        start(action, uri)
    }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument(PHONE_MIME)) {
        result(FileAction.SAVE, it)
    }
    val open = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) {
        result(FileAction.INSPECT, it)
    }
    val audio = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) {
        result(FileAction.SAVE_AUDIO, it)
        audioSelection = null
    }
    fun pick(action: FileAction, launch: () -> Unit) {
        if (state != FileTransfer.Idle) return
        state = FileTransfer.Picking(action)
        problem = null
        try { launch() } catch (_: RuntimeException) {
            state = FileTransfer.Idle
            problem = R.string.phone_file_picker_failed
        }
    }

    val running = state as? FileTransfer.Running
    val source = selected
    val ready = state == FileTransfer.Idle
    if (running != null) {
        GroupCard {
            SettingsRow(s.text(running.action.progress)) {
                TextAction(s.text(R.string.cancel), { running.job.cancel() })
            }
            ProgressLine()
        }
        return
    }
    if (saving) {
        SettingsSection {
            GroupLabel(s.text(R.string.phone_file_save))
            GroupNote(s.text(R.string.phone_file_scope))
            GroupNote(s.text(R.string.phone_file_snapshot))
        }
        SettingsSection {
            GroupNote(s.text(R.string.phone_file_key_note))
            TextAction(s.text(R.string.phone_file_copy), {
                val next = secret.ifEmpty { newPhoneBackupKey() }
                if (copy(next)) secret = next
            }, ready)
            PrimaryButton(s.text(R.string.phone_file_location), {
                pick(FileAction.SAVE) { save.launch("Tacit-${stamp.format(LocalDateTime.now())}.tacit-phone") }
            }, enabled = ready && secret.isNotEmpty())
        }
    } else if (source == null) {
        GroupLabel(s.text(R.string.phone_file_restore))
        CloudInput(s.text(R.string.phone_file_key), secret, !ready, sensitive = true) {
            secret = it
            problem = null
        }
        GroupNote(s.text(R.string.phone_file_need_key))
        PrimaryButton(s.text(R.string.phone_file_open), {
            // Providers report different types for custom extensions. Check the actual file header and tag.
            pick(FileAction.INSPECT) { open.launch(arrayOf("*/*")) }
        }, enabled = ready && secret.isNotBlank())
    } else {
        val point = source.point
        SettingsSection {
            GroupLabel(s.quantity(R.plurals.cloud_point, point.clips, format.dateAndClock(point.time, true), countLabel(point.clips)))
            VerifiedPhoneContents(source.verified, file = true)
            GroupNote(s.text(R.string.phone_file_history))
            GroupNote(s.text(R.string.cloud_restore_note))
        }
        PrimaryButton(s.text(R.string.cloud_text), {
            if (state == FileTransfer.Idle) start(FileAction.RESTORE_TEXT, source.uri)
        }, enabled = ready)
        fun export(choice: PhoneAudioSelection) {
            choosingAudio = false
            audioSelection = choice
            pick(FileAction.SAVE_AUDIO) { audio.launch(choice.filename) }
        }
        if (point.clips > 0) TextAction(s.text(R.string.cloud_audio_save), {
            if (source.verified.days.size > 1) choosingAudio = true else export(PhoneAudioSelection(point, null))
        }, enabled = ready)
        if (choosingAudio && ready) PhoneAudioPicker(point, source.verified.days, file = true,
            cancel = { choosingAudio = false }, choose = ::export)
    }
    problem?.let { GroupNote(s.text(it), color = tacitColors.attention) }
    TextAction(s.text(R.string.cancel), close, enabled = ready)
}
