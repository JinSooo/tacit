package top.jinso.tacit.audio

import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

// Fixtures use whole-conversation batch order. Android labels as speech arrives and never rewrites published text,
// so arrival orders such as a short voice preceding a long one are outside this contract (docs/rules/android.md, 2026-11-23).
class SpeakerContractTest {
    @Test fun participantLabelsMatchSharedFixtures() {
        val fixtures = JSONArray(File("../../schema/fixtures/speaker-consolidation.json").readText())
        for (fixture in fixtures.objects()) {
            val speakers = fixture.getJSONArray("speakers").objects()
            val store = UntranscribedConversationTest.FakeAudioStore()
            for (speaker in speakers) {
                store.index.getJSONArray("speakers").put(
                    JSONObject()
                        .put("id", speaker.getString("local"))
                        .put("seconds", speaker.getDouble("seconds"))
                        .put("vector", speaker.getJSONArray("centroid")),
                )
            }

            val conversation = JSONObject().put("id", "fixture").put("labels", JSONObject())
            store.index.put("conversations", JSONArray().put(conversation))
            val clip = JSONObject().put("conversation", "fixture")
            val ledger = AudioLedger(store)
            val labels = speakers.map { it.getString("local") }.associateWith { ledger.label(clip, it) }
            // Unnumbered voices are each their own participant, all shown as plain "对方".
            val actual = labels.entries.groupBy({ if (it.value == UNNUMBERED) "alone:${it.key}" else "${it.value}" }, { it.key })
                .values.map { it.toSet() }.toSet()
            val unnumbered = fixture.getJSONArray("unnumbered").let { a -> (0 until a.length()).map { a.getString(it) }.toSet() }
            assertEquals(fixture.getString("name"), unnumbered, labels.filterValues { it == UNNUMBERED }.keys)
            val groups = fixture.getJSONArray("groups")
            val expected = (0 until groups.length()).map { index ->
                val group = groups.getJSONArray(index)
                (0 until group.length()).map { group.getString(it) }.toSet()
            }.toSet()
            assertEquals(fixture.getString("name"), expected, actual)
        }
    }
}
