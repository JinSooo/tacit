package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.R
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import top.jinso.tacit.TacitApp
import top.jinso.tacit.sync.CopySetting
import top.jinso.tacit.summary.hasWorkspacePlaceholder
import top.jinso.tacit.summary.openAIPreset
import top.jinso.tacit.summary.openAIPresets
import top.jinso.tacit.summary.SummaryClient
import top.jinso.tacit.summary.SummaryFailure
import top.jinso.tacit.summary.SummaryModel
import top.jinso.tacit.summary.SummaryWorker
import top.jinso.tacit.summary.clearSummaryFailure
import top.jinso.tacit.summary.summaryModelConfig
import top.jinso.tacit.summary.savedSummaryModel
import top.jinso.tacit.summary.summaryProblem
import top.jinso.tacit.ui.components.*

@Composable
internal fun visibleSummaryProblem(saved: JSONObject?): String? {
    val problem = saved?.takeIf { it.optBoolean("enabled") }?.summaryProblem() ?: return null
    var now by remember(problem) { mutableLongStateOf(System.currentTimeMillis()) }
    // 休眠时 delay 会停表：每次最多等一分钟就按墙上时间重算，醒来后最晚一分钟内显示。
    LaunchedEffect(problem) {
        val next = problem.pausedUntil.takeIf { it > 0 } ?: problem.showAt
        while (true) {
            now = System.currentTimeMillis()
            if (now >= next) break
            delay((next - now).coerceAtMost(60_000L))
        }
    }
    return problem.messageAt(now, uiStrings())
}

@Composable
internal fun SummarySettings(app: TacitApp, notify: (String) -> Unit) {
    val lang = uiFormat().lang
    val vault = app.vault
    var saved by remember { mutableStateOf<JSONObject?>(null) }
    var loaded by remember { mutableStateOf(false) }
    LaunchedEffect(app) {
        vault.changes.collectLatest {
            saved = withContext(Dispatchers.IO) { vault.summaryModel() }
            loaded = true
        }
    }
    if (!loaded) { ProgressLine(); return }
    SummarySettingsPanel(
        saved, notify,
        test = { model ->
            app.recentOperations.record(DiagnosticButton.MODEL_TEST)
            SummaryClient.testConnection(model, lang)
            withContext(Dispatchers.IO) { vault.clearSummaryFailure(model) }
        },
        save = { model, turnOn ->
            SummaryClient.endpointOf(model.base)
            withContext(Dispatchers.IO) {
                val state = synchronized(vault) {
                    savedSummaryModel(vault.summaryModel(), model, turnOn).also(vault::saveSummaryModel)
                }
                SummaryWorker.apply(app, state.getBoolean("enabled"))
            }
        },
        disable = {
            withContext(Dispatchers.IO) {
                synchronized(vault) {
                    vault.summaryModel()?.let {
                        it.clearSummaryFailure()
                        vault.saveSummaryModel(it.put("enabled", false))
                    }
                }
                SummaryWorker.apply(app, false)
            }
        },
        deleteKey = {
            withContext(Dispatchers.IO) {
                synchronized(vault) {
                    vault.summaryModel()?.let {
                        it.remove("key")
                        it.clearSummaryFailure()
                        vault.saveSummaryModel(it)
                    }
                }
            }
        },
        copyRow = { enabled, act ->
            ComputerSettingsCopyRow(app, CopySetting.SUMMARY, enabled, act, notify) {
                saved = withContext(Dispatchers.IO) { vault.summaryModel() }
            }
        },
    )
}

// Restore non-secret fields on rotation. Neither a saved key nor the one being typed enters saved instance state.
private val draftSaver = listSaver<SummaryDraft?, String>(
    save = { draft -> draft?.let { listOf(it.preset?.id.orEmpty(), it.address, it.model, it.workspace) }.orEmpty() },
    restore = { fields -> SummaryDraft(openAIPresets.find { it.id == fields[0] }, fields[1], fields[2], fields[3]) },
)

