package top.jinso.tacit.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.summary.OpenAIPreset
import top.jinso.tacit.summary.SummaryModel
import top.jinso.tacit.summary.openAIPresets
import top.jinso.tacit.summary.presetModelChoices
import top.jinso.tacit.ui.components.*

// LobeHub Icons (MIT), from collector/Resources/AIProviders. The four complex marks ship
// as lossless 4x assets so scrolling the list never parses their long vector paths.
@Composable
internal fun SummaryServiceIcon(preset: OpenAIPreset?) {
    val mark = when (preset?.id) {
        "deepseek" -> R.drawable.ai_deepseek
        "dashscope" -> R.drawable.ai_qwen
        "kimi" -> R.drawable.ai_kimi
        "bigmodel" -> R.drawable.ai_zhipu
        "ark" -> R.drawable.ai_volcengine
        "minimax" -> R.drawable.ai_minimax
        "siliconflow" -> R.drawable.ai_siliconcloud
        "hunyuan" -> R.drawable.ai_hunyuan
        "qianfan" -> R.drawable.ai_baiducloud
        "stepfun" -> R.drawable.ai_stepfun
        "openrouter" -> R.drawable.ai_openrouter
        else -> R.drawable.src_globe
    }
    val tint = when (mark) {
        R.drawable.ai_deepseek, R.drawable.ai_minimax -> Color.Unspecified
        R.drawable.ai_qwen -> if (tacitColors.ink.luminance() < .5f) Color.Unspecified else Color(0xFF7394FF)
        else -> tacitColors.ink
    }
    Icon(painterResource(mark), null, Modifier.size(24.dp), tint = tint)
}

@Composable
internal fun SummaryServicePicker(
    current: SummaryDraft?, saved: SummaryModel?, dismiss: () -> Unit, select: (SummaryDraft) -> Unit,
) {
    val strings = uiStrings()
    val lang = uiFormat().lang
    val custom = strings.text(R.string.summary_custom_provider)
    SummaryPickerSheet(R.string.summary_choose_service, R.string.summary_search_services, dismiss) { query ->
        val matches = openAIPresets.mapNotNull { it.searchResult(query, current, saved) }
        val showCustom = listOf(custom, "自定义 兼容接口 中转 代理", "OpenAI-compatible custom proxy")
            .any { it.contains(query, ignoreCase = true) }
        val (overseas, domestic) = matches.partition { it.preset?.id == "openrouter" }
        fun group(label: Int, presets: List<SummaryDraft>) {
            if (presets.isEmpty()) return
            item { GroupLabel(strings.text(label), Modifier.padding(bottom = 6.dp)) }
            items(presets, key = { requireNotNull(it.preset).id }) { result ->
                val preset = requireNotNull(result.preset)
                PickerRow(preset.name(lang), current == result, { select(result) }, result.model) {
                    SummaryServiceIcon(preset)
                }
            }
        }
        group(R.string.summary_domestic, domestic)
        group(R.string.summary_overseas, overseas)
        if (matches.isEmpty() && !showCustom) item {
            GroupNote(strings.text(R.string.summary_no_service), Modifier.padding(vertical = 16.dp))
        }
        if (showCustom || matches.isEmpty()) item {
            GroupLabel(strings.text(R.string.summary_custom), Modifier.padding(bottom = 6.dp))
            val draft = current?.takeIf { it.preset == null } ?: SummaryDraft.select(null, saved)
            PickerRow(custom, current == draft, { select(draft) }) { SummaryServiceIcon(null) }
        }
    }
}

