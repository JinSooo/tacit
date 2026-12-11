package top.jinso.tacit.summary

import java.net.URI
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.i18n.AppLang

internal class OpenAIPreset(private val data: JSONObject) {
    val id: String = data.getString("id")
    val base: String = data.getString("base_url")
    val keyUrl: String = data.getString("key_url")
    val supportsModels: Boolean = data.getBoolean("supports_models")
    val workspacePlaceholder: String? = data.optString("workspace_placeholder").takeIf(String::isNotEmpty)
    private val template = URI(address("workspace"))
    private val rules = data.getJSONArray("request_rules")

    fun name(lang: AppLang): String = data.getString(if (lang == AppLang.EN) "label_en" else "label")
    fun defaultModel(tier: String): String = data.getJSONObject("models").getString(tier)

    fun recommended(available: List<String> = emptyList()): List<String> {
        val alternates = data.getJSONArray("alternate_models")
        return (listOf("minute", "hour", "day").map(::defaultModel) +
            (0 until alternates.length()).map(alternates::getString) + available).distinct()
    }

    fun address(workspaceId: String): String {
        val marker = workspacePlaceholder ?: return base
        return if (workspaceLabel.matches(workspaceId.trim())) base.replace(marker, workspaceId.trim()) else base
    }

    private fun workspaceId(host: String): String? {
        if (workspacePlaceholder == null) return null
        val suffix = template.host.removePrefix("workspace")
        return host.removeSuffix(suffix).takeIf { host.endsWith(suffix) && workspaceLabel.matches(it) }
    }

    fun workspaceFor(address: String): String? = uri(address)?.host?.lowercase()?.let(::workspaceId)

    private fun matchesHost(host: String): Boolean =
        if (workspacePlaceholder == null) host == template.host else workspaceId(host) != null

    fun matches(address: String): Boolean {
        if (workspacePlaceholder != null && address == base) return true
        val url = uri(address) ?: return false
        val host = url.host?.lowercase() ?: return false
        return url.scheme.equals("https", ignoreCase = true) && url.port in listOf(-1, 443) &&
            url.rawUserInfo == null && url.rawQuery == null && url.rawFragment == null && matchesHost(host) &&
            normalizedPath(url) == normalizedPath(template)
    }

    fun requestRule(host: String, model: String): JSONObject? {
        if (!matchesHost(host)) return null
        for (index in 0 until rules.length()) {
            val rule = rules.getJSONObject(index)
            if (Regex(rule.getString("model_pattern"), RegexOption.IGNORE_CASE).matches(model)) return rule
        }
        return null
    }
}

private val workspaceLabel = Regex("[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?")
private fun uri(address: String): URI? = runCatching { URI(address.trim()) }.getOrNull()
private fun normalizedPath(uri: URI): String = uri.rawPath.orEmpty().trimEnd('/').removeSuffix("/chat/completions")

internal val openAIPresets: List<OpenAIPreset> by lazy {
    val catalog = JSONArray(OPENAI_PRESETS_JSON)
    (0 until catalog.length()).map { OpenAIPreset(catalog.getJSONObject(it)) }
}

internal fun openAIPreset(address: String): OpenAIPreset? = openAIPresets.firstOrNull { it.matches(address) }

internal fun hasWorkspacePlaceholder(address: String): Boolean =
    openAIPresets.any { it.workspacePlaceholder?.let(address::contains) == true }

internal fun sameSummaryOrigin(first: String, second: String): Boolean {
    fun origin(address: String): Triple<String?, String, Int>? {
        val uri = uri(address) ?: return null
        val host = uri.host ?: return null
        val scheme = uri.scheme?.lowercase()
        val port = if (uri.port != -1) uri.port else if (scheme == "https") 443 else 80
        return Triple(scheme, host.lowercase(), port)
    }
    return origin(first)?.let { it == origin(second) } == true
}

internal fun applySummaryModelRule(body: JSONObject, model: SummaryModel) {
    val host = uri(model.base)?.host?.lowercase() ?: return
    val rule = openAIPresets.firstNotNullOfOrNull { it.requestRule(host, model.model) } ?: return
    body.remove("reasoning_effort")
    val omit = rule.getJSONArray("omit")
    for (index in 0 until omit.length()) body.remove(omit.getString(index))
    if (rule.getBoolean("omit_response_format")) body.remove("response_format")
    val parameters = rule.getJSONObject("parameters")
    parameters.keys().forEach { key -> body.put(key, parameters.get(key)) }
}

internal fun presetModelChoices(
    preset: OpenAIPreset,
    key: String,
    get: (String, String) -> Pair<Int, String> = SummaryClient.Companion::getModels,
): List<String> {
    if (!preset.supportsModels || key.isBlank()) return preset.recommended()
    val available = runCatching {
        val (status, text) = get("${preset.base}/models", key)
        if (status !in 200..299) return@runCatching emptyList()
        val models = JSONObject(text).getJSONArray("data")
        (0 until models.length()).map { index ->
            val id = models.getJSONObject(index).get("id") as String
            require(id.isNotBlank() && id.length <= 200 && id.none { it.code < 32 || it.code == 127 })
            id
        }.sorted()
    }.getOrDefault(emptyList())
    return preset.recommended(available)
}
