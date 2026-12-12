package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.R
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import top.jinso.tacit.TacitApp
import top.jinso.tacit.sync.CopySetting
import top.jinso.tacit.summary.OpenAIPreset
import top.jinso.tacit.summary.hasWorkspacePlaceholder
import top.jinso.tacit.summary.openAIPreset
import top.jinso.tacit.summary.openAIPresets
import top.jinso.tacit.summary.presetModelChoices
import top.jinso.tacit.summary.sameSummaryOrigin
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
        while (true) {
            now = System.currentTimeMillis()
            if (now >= problem.showAt) break
            delay((problem.showAt - now).coerceAtMost(60_000L))
        }
    }
    return problem.messageAt(now, uiStrings())
}

/** "AI 总结": the phone writes conversation summaries itself with a model service the user fills in. Off by default. */
@Composable internal fun SummarySettings(app: TacitApp, notify: (String) -> Unit) {
    val lang = uiFormat().lang
    val strings = uiStrings()
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    var saved by remember { mutableStateOf<JSONObject?>(null) }
    var loaded by remember { mutableStateOf(false) }
    LaunchedEffect(app) {
        app.vault.changes.collectLatest {
            saved = withContext(Dispatchers.IO) { app.vault.summaryModel() }
            loaded = true
        }
    }
    if (!loaded) { ProgressLine(); return }
    val savedModel = saved?.summaryModelConfig()
    var base by rememberSaveable { mutableStateOf(savedModel?.base.orEmpty()) }
    var workspace by rememberSaveable { mutableStateOf(openAIPreset(base)?.workspaceFor(base).orEmpty()) }
    var model by rememberSaveable { mutableStateOf(savedModel?.model.orEmpty()) }
    var key by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var testing by remember { mutableStateOf(false) }
    var task by remember { mutableStateOf<Job?>(null) }
    // A reply describes only the settings that were tested, never the next edit.
    var testPassed by remember(base, model, key) { mutableStateOf(false) }
    var message by remember(base, model, key) { mutableStateOf<String?>(null) }
    var confirmDeleteKey by rememberSaveable { mutableStateOf(false) }
    val enabled = saved?.optBoolean("enabled") == true
    val hasKey = !savedModel?.key.isNullOrEmpty()
    // A disclosure opens the draft. Only an explicitly saved service has an on/off switch.
    var setup by rememberSaveable { mutableStateOf(false) }
    val configured = savedModel != null && savedModel.base.isNotBlank() && savedModel.model.isNotBlank()

    val preset = openAIPreset(base)
    val workspaceMissing = hasWorkspacePlaceholder(base)
    val canSubmit = !busy && !workspaceMissing && base.isNotBlank() && model.isNotBlank()
    val savedKeyForDraft = savedModel?.takeIf { sameSummaryOrigin(it.base, base) }?.key.orEmpty()
    fun current() = SummaryModel(
        base.trim(), model.trim(), key.trim().ifBlank { savedKeyForDraft },
        savedModel?.takeIf { sameSummaryOrigin(it.base, base) && it.model == model.trim() }?.reasoningEffort,
    )

    val lookupKey = current().key
    var models by remember(preset?.id, lookupKey) { mutableStateOf(preset?.recommended().orEmpty()) }
    var choosingModel by remember(preset?.id, lookupKey) { mutableStateOf(false) }
    // Editing a key must not send it anywhere. Fetch provider choices only while the menu is open.
    LaunchedEffect(preset?.id, lookupKey, choosingModel) {
        if (choosingModel && preset?.supportsModels == true && lookupKey.isNotBlank()) {
            models = withContext(Dispatchers.IO) { presetModelChoices(preset, lookupKey) }
        }
    }

    fun choose(next: OpenAIPreset?) {
        if (next?.id == preset?.id) return
        val kept = savedModel?.takeIf { openAIPreset(it.base)?.id == next?.id }
        base = kept?.base ?: next?.base.orEmpty()
        workspace = next?.workspaceFor(base).orEmpty()
        model = kept?.model ?: next?.defaultModel("minute").orEmpty()
        key = ""
        message = null
        testPassed = false
    }

    fun editBase(address: String) {
        if (!sameSummaryOrigin(base, address)) key = ""
        base = address
        workspace = openAIPreset(base)?.workspaceFor(base).orEmpty()
    }

    fun act(test: Boolean = false, block: suspend () -> Unit) {
        if (busy) return
        busy = true
        testing = test
        testPassed = false
        message = null
        task = scope.launch {
            try {
                block()
                testPassed = test
            } catch (e: CancellationException) {
                throw e
            } catch (e: SummaryFailure) {
                message = e.error.reason(strings)
            } catch (_: Exception) {
                message = if (test) strings.text(R.string.test_failed) else strings.text(R.string.save_failed)
            } finally {
                busy = false
                testing = false
            }
        }
    }

    suspend fun store(turnOn: Boolean) {
        val draft = current()
        if (hasWorkspacePlaceholder(draft.base)) {
            message = strings.text(R.string.summary_workspace_required)
            return
        }
        if (draft.base.isBlank() || draft.model.isBlank()) {
            message = strings.text(R.string.summary_required_fields)
            return
        }
        SummaryClient.endpointOf(draft.base)
        withContext(Dispatchers.IO) {
            val vault = app.vault
            val state = synchronized(vault) {
                savedSummaryModel(vault.summaryModel(), draft, turnOn).also(vault::saveSummaryModel)
            }
            SummaryWorker.apply(app, state.getBoolean("enabled"))
        }
        setup = false
        base = draft.base
        model = draft.model
        key = ""
    }

    GroupCard {
        if (!configured && !enabled) {
            SettingsRow(strings.text(R.string.summary_configure), expanded = setup, onClick = {
                if (!busy) setup = !setup
            })
        } else SettingsRow(strings.text(R.string.ai_summaries), onClick = {
            act {
                if (enabled) {
                    withContext(Dispatchers.IO) {
                        val vault = app.vault
                        synchronized(vault) {
                            // 关掉时连同失败计时和冷却一起清，再打开从零开始。
                            vault.summaryModel()?.let { it.clearSummaryFailure(); vault.saveSummaryModel(it.put("enabled", false)) }
                        }
                        SummaryWorker.apply(app, false)
                    }
                } else store(true)
            }
        }, trailing = {
            Switch(enabled, null, Modifier.semantics { contentDescription = if (enabled) strings.text(R.string.ai_summary_enabled) else strings.text(R.string.ai_summary_disabled) },
                enabled = !busy,
                colors = SwitchDefaults.colors(checkedTrackColor = tacitColors.accent, checkedThumbColor = tacitColors.paper))
        })
        ComputerSettingsCopyRow(app, CopySetting.SUMMARY, !busy, { act(block = it) }, notify) {
            val state = withContext(Dispatchers.IO) { app.vault.summaryModel() }
            val copied = state?.summaryModelConfig()
            saved = state
            base = copied?.base.orEmpty()
            workspace = openAIPreset(base)?.workspaceFor(base).orEmpty()
            model = copied?.model.orEmpty()
            key = ""
            setup = false
        }
    }
    GroupNote(strings.text(R.string.ai_summary_hint))
    Reveal(enabled || setup) { GroupCard {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            var providers by remember { mutableStateOf(false) }
            Box {
                TextButton(onClick = { providers = true }, enabled = !busy, modifier = Modifier.fillMaxWidth(),
                    contentPadding = PaddingValues(vertical = 8.dp)) {
                    FlowRow(Modifier.weight(1f), horizontalArrangement = Arrangement.SpaceBetween,
                        itemVerticalAlignment = Alignment.CenterVertically) {
                        Text(strings.text(R.string.summary_provider), Modifier.padding(end = 12.dp), color = tacitColors.ink)
                        Text(preset?.name(lang) ?: strings.text(R.string.summary_custom_provider),
                            color = tacitColors.muted, style = MaterialTheme.typography.bodyLarge)
                    }
                    ExpandChevron(providers, tacitColors.muted, Modifier.padding(start = 8.dp).size(16.dp))
                }
                SummaryMenu(providers, { providers = false },
                    openAIPresets.map { it.name(lang) } + strings.text(R.string.summary_custom_provider)) { index ->
                    choose(openAIPresets.getOrNull(index))
                }
            }
            if (preset?.workspacePlaceholder != null) {
                OutlinedTextField(workspace, {
                    workspace = it.take(63)
                    val address = preset.address(workspace)
                    if (!sameSummaryOrigin(base, address)) key = ""
                    base = address
                }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                    label = { Text(strings.text(R.string.summary_workspace_id)) },
                    isError = workspaceMissing,
                    supportingText = if (workspaceMissing) { { Text(strings.text(R.string.summary_workspace_required)) } } else null)
            }
            OutlinedTextField(base, { editBase(it.take(512)) }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                readOnly = preset?.workspacePlaceholder != null,
                label = { Text(strings.text(R.string.service_address)) }, placeholder = { Text("https://api.example.com/v1") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false))
            OutlinedTextField(model, { model = it.take(200) }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, autoCorrectEnabled = false),
                label = { Text(strings.text(R.string.model)) }, placeholder = { Text(strings.text(R.string.model_name)) },
                trailingIcon = if (models.isNotEmpty()) { {
                    Box {
                        TextAction(strings.text(R.string.summary_choose_model), { choosingModel = true }, enabled = !busy)
                        SummaryMenu(choosingModel, { choosingModel = false }, models) { model = models[it] }
                    }
                } } else null)
            if (preset != null) TextAction(strings.text(R.string.summary_get_key), { uriHandler.openUri(preset.keyUrl) })
            val hasDraftKey = savedKeyForDraft.isNotEmpty()
            OutlinedTextField(key, { key = it.take(512) }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                label = { Text(if (hasDraftKey) strings.text(R.string.api_key_set) else strings.text(R.string.api_key)) },
                placeholder = if (hasDraftKey) { { Text(strings.text(R.string.keep_existing_key)) } } else null,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
            if (canSubmit || busy) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp),
                itemVerticalAlignment = Alignment.CenterVertically) {
                TonalButton(if (testing) strings.text(R.string.testing_connection) else strings.text(R.string.test_connection), {
                    app.recentOperations.record(DiagnosticButton.MODEL_TEST)
                    act(test = true) {
                        val draft = current()
                        SummaryClient.testConnection(draft, lang)
                        withContext(Dispatchers.IO) { app.vault.clearSummaryFailure(draft) }
                    }
                }, enabled = canSubmit)
                if (testing) TextAction(strings.text(R.string.cancel), { task?.cancel() })
                if (!enabled && !testing) PrimaryButton(strings.text(R.string.summary_save_enable), {
                    act {
                        store(turnOn = true)
                        if (message == null) notify(strings.text(R.string.saved))
                    }
                }, enabled = canSubmit)
                val changed = enabled && (base != savedModel?.base.orEmpty() || model != savedModel?.model.orEmpty() || key.isNotBlank())
                FadeVisibility(changed && !testing) {
                    TonalButton(strings.text(R.string.save), {
                        act {
                            store(turnOn = false)
                            if (message == null) notify(strings.text(R.string.saved))
                        }
                    }, enabled = canSubmit)
                }
            }
        }
    } }
    val backgroundProblem = visibleSummaryProblem(saved)
    val result = message ?: if (testPassed) strings.text(R.string.connection_test_passed) else backgroundProblem
    val shownResult = rememberLatest(result?.let { it to (message != null || !testPassed) })
    Reveal(result != null) {
        shownResult?.let { (text, problem) -> Caption(text, color = if (problem) tacitColors.attention else tacitColors.muted) }
    }
    if (busy) ProgressLine()
    if (hasKey) {
        Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.End) {
            TextAction(strings.text(R.string.delete_api_key), { confirmDeleteKey = true }, enabled = !busy, color = tacitColors.attention)
        }
        if (confirmDeleteKey) TacitDialog(
            onDismissRequest = { confirmDeleteKey = false },
            title = { Text(strings.text(R.string.delete_api_key_title)) },
            text = { Text(strings.text(R.string.delete_api_key_message)) },
            confirmButton = {
                TextAction(strings.text(R.string.delete), {
                    confirmDeleteKey = false
                    act {
                        withContext(Dispatchers.IO) {
                            val vault = app.vault
                            synchronized(vault) {
                                vault.summaryModel()?.let { state ->
                                    state.remove("key")
                                    state.clearSummaryFailure()
                                    vault.saveSummaryModel(state)
                                }
                            }
                        }
                        key = ""
                    }
                }, color = tacitColors.attention)
            },
            dismissButton = { TextAction(strings.text(R.string.cancel), { confirmDeleteKey = false }) },
        )
    }
}

@Composable
private fun SummaryMenu(expanded: Boolean, dismiss: () -> Unit, choices: List<String>, select: (Int) -> Unit) {
    TacitMenu(expanded, onDismissRequest = dismiss, modifier = Modifier.heightIn(max = 320.dp)) {
        choices.forEachIndexed { index, choice ->
            DropdownMenuItem(text = { Text(choice) }, onClick = {
                dismiss()
                select(index)
            })
        }
    }
}
