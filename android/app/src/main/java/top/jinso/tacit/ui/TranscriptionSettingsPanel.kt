package top.jinso.tacit.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.sync.CopySetting
import top.jinso.tacit.audio.CloudTranscriptionClient
import top.jinso.tacit.audio.CloudTranscriptionError
import top.jinso.tacit.audio.CloudTranscriptionResult
import top.jinso.tacit.audio.LocalTranscription
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.SpeechModelTarget
import top.jinso.tacit.audio.SpeechPreparationPhase
import top.jinso.tacit.audio.SpeechPreparationState
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.audio.TranscriptionSettings
import top.jinso.tacit.audio.transcriptionPresets
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.GroupCard
import top.jinso.tacit.ui.components.GroupDivider
import top.jinso.tacit.ui.components.ProgressLine
import top.jinso.tacit.ui.components.SettingsRow
import top.jinso.tacit.ui.components.TacitMenu
import top.jinso.tacit.ui.components.TextAction
import top.jinso.tacit.ui.components.TonalButton

@Composable
internal fun TranscriptionSettingsPanel(
    app: TacitApp, audio: AudioController, preparation: SpeechPreparationState, notify: (String) -> Unit,
) {
    var saved by remember(app) { mutableStateOf<TranscriptionSettings?>(null) }
    val strings = uiStrings()
    val activated = preparation.target == SpeechModelTarget.Precise && preparation.phase == SpeechPreparationPhase.READY
    LaunchedEffect(app, activated) {
        saved = withContext(Dispatchers.IO) { app.vault.transcriptionSettings() }
    }
    val settings = saved
    if (settings == null) {
        ProgressLine()
        return
    }
    val client = remember { CloudTranscriptionClient() }
    TranscriptionForm(
        saved = settings,
        installed = { LocalTranscription.ready(app) },
        preparation = preparation,
        choosePrecise = { allowDownload ->
            if (preparation.target == SpeechModelTarget.Precise && preparation.phase == SpeechPreparationPhase.ERROR)
                app.recentOperations.record(DiagnosticButton.RETRY)
            runCatching { audio.usePrecise(allowDownload) }.onFailure { notify(strings.text(R.string.models_preparing)) }
        },
        cancel = audio::cancelModelDownload,
        onSave = { value ->
            withContext(Dispatchers.IO) { app.vault.saveTranscriptionSettings(value) }
            saved = value
        },
        onTest = { value -> runInterruptible(Dispatchers.IO) { client.test(checkNotNull(value.target())) } },
        notify = notify,
        copyRow = { enabled, act ->
            ComputerSettingsCopyRow(app, CopySetting.TRANSCRIPTION, enabled, act, notify) {
                saved = withContext(Dispatchers.IO) { app.vault.transcriptionSettings() }
            }
        },
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TranscriptionForm(
    saved: TranscriptionSettings,
    onSave: suspend (TranscriptionSettings) -> Unit,
    onTest: suspend (TranscriptionSettings) -> CloudTranscriptionResult,
    notify: (String) -> Unit,
    installed: () -> Boolean = { false },
    preparation: SpeechPreparationState = SpeechPreparationState(),
    choosePrecise: (Boolean) -> Unit = {},
    cancel: () -> Unit = {},
    copyRow: @Composable (Boolean, (suspend () -> Unit) -> Unit) -> Unit = { _, _ -> },
) {
    val strings = uiStrings()
    val english = uiFormat().lang == AppLang.EN
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    var draft by remember(saved) { mutableStateOf(saved.copy(key = "")) }
    var saving by remember { mutableStateOf(false) }
    val busy = saving || (preparation.busy && preparation.target == SpeechModelTarget.Precise)
    var testing by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<Pair<Int, Boolean>?>(null) }
    var confirmDownload by remember { mutableStateOf(false) }
    var confirmClear by remember { mutableStateOf(false) }
    val preset = draft.preset
    val hasSavedKey = saved.key.isNotBlank() && draft.provider == saved.provider &&
        sameServiceAddress(saved.serviceBase(), draft.serviceBase())
    val configured = draft.copy(key = draft.key.trim().ifEmpty { if (hasSavedKey) saved.key else "" })
    val valid = configured.target() != null

    fun edit(next: TranscriptionSettings) {
        draft = if (next.provider == draft.provider && sameServiceAddress(next.serviceBase(), draft.serviceBase())) next
            else next.copy(key = "")
        result = null
    }

    fun act(test: Boolean = false, block: suspend () -> Unit) {
        if (busy) return
        saving = true
        testing = test
        result = null
        scope.launch {
            try {
                block()
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                result = (if (test) R.string.cloud_transcription_network else R.string.save_failed) to true
            } finally {
                testing = false
                saving = false
            }
        }
    }

    if (confirmDownload) TacitDialog(
        onDismissRequest = { confirmDownload = false },
        title = { Text(strings.text(R.string.asr_download_title)) },
        text = { Text(strings.text(R.string.asr_download_text)) },
        confirmButton = { TextAction(strings.text(R.string.asr_download), {
            confirmDownload = false
            result = null
            choosePrecise(true)
        }) },
        dismissButton = { TextAction(strings.text(R.string.cancel), { confirmDownload = false }) },
    )
    GroupCard {
        TranscriptionChoice(
            title = strings.text(R.string.transcription),
            choices = listOf(strings.text(R.string.transcription_on_device), strings.text(R.string.transcription_cloud)),
            selected = if (saved.cloud) 1 else 0,
            enabled = !busy,
        ) { index ->
            if (saved.cloud != (index == 1)) act { onSave(saved.copy(cloud = index == 1)) }
        }
        if (!saved.cloud) {
            GroupDivider()
            val usePrecise = { if (installed()) choosePrecise(false) else confirmDownload = true }
            TranscriptionQuality(saved.precise, !busy, preparation, cancel, usePrecise) { choice ->
                if (choice == 0 && saved.precise) act { onSave(saved.copy(quality = "fast")) }
                if (choice == 1 && !saved.precise) {
                    result = null
                    usePrecise()
                }
            }
        }
        copyRow(!busy) { act(block = it) }
        if (saved.cloud) {
            GroupDivider()
            TranscriptionChoice(
                title = strings.text(R.string.summary_provider),
                choices = transcriptionPresets.map { if (english) it.englishLabel else it.label },
                selected = transcriptionPresets.indexOf(preset).coerceAtLeast(0),
                enabled = !busy,
            ) { index ->
                val provider = transcriptionPresets[index].id
                if (provider != draft.provider) {
                    edit(if (provider == saved.provider) saved.copy(key = "")
                        else TranscriptionSettings(cloud = true, provider = provider, quality = saved.quality))
                }
            }
            Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (preset?.workspacePlaceholder != null) {
                    OutlinedTextField(draft.workspace, { edit(draft.copy(workspace = it)) },
                        Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                        label = { Text(strings.text(R.string.summary_workspace_id)) })
                }
                if (preset?.base == "") {
                    OutlinedTextField(draft.base, { edit(draft.copy(base = it)) },
                        Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                        label = { Text(strings.text(R.string.service_address)) },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
                    OutlinedTextField(draft.model, { edit(draft.copy(model = it)) },
                        Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                        label = { Text(strings.text(R.string.model)) })
                }
                OutlinedTextField(draft.key, {
                    draft = draft.copy(key = it)
                    result = null
                }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                    label = { Text(strings.text(if (hasSavedKey && draft.key.isEmpty()) R.string.api_key_set else R.string.api_key)) },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
                val keyUrl = preset?.keyUrl
                if (keyUrl != null || hasSavedKey) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (keyUrl != null) TextAction(strings.text(R.string.summary_get_key),
                            { uriHandler.openUri(keyUrl) }, enabled = !busy)
                        if (hasSavedKey) TextAction(strings.text(R.string.delete_api_key), { confirmClear = true },
                            enabled = !busy, color = tacitColors.attention)
                    }
                }

                Caption(strings.text(R.string.cloud_transcription_upload))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TonalButton(strings.text(if (testing) R.string.testing_connection else R.string.test_connection), {
                        act(test = true) {
                            result = when (val tested = onTest(configured)) {
                                is CloudTranscriptionResult.Text -> R.string.connection_test_passed to false
                                is CloudTranscriptionResult.Failed -> tested.kind.messageRes() to true
                            }
                        }
                    }, enabled = valid && !busy)
                    if (configured != saved) {
                        TonalButton(strings.text(R.string.save), {
                            act {
                                onSave(configured)
                                notify(strings.text(R.string.saved))
                            }
                        }, enabled = valid && !busy)
                    }
                }
            }
        }
    }
    result?.let { (message, problem) ->
        Caption(strings.text(message), Modifier.padding(horizontal = 12.dp),
            color = if (problem) tacitColors.attention else tacitColors.muted)
    }
    if (confirmClear) TacitDialog(
        onDismissRequest = { confirmClear = false },
        title = { Text(strings.text(R.string.delete_api_key_title)) },
        confirmButton = {
            TextAction(strings.text(R.string.delete), {
                confirmClear = false
                act { onSave(saved.copy(key = "")) }
            }, color = tacitColors.attention)
        },
        dismissButton = { TextAction(strings.text(R.string.cancel), { confirmClear = false }) },
    )
}

