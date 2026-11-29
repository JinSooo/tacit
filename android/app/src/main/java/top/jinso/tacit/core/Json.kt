package top.jinso.tacit.core

import org.json.JSONObject

internal fun JSONObject.optionalString(key: String): String? = if (isNull(key)) null else get(key) as String