@Composable
internal fun SummaryModelPicker(
    preset: OpenAIPreset, current: String, lookupKey: String, dismiss: () -> Unit, select: (String) -> Unit,
) {
    val strings = uiStrings()
    val recommended = remember(preset) { preset.recommended() }
    var models by remember(preset, lookupKey) { mutableStateOf(recommended) }
    // Never request a catalog while typing. A slow or unavailable catalog leaves local choices usable.
    LaunchedEffect(preset, lookupKey) {
        if (preset.supportsModels && lookupKey.isNotBlank()) {
            models = withContext(Dispatchers.IO) { presetModelChoices(preset, lookupKey) }
        }
    }
    SummaryPickerSheet(R.string.summary_choose_model, R.string.summary_search_models, dismiss, limit = 200,
        fitContent = models.size <= 5) { query ->
        val choices = (recommended + current + models).distinct().filter { it.isNotBlank() && it.contains(query, true) }
        val (suggested, others) = choices.partition { it in recommended }
        fun group(label: Int, list: List<String>) {
            if (list.isEmpty()) return
            item { GroupLabel(strings.text(label), Modifier.padding(bottom = 6.dp)) }
            items(list, key = { it }) { model -> PickerRow(model, current == model, { select(model) }) }
        }
        group(R.string.summary_recommended, suggested)
        if (query.isNotEmpty() && query !in choices) item {
            PickerRow(strings.text(R.string.summary_use_name), false, { select(query) }, query)
        }
        group(R.string.summary_other_models, others)
    }
}

@Composable
private fun PickerRow(
    title: String, checked: Boolean, onClick: () -> Unit, detail: String? = null,
    leading: (@Composable () -> Unit)? = null,
) {
    val color = if (checked) tacitColors.accentContainer else Color.Transparent
    Box(Modifier.fillMaxWidth().clip(MaterialTheme.shapes.medium).background(color)
        .selectable(checked, role = Role.RadioButton, onClick = onClick)) {
        SettingsRow(title, status = detail, leading = leading, trailing = {
            if (checked) Icon(PhIcons.Check, null, Modifier.size(20.dp), tint = tacitColors.accent)
        })
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SummaryPickerSheet(
    title: Int, hint: Int, dismiss: () -> Unit, limit: Int = 80, fitContent: Boolean = false,
    rows: LazyListScope.(String) -> Unit,
) {
    val strings = uiStrings()
    val placeholder = strings.text(hint)
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var query by remember { mutableStateOf("") }
    ModalBottomSheet(
        onDismissRequest = dismiss, sheetState = state,
        shape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp),
        containerColor = tacitColors.paper, contentColor = tacitColors.ink,
        dragHandle = { BottomSheetDefaults.DragHandle(color = tacitColors.faint) },
    ) {
        val focus = LocalFocusManager.current
        val height = if (fitContent) Modifier.wrapContentHeight() else Modifier.fillMaxHeight(.85f)
        Column(Modifier.fillMaxWidth().then(height).navigationBarsPadding().padding(horizontal = 16.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(strings.text(title), Modifier.weight(1f).padding(start = 4.dp), style = MaterialTheme.typography.titleLarge)
                IconButton(onClick = dismiss) {
                    Icon(PhIcons.Close, strings.text(R.string.close), Modifier.size(20.dp), tint = tacitColors.muted)
                }
            }
            BasicTextField(
                query, { query = it.filter { ch -> !ch.isISOControl() }.take(limit) },
                Modifier.fillMaxWidth().semantics { contentDescription = placeholder },
                singleLine = true, textStyle = MaterialTheme.typography.bodyLarge.copy(color = tacitColors.ink),
                cursorBrush = SolidColor(tacitColors.accent),
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
                decorationBox = { field ->
                    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
                        .background(tacitColors.fill, MaterialTheme.shapes.medium).padding(start = 12.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Icon(PhIcons.Search, null, Modifier.size(20.dp), tint = tacitColors.muted)
                        Box(Modifier.weight(1f).padding(horizontal = 8.dp)) {
                            if (query.isEmpty()) Text(placeholder, color = tacitColors.muted)
                            field()
                        }
                        if (query.isNotEmpty()) IconButton(onClick = { query = "" }) {
                            Icon(PhIcons.Close, strings.text(R.string.clear_search), Modifier.size(18.dp), tint = tacitColors.muted)
                        }
                    }
                },
            )
            key(query) {
                LazyColumn(Modifier.fillMaxWidth().weight(1f, fill = !fitContent), contentPadding = PaddingValues(vertical = 8.dp)) {
                    rows(query.trim())
                }
            }
        }
    }
}
