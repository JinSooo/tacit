package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject

/** Order-independent form of a JSON value for comparing a built body with a shared fixture. */
internal fun canonicalJson(value: Any?): Any? = when (value) {
    is JSONObject -> value.keys().asSequence().toList().sorted().associateWith { canonicalJson(value.get(it)) }
    is JSONArray -> List(value.length()) { canonicalJson(value.get(it)) }
    JSONObject.NULL -> null
    is Number -> value.toDouble()
    else -> value
}