@Composable
internal fun TranscriptionQuality(
    precise: Boolean, enabled: Boolean, preparation: SpeechPreparationState,
    cancel: () -> Unit, retry: () -> Unit, choose: (Int) -> Unit,
) {
    val strings = uiStrings()
    TranscriptionChoice(strings.text(R.string.asr_quality),
        listOf(strings.text(R.string.asr_fast), strings.text(R.string.asr_precise)),
        if (precise) 1 else 0, enabled && !preparation.busy, choose)
    if (preparation.target == SpeechModelTarget.Precise &&
        (preparation.busy || preparation.message != null)) {
        GroupDivider()
        SpeechPreparationStatus(preparation, cancel, Modifier.modelInset(preparation), retry)
    }
}

@Composable
private fun TranscriptionChoice(title: String, choices: List<String>, selected: Int, enabled: Boolean, choose: (Int) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        val stack = LocalDensity.current.fontScale > 1.15f || uiFormat().screenWidthDp < 360
        SettingsRow(title, value = choices[selected].takeUnless { stack }, status = choices[selected].takeIf { stack },
            onClick = if (enabled) {{ expanded = true }} else null, expanded = expanded)
        Box(Modifier.align(Alignment.BottomEnd)) {
            TacitMenu(expanded, onDismissRequest = { expanded = false }) {
                choices.forEachIndexed { index, choice ->
                    DropdownMenuItem(text = { Text(choice) }, onClick = {
                        expanded = false
                        choose(index)
                    })
                }
            }
        }
    }
}