@Composable
internal fun SummarySettingsPanel(
    saved: JSONObject?, notify: (String) -> Unit,
    test: suspend (SummaryModel) -> Unit,
    save: suspend (SummaryModel, Boolean) -> Unit,
    disable: suspend () -> Unit,
    deleteKey: suspend () -> Unit,
    copyRow: @Composable (Boolean, (suspend () -> Unit) -> Unit) -> Unit = { _, _ -> },
) {
    val strings = uiStrings()
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val enabled = saved?.optBoolean("enabled") == true
    val savedModel = saved?.summaryModelConfig()
    val configured = savedModel != null && savedModel.base.isNotBlank() && savedModel.model.isNotBlank()
    val savedPreset = savedModel?.let { openAIPreset(it.base) }
    var editor by rememberSaveable(stateSaver = draftSaver) { mutableStateOf<SummaryDraft?>(null) }
    var key by remember { mutableStateOf("") }
    var choosingService by remember { mutableStateOf(false) }
    var choosingModel by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var testing by remember { mutableStateOf(false) }
    var task by remember { mutableStateOf<Job?>(null) }
    var passed by remember(savedModel) { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }

    fun edit(next: SummaryDraft?, entered: String = key) {
        val previous = editor
        key = if (previous == null || next == null || previous.preset != next.preset ||
            (previous.base != next.base && !sameSummaryService(previous.base, next.base))) "" else entered
        editor = next
        passed = false
        message = null
    }

    fun act(check: SummaryModel? = null, block: suspend () -> Unit) {
        if (busy) return
        focus.clearFocus()
        busy = true
        testing = check != null
        passed = false
        message = null
        task = scope.launch {
            try {
                if (check != null) {
                    test(check)
                    ensureActive()
                    testing = false
                }
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: SummaryFailure) {
                message = e.error.reason(strings)
            } catch (_: Exception) {
                message = strings.text(if (testing) R.string.test_failed else R.string.save_failed)
            } finally {
                testing = false
                busy = false
            }
        }
    }

    val draft = editor
    val target = draft?.resolve(savedModel, key)
    val problem = visibleSummaryProblem(saved)
    LaunchedEffect(problem) { if (problem != null) passed = false }
    BackHandler(LocalContentActive.current && draft != null) {
        if (testing) task?.cancel() else if (!busy) edit(null)
    }
    if (choosingService) SummaryServicePicker(draft, savedModel, { choosingService = false }) { next ->
        choosingService = false
        if (draft != next) edit(next)
    }
    if (draft != null && target != null) {
        if (choosingModel && draft.preset != null) {
            SummaryModelPicker(draft.preset, draft.model, target.key, { choosingModel = false }) {
                choosingModel = false
                edit(draft.copy(model = it))
            }
        }
        SummaryEditor(draft, key, hasKey = draft.resolve(savedModel, "").key.isNotBlank(), busy,
            changeProvider = { focus.clearFocus(); choosingService = true },
            changeModel = { focus.clearFocus(); choosingModel = true },
            edit = { edit(it) }, editKey = { edit(draft, it) }, notify = notify)
        if (!configured) GroupNote(strings.text(R.string.ai_summary_hint))
        message?.let { GroupNote(it, color = tacitColors.attention) }
        val ready = !hasWorkspacePlaceholder(target.base) && target.base.isNotBlank() && target.model.isNotBlank() &&
            (draft.preset == null || target.key.isNotBlank())
        if (!busy) FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
            itemVerticalAlignment = Alignment.CenterVertically) {
            TextAction(strings.text(R.string.cancel), { edit(null) })
            if (ready && target != savedModel) {
                PrimaryButton(strings.text(if (configured) R.string.summary_test_save else R.string.summary_save_enable), {
                    act(target) {
                        save(target, !configured)
                        edit(null)
                        notify(strings.text(R.string.saved))
                    }
                })
            }
        }
    } else {
        val showSwitch = configured || enabled
        if (showSwitch) {
            fun toggle() {
                when {
                    enabled -> act(block = disable)
                    !configured -> choosingService = true
                    savedPreset != null && savedModel.key.isBlank() -> edit(SummaryDraft.select(savedPreset, savedModel))
                    else -> act { save(savedModel, true) }
                }
            }
            GroupCard {
                SettingsRow(strings.text(R.string.summary_automatic), onClick = if (busy) null else ::toggle, trailing = {
                    val description = strings.text(if (enabled) R.string.ai_summary_enabled else R.string.ai_summary_disabled)
                    Switch(enabled, null, Modifier.semantics { contentDescription = description }, enabled = !busy,
                        colors = SwitchDefaults.colors(checkedTrackColor = tacitColors.accent, checkedThumbColor = tacitColors.paper))
                })
            }
            GroupNote(strings.text(R.string.ai_summary_hint))
        }
        GroupCard {
            if (configured) {
                fun openEditor() = edit(SummaryDraft.select(savedPreset, savedModel))
                SettingsRow(savedPreset?.name(uiFormat().lang) ?: savedModel.base, status = savedModel.model,
                    leading = { SummaryServiceIcon(savedPreset) },
                    onClick = if (busy) null else ::openEditor)
                GroupDivider()
                FlowRow(Modifier.fillMaxWidth().padding(horizontal = 4.dp), horizontalArrangement = Arrangement.SpaceBetween,
                    itemVerticalAlignment = Alignment.CenterVertically) {
                    TextAction(strings.text(R.string.test_connection), { act(savedModel) { passed = true } },
                        enabled = !busy, color = tacitColors.accent)
                    if (passed) Row(Modifier.heightIn(min = 40.dp).padding(horizontal = 8.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        StatusMark(Mark.OK)
                        Caption(strings.text(R.string.connection_test_passed), Modifier.padding(horizontal = 8.dp),
                            color = tacitColors.accent)
                    }
                }
            } else {
                SettingsRow(strings.text(R.string.summary_configure), leading = { SummaryServiceIcon(null) },
                    onClick = { choosingService = true }.takeUnless { busy })
            }
            copyRow(!busy) { act(block = it) }
        }
        if (!showSwitch) GroupNote(strings.text(R.string.ai_summary_hint))
        (message ?: problem?.takeUnless { passed })?.let { GroupNote(it, color = tacitColors.attention) }
    }
    // Removal always acts on the saved connection. Keep it away from a different or unsaved draft.
    if (!savedModel?.key.isNullOrBlank() && (target == savedModel || (!configured && draft == null)) && !busy) {
        Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.End) {
            TextAction(strings.text(R.string.delete_api_key), { confirmDelete = true }, color = tacitColors.attention)
        }
        if (confirmDelete) TacitDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text(strings.text(R.string.delete_api_key_title)) },
            text = { Text(strings.text(R.string.delete_api_key_message)) },
            confirmButton = {
                TextAction(strings.text(R.string.delete), {
                    confirmDelete = false
                    act(block = deleteKey)
                }, color = tacitColors.attention)
            },
            dismissButton = { TextAction(strings.text(R.string.cancel), { confirmDelete = false }) },
        )
    }
    if (busy) {
        if (testing) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Caption(strings.text(R.string.testing_connection), Modifier.weight(1f))
            TextAction(strings.text(R.string.cancel), { task?.cancel() })
        }
        ProgressLine()
    }
}

