package top.jinso.tacit.ui

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.semantics.Role
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.backup.*
import top.jinso.tacit.ui.components.*

private enum class CloudPage { HOME, CONNECT, RECOVER }

private fun CloudIssue.messageId() = when (this) {
    CloudIssue.ADDRESS -> R.string.cloud_address
    CloudIssue.ACCESS -> R.string.cloud_access
    CloudIssue.FULL -> R.string.cloud_full
    CloudIssue.OFFLINE -> R.string.cloud_offline
    CloudIssue.MISSING -> R.string.cloud_missing
    CloudIssue.INVALID -> R.string.cloud_invalid
    CloudIssue.CHANGED -> R.string.cloud_changed
    CloudIssue.BUSY -> R.string.cloud_busy
    CloudIssue.LOCAL -> R.string.cloud_local
    CloudIssue.OUTPUT -> R.string.cloud_output
}

@Composable
internal fun PhoneCloudSettings(app: TacitApp, notify: (String) -> Unit) {
    val strings = uiStrings()
    val format = uiFormat()
    val context = LocalContext.current
    val service = remember(app) { PhoneBackupService(app) }
    val coroutine = rememberCoroutineScope()
    var page by remember { mutableStateOf(CloudPage.HOME) }
    var saved by remember { mutableStateOf<PhoneProfile?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var edit by remember { mutableStateOf<PhoneScope?>(null) }
    var running by remember { mutableStateOf<Int?>(null) }
    var issue by remember { mutableStateOf<CloudIssue?>(null) }
    var stopping by remember { mutableStateOf(false) }
    // Never put credentials or recovery material in saved instance state.
    var account by remember { mutableStateOf<CloudAccount?>(null) }
    var key by remember { mutableStateOf("") }
    var points by remember { mutableStateOf<List<PhonePoint>?>(null) }
    var chosen by remember { mutableStateOf<PhonePoint?>(null) }
    val profile = saved
    val scope = edit ?: profile?.scope ?: PhoneScope(privateText = false, audio = false)

    fun navigate(next: CloudPage) {
        page = next
        edit = null
        issue = null
        points = null
        chosen = null
        account = null
        key = ""
    }
    fun run(label: Int, action: suspend () -> Unit) {
        if (running != null) return
        running = label
        issue = null
        coroutine.launch {
            try { action() }
            catch (cancel: CancellationException) { throw cancel }
            catch (e: Exception) { issue = e.cloudIssue() }
            finally { running = null }
        }
    }
    fun copy(value: String): Boolean = try {
        copyRecordText(context, value, true)
        notify(strings.text(R.string.cloud_copied))
        true
    } catch (_: RuntimeException) {
        issue = CloudIssue.LOCAL
        false
    }
    LaunchedEffect(service) {
        try {
            val changes = withContext(Dispatchers.IO) { app.vault.backupChanges }
            changes.collect {
                saved = withContext(Dispatchers.IO) { service.profile() }
                loaded = true
            }
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { issue = CloudIssue.LOCAL }
    }
    val audioDocument = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        val point = chosen
        val target = account
        val resolver = context.contentResolver
        run(R.string.cloud_recovering) {
            try {
                if (target == null || point == null) throw CloudFailure(CloudIssue.CHANGED)
                service.audioZip(target, key, point) {
                    resolver.openOutputStream(uri, "wt") ?: throw CloudFailure(CloudIssue.OUTPUT)
                }
            } catch (e: Exception) {
                withContext(NonCancellable + Dispatchers.IO) {
                    try { discardExport(resolver, uri) }
                    catch (_: Exception) { throw CloudFailure(CloudIssue.OUTPUT) }
                }
                throw e
            }
            notify(strings.text(R.string.cloud_audio_saved))
        }
    }
    fun backup(next: PhoneProfile) = run(R.string.cloud_progress) {
        service.backUp(next)
        navigate(CloudPage.HOME)
        notify(strings.text(R.string.cloud_success))
    }
    fun list(target: CloudAccount, secret: String) = run(R.string.cloud_reading) {
        val rows = service.list(target, secret)
        page = CloudPage.RECOVER
        account = target
        key = secret
        points = rows
        chosen = rows.firstOrNull()
    }

    if (stopping) AlertDialog(
        onDismissRequest = { stopping = false },
        title = { Text(strings.text(R.string.cloud_stop)) },
        text = { Text(strings.text(R.string.cloud_stop_body)) },
        confirmButton = {
            TextAction(strings.text(R.string.cloud_stop), {
                stopping = false
                run(R.string.cloud_stop) { service.stop(); navigate(CloudPage.HOME) }
            }, color = tacitColors.attention)
        },
        dismissButton = { TextAction(strings.text(R.string.cancel), { stopping = false }) },
    )
    val busy = running != null
    if (!loaded && issue == null) ProgressLine()
    when {
        !loaded -> Unit
        page == CloudPage.HOME && profile == null -> {
            GroupCard {
                SettingsRow(strings.text(R.string.cloud_where), onClick = { navigate(CloudPage.CONNECT) })
                GroupDivider()
                SettingsRow(strings.text(R.string.cloud_from), onClick = { navigate(CloudPage.RECOVER) })
            }
            GroupNote(strings.text(R.string.cloud_note))
        }
        page == CloudPage.HOME && profile != null -> {
            GroupCard {
                SettingsRow(strings.text(R.string.cloud_automatic), status = profile.account.base().host)
                GroupDivider()
                SettingsRow(strings.text(R.string.cloud_copy), onClick = if (busy) null else ({ copy(profile.key) }))
                GroupDivider()
                SettingsRow(strings.text(R.string.cloud_from), onClick = if (busy) null else ({ list(profile.account, profile.key) }))
            }
            GroupNote(strings.text(R.string.cloud_last, format.dateAndClock(profile.last, true), profile.clips))
            BackupScope(scope, !busy) { edit = it }
            PrimaryButton(strings.text(if (profile.scope == scope) R.string.cloud_now else R.string.cloud_apply),
                { backup(profile.scoped(scope)) }, enabled = !busy)
            TextAction(strings.text(R.string.cloud_stop), { stopping = true }, enabled = !busy)
        }
        page == CloudPage.RECOVER && points != null -> {
            val rows = points.orEmpty()
            val point = chosen
            if (point == null) GroupNote(strings.text(R.string.cloud_empty))
            else {
                var choosing by remember { mutableStateOf(false) }
                GroupCard {
                    SettingsRow(strings.text(R.string.cloud_choose),
                        status = strings.text(R.string.cloud_point, format.dateAndClock(point.time, true), point.clips),
                        onClick = if (busy) null else ({ choosing = !choosing }), expanded = choosing)
                    if (choosing) rows.forEach { row ->
                        GroupDivider()
                        SettingsRow(strings.text(R.string.cloud_point, format.dateAndClock(row.time, true), row.clips),
                            onClick = if (busy) null else ({ chosen = row; choosing = false }))
                    }
                }
                GroupNote(strings.text(R.string.cloud_restore_note))
                PrimaryButton(strings.text(R.string.cloud_text), {
                    run(R.string.cloud_recovering) {
                        val result = service.restore(checkNotNull(account), key, point)
                        notify(strings.text(R.string.phone_archive_imported, result.imported, result.skipped))
                    }
                }, enabled = !busy)
                if (point.clips > 0) TextAction(strings.text(R.string.cloud_audio_save), {
                    audioDocument.launch("Tacit-audio-" + point.time + ".zip")
                }, enabled = !busy)
            }
            TextAction(strings.text(R.string.cancel), { navigate(CloudPage.HOME) }, !busy)
        }
        else -> {
            val restore = page == CloudPage.RECOVER
            CloudAccountForm(restore, busy, scope, { edit = it }, ::copy, { target, secret ->
                if (restore) list(target, secret) else backup(PhoneProfile(target, secret, scope))
            })
            TextAction(strings.text(R.string.cancel), { navigate(CloudPage.HOME) }, !busy)
        }
    }
    if (busy) {
        GroupNote(strings.text(checkNotNull(running)))
        ProgressLine()
    } else (issue ?: profile?.issue?.takeIf { page == CloudPage.HOME })?.let {
        GroupNote(strings.text(it.messageId()), color = tacitColors.attention)
    }
}

@Composable
private fun BackupScope(scope: PhoneScope, enabled: Boolean, change: (PhoneScope) -> Unit) {
    val strings = uiStrings()
    GroupLabel(strings.text(R.string.cloud_scope))
    GroupCard {
        BackupToggle(strings.text(R.string.cloud_private), scope.privateText, enabled) { change(scope.copy(privateText = it)) }
        GroupDivider()
        BackupToggle(strings.text(R.string.cloud_audio), scope.audio, enabled) { change(scope.copy(audio = it)) }
    }
    GroupNote(strings.text(R.string.cloud_audio_note))
}

@Composable
private fun BackupToggle(label: String, checked: Boolean, enabled: Boolean, change: (Boolean) -> Unit) {
    Box(Modifier.toggleable(checked, enabled, Role.Switch, change)) {
        SettingsRow(label) {
            Switch(checked, null, enabled = enabled, colors = SwitchDefaults.colors(
                checkedTrackColor = tacitColors.accent, checkedThumbColor = tacitColors.paper))
        }
    }
}

@Composable
private fun CloudAccountForm(
    restore: Boolean, busy: Boolean, scope: PhoneScope, change: (PhoneScope) -> Unit,
    copy: (String) -> Boolean, submit: (CloudAccount, String) -> Unit,
) {
    val s = uiStrings()
    var provider by remember { mutableStateOf(Provider.S3) }
    var endpoint by remember(provider) { mutableStateOf("") }
    var bucket by remember(provider) { mutableStateOf("") }
    var region by remember(provider) { mutableStateOf("us-east-1") }
    var user by remember(provider) { mutableStateOf("") }
    var password by remember(provider) { mutableStateOf("") }
    var key by remember { mutableStateOf("") }
    val s3 = provider == Provider.S3
    GroupLabel(s.text(R.string.cloud_location))
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        FilterChip(s3, { provider = Provider.S3 }, { Text("S3") }, enabled = !busy)
        FilterChip(!s3, { provider = Provider.WEBDAV }, { Text("WebDAV") }, enabled = !busy)
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        CloudInput(s.text(if (s3) R.string.cloud_endpoint else R.string.cloud_dav), endpoint, busy) { endpoint = it }
        if (s3) {
            CloudInput(s.text(R.string.cloud_bucket), bucket, busy) { bucket = it }
            CloudInput(s.text(R.string.cloud_region), region, busy) { region = it }
        }
        CloudInput(if (s3) "Access Key ID" else s.text(R.string.cloud_username), user, busy) { user = it }
        CloudInput(if (s3) "Secret Access Key" else s.text(R.string.cloud_password), password, busy, true) { password = it }
        if (restore) CloudInput(s.text(R.string.cloud_key), key, busy, true) { key = it }
    }
    GroupNote(s.text(if (restore) R.string.cloud_need_key else R.string.cloud_account_note))
    if (!restore) {
        BackupScope(scope, !busy, change)
        GroupNote(s.text(R.string.cloud_key_note))
        TextAction(s.text(R.string.cloud_copy), {
            val next = key.ifEmpty { newPhoneBackupKey() }
            if (copy(next)) key = next
        }, !busy)
    }
    PrimaryButton(s.text(if (restore) R.string.cloud_points else R.string.cloud_enable), {
        submit(CloudAccount(provider, endpoint.trim(), user.trim(), password, bucket.trim(), region.trim()), key.trim())
    }, enabled = !busy && endpoint.isNotBlank() && user.isNotBlank() && password.isNotBlank() &&
        key.isNotBlank() && (!s3 || bucket.isNotBlank() && region.isNotBlank()))
}

@Composable
private fun CloudInput(label: String, value: String, busy: Boolean, sensitive: Boolean = false, set: (String) -> Unit) {
    OutlinedTextField(value, { set(it.take(2048)) }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
        label = { Text(label) }, visualTransformation = if (sensitive) PasswordVisualTransformation() else VisualTransformation.None,
        keyboardOptions = KeyboardOptions(keyboardType = if (sensitive) KeyboardType.Password else KeyboardType.Ascii,
            autoCorrectEnabled = false))
}
