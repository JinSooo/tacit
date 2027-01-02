package top.jinso.tacit.core

import org.json.JSONObject

internal fun JSONObject.optionalString(key: String): String? = if (isNull(key)) null else get(key) as String

internal fun JSONObject.requireLong(key: String): Long = when (val value = get(key)) {
    is Int -> value.toLong()
    is Long -> value
    else -> error("Expected integer: $key")
}