@Composable
private fun SummaryEditor(
    draft: SummaryDraft, key: String, hasKey: Boolean, busy: Boolean,
    changeProvider: () -> Unit, changeModel: () -> Unit,
    edit: (SummaryDraft) -> Unit, editKey: (String) -> Unit, notify: (String) -> Unit,
) {
    val strings = uiStrings()
    val uriHandler = LocalUriHandler.current
    val preset = draft.preset
    val full = Modifier.fillMaxWidth()
    GroupCard {
        SettingsRow(preset?.name(uiFormat().lang) ?: strings.text(R.string.summary_custom_provider),
            leading = { SummaryServiceIcon(preset) }, onClick = changeProvider.takeUnless { busy })
        GroupDivider()
        if (preset != null) {
            SettingsRow(strings.text(R.string.model), status = draft.model, onClick = changeModel.takeUnless { busy })
        }
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (preset == null) {
                OutlinedTextField(draft.address, { edit(draft.copy(address = it.take(512))) },
                    full, enabled = !busy, singleLine = true, label = { Text(strings.text(R.string.service_address)) },
                    placeholder = { Text("https://api.example.com/v1") },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false))
                OutlinedTextField(draft.model, { edit(draft.copy(model = it.take(200))) },
                    full, enabled = !busy, singleLine = true, label = { Text(strings.text(R.string.model_name)) },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, autoCorrectEnabled = false))
            } else if (preset.workspacePlaceholder != null) {
                val invalid = draft.workspace.isNotBlank() && hasWorkspacePlaceholder(draft.base)
                OutlinedTextField(draft.workspace, { edit(draft.copy(workspace = it.take(63))) },
                    full, enabled = !busy, singleLine = true, label = { Text(strings.text(R.string.summary_workspace_id)) },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, autoCorrectEnabled = false),
                    isError = invalid, supportingText = if (invalid) {{ Text(strings.text(R.string.summary_workspace_required)) }} else null)
            }
            OutlinedTextField(key, { editKey(it.take(512)) }, full, enabled = !busy, singleLine = true,
                label = { Text(strings.text(if (hasKey && key.isEmpty()) R.string.api_key_set else R.string.api_key)) },
                placeholder = if (hasKey) {{ Text(strings.text(R.string.keep_existing_key)) }} else null,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
            if (preset != null) TextAction(strings.text(R.string.summary_get_key), {
                try { uriHandler.openUri(preset.keyUrl) }
                catch (_: IllegalArgumentException) { notify(strings.text(R.string.operation_failed)) }
            }, enabled = !busy, color = tacitColors.accent)
        }
    }
}