private fun CloudTranscriptionError.messageRes(): Int = when (this) {
    CloudTranscriptionError.KEY -> R.string.cloud_transcription_key_error
    CloudTranscriptionError.BUSY -> R.string.cloud_transcription_busy
    CloudTranscriptionError.SERVER -> R.string.cloud_transcription_server
    CloudTranscriptionError.RESPONSE -> R.string.cloud_transcription_response
    CloudTranscriptionError.NETWORK -> R.string.cloud_transcription_network
}

@Preview(name = "On-device transcription", widthDp = 393, locale = "zh")
@Composable
internal fun LocalTranscriptionPreview() = TranscriptionPreview(TranscriptionSettings())

@Preview(name = "Cloud transcription · Model Studio", widthDp = 393, locale = "zh")
@Composable
internal fun CloudTranscriptionPreview() = TranscriptionPreview(
    TranscriptionSettings(cloud = true, workspace = "ws-synthetic-42", key = "synthetic-preview-key"),
)

@Composable
private fun TranscriptionPreview(settings: TranscriptionSettings) {
    ProvideUiLocalization {
        TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.ULTRAMARINE)) {
            Column(Modifier.fillMaxWidth().background(tacitColors.paper).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp)) {
                TranscriptionForm(settings, onSave = {}, onTest = { CloudTranscriptionResult.Text("") }, notify = {})
            }
        }
    }
}
