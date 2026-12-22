package top.jinso.tacit.backup

import org.json.JSONArray
import org.json.JSONObject

internal data class CleanupPreview(
    val keep: Int, val remove: Int, val reclaim: Long, val fingerprint: String,
)

internal data class StoredBlock(
    val length: Long, val tag: String?, val version: String?, val digest: String?,
)

// The index is in publication order, even if the phone clock moved backwards.
// Visit retained points first. Only objects first seen after the cut are exclusive.
internal class PhoneInventory {
    val blocks = linkedMapOf<String, StoredBlock>()
    val exclusive = linkedMapOf<String, StoredBlock>()
    val used get() = blocks.values.sumOf { it.length }

    fun scan(
        points: JSONArray, epoch: String, keep: Int,
        name: (String, String) -> String,
        manifest: (String) -> Pair<JSONObject, StoredBlock>,
        inspect: (String, String) -> StoredBlock,
    ) {
        repeat(points.length()) { i ->
            val point = points.getJSONObject(i).point()
            fun add(key: String, info: StoredBlock) {
                blocks[key] = info
                if (i >= keep) exclusive[key] = info
            }
            fun reference(kind: String, id: String) {
                val key = name(kind, id)
                if (key !in blocks) add(key, inspect(kind, id))
            }
            val key = name("point", point.id)
            cloudCheck(key !in blocks)
            val (data, info) = manifest(point.id)
            add(key, info)
            val text = data.getJSONArray("text")
            val clips = data.getJSONArray("clips")
            cloudCheck(data.getInt("v") == 1 && data.getString("epoch") == epoch && text.length() > 0 &&
                point.clips == clips.length() && (point.scope.audio || point.clips == 0))
            repeat(text.length()) { reference("text", text.getString(it)) }
            repeat(clips.length()) {
                val clip = clips.getJSONObject(it)
                clip.getLong("start")
                reference("pcm", clip.getString("id"))
            }
        }
    }
}
