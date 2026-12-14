package top.jinso.tacit.ui

import java.net.URI
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.summary.OpenAIPreset
import top.jinso.tacit.summary.SummaryClient
import top.jinso.tacit.summary.SummaryFailure
import top.jinso.tacit.summary.SummaryModel
import top.jinso.tacit.summary.openAIPreset
import top.jinso.tacit.summary.sameSummaryOrigin

/** The provider is an explicit choice. Typing a URL into Custom must never replace the editor mid-keystroke. */
internal data class SummaryDraft(
    val preset: OpenAIPreset?,
    val address: String,
    val model: String,
    val workspace: String = "",
) {
    val base: String get() = when {
        preset?.workspacePlaceholder == null -> address.trim()
        preset.workspaceFor(address) == workspace -> address.trim()
        else -> preset.address(workspace)
    }

    fun resolve(saved: SummaryModel?, enteredKey: String): SummaryModel {
        val kept = saved?.takeIf { sameSummaryService(it.base, base) }
        return SummaryModel(base, model.trim(), enteredKey.trim().ifBlank { kept?.key.orEmpty() },
            kept?.takeIf { it.model == model.trim() }?.reasoningEffort)
    }

    companion object {
        fun select(preset: OpenAIPreset?, saved: SummaryModel?): SummaryDraft {
            val current = saved?.takeIf { openAIPreset(it.base)?.id == preset?.id }
            val base = current?.base ?: preset?.base.orEmpty()
            return SummaryDraft(preset, base, current?.model ?: preset?.defaultModel("minute").orEmpty(),
                preset?.workspaceFor(base).orEmpty())
        }
    }
}

/** Two tenants behind the same gateway can have different keys, even when only the URL path changes. */
internal fun sameServiceAddress(first: String, second: String): Boolean {
    if (!sameSummaryOrigin(first, second)) return false
    fun path(address: String): String? = URI(address.trim()).run {
        if (rawUserInfo != null || rawQuery != null || rawFragment != null) null else rawPath.trimEnd('/')
    }
    return path(first)?.let { it == path(second) } == true
}

internal fun sameSummaryService(first: String, second: String): Boolean = try {
    sameServiceAddress(SummaryClient.endpointOf(first), SummaryClient.endpointOf(second))
} catch (_: SummaryFailure) {
    false
}

/** The model underneath a search result is the one the user will get when they tap it. */
internal fun OpenAIPreset.searchResult(query: String, editing: SummaryDraft?, saved: SummaryModel?): SummaryDraft? {
    val draft = editing?.takeIf { it.preset == this } ?: SummaryDraft.select(this, saved)
    val term = query.trim()
    if (term.isEmpty()) return draft
    val aliases = when (id) {
        "deepseek" -> "深度求索"
        "dashscope" -> "通义千问 qwen aliyun 阿里云"
        "kimi" -> "月之暗面 moonshot"
        "bigmodel" -> "glm zhipu"
        "ark" -> "doubao 字节 火山引擎"
        "minimax" -> "海螺"
        "siliconflow" -> "硅基"
        "hunyuan" -> "tencent"
        "qianfan" -> "文心 ernie baidu"
        else -> ""
    }
    val choices = recommended()
    val exact = choices.firstOrNull { it.equals(term, ignoreCase = true) }
    if (exact != null) return draft.copy(model = exact)
    if (listOf(id, name(AppLang.ZH), name(AppLang.EN), aliases, draft.model).any { it.contains(term, true) }) return draft
    return choices.firstOrNull { it.contains(term, true) }?.let { draft.copy(model = it) }
}
