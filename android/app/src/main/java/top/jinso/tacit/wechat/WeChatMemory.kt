package top.jinso.tacit.wechat

import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.Secrets
import java.security.MessageDigest

internal data class WeChatChatName(val speakerKeys: Set<String>, val name: String, val usedAt: Long)
internal data class WeChatOwnerChoice(val sender: String?)
internal data class WeChatMemory(
    val owners: Set<String> = emptySet(),
    val others: Set<String> = emptySet(),
    val chats: List<WeChatChatName> = emptyList(),
) {
    fun knownOwners(speakers: List<String>): Set<String> =
        speakers.filter { speakerKey(it) in owners }.toSet()

    fun asksWho(speakers: List<String>): Boolean =
        knownOwners(speakers).isEmpty() && speakers.any { speakerKey(it) !in others }

    fun withOwnerChoice(speakers: List<String>, choice: WeChatOwnerChoice?): WeChatMemory {
        if (choice == null) return this
        require(choice.sender == null || choice.sender in speakers)
        val chosen = choice.sender?.let(::speakerKey)
        val notMe = speakers.filterNot { it == choice.sender }.map(::speakerKey).toSet()
        val selected = setOfNotNull(chosen)
        return copy(owners = (owners - notMe) + selected, others = (others + notMe) - selected)
    }

    fun matchingChat(speakers: Set<String>): WeChatChatName? {
        if (speakers.isEmpty()) return null
        val keys = speakers.map(::speakerKey).toSet()
        if (keys.size == 1) return chats.filter { it.speakerKeys == keys }.maxByOrNull { it.usedAt }
        return chats.map { it to it.speakerKeys.count(keys::contains) }
            .filter { (_, common) -> common >= 2 && common * 2 >= keys.size }
            .maxWithOrNull(compareBy({ it.second }, { it.first.usedAt }))?.first
    }

    fun rememberChat(matched: WeChatChatName?, speakers: Set<String>, name: String, now: Long): WeChatMemory {
        val keys = matched?.speakerKeys.orEmpty() + speakers.map(::speakerKey)
        return copy(chats = chats - listOfNotNull(matched).toSet() + WeChatChatName(keys, Secrets.redact(name).text, now))
    }

    fun json(): JSONObject = JSONObject().put("owners", JSONArray(owners)).put("others", JSONArray(others))
        .put("chats", JSONArray(chats.map {
            JSONObject().put("speakers", JSONArray(it.speakerKeys)).put("name", it.name).put("usedAt", it.usedAt)
        }))

    companion object {
        fun decode(raw: String): WeChatMemory {
            val json = JSONObject(raw)
            val chats = json.getJSONArray("chats")
            return WeChatMemory(json.getJSONArray("owners").strings(), json.getJSONArray("others").strings(),
                List(chats.length()) {
                    val chat = chats.getJSONObject(it)
                    WeChatChatName(chat.getJSONArray("speakers").strings(), chat.getString("name"), chat.getLong("usedAt"))
                })
        }

        // Name comparison stays exact without storing an unredacted speaker name, even inside SQLCipher.
        private fun speakerKey(name: String): String = MessageDigest.getInstance("SHA-256")
            .digest(name.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

        private fun JSONArray.strings(): Set<String> =
            (0 until length()).map(::getString).toSet()
    }
}
