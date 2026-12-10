package top.jinso.tacit.ui

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.objects
import top.jinso.tacit.sync.strings
import java.io.File
import java.time.LocalDate
import java.time.ZoneOffset

@RunWith(Parameterized::class)
class PhoneTimelineEntriesTest(private val id: String, private val sample: JSONObject) {
    @Test fun buildsDailyRowsAndSharedDetails() {
        val local = sample.getJSONArray("local").objects()
        val today = LocalDate.of(2030, 5, 1)
        fun date(value: JSONObject) = LocalDate.parse(value.optString("localDate", today.toString()))
        fun start(value: JSONObject) = date(value).atStartOfDay(ZoneOffset.UTC).toInstant()
        val records = local.flatMap { row ->
            row.getJSONArray("record_ids").strings().map { root ->
                val time = start(row).toEpochMilli()
                val sensitivity = if (row.optBoolean("private")) "private" else "normal"
                HistoryRecord(root, "android.audio", "对话", "明天下午去看展。", time, time + 60_000, null, sensitivity, null, 0)
            }
        }.associateBy(HistoryRecord::id)
        val rowNames = local.flatMap { row -> row.getJSONArray("record_ids").strings().map { it to row.getString("id") } }.toMap()
        fun name(row: AudioConversationRow) = rowNames.getValue(row.records.first().id)
        val scenes = local.filter { it.optBoolean("audioIndex", true) }.map { row ->
            val time = start(row).toEpochMilli()
            AudioConversation(row.getString("id"), time, time + 60_000, emptyList(), row.getJSONArray("record_ids").strings())
        }
        val rowsByDay = localConversationDays(phoneConversationRows(scenes, records), ZoneOffset.UTC)

        fun projection(raw: List<JSONObject>) = raw.mapIndexed { index, value ->
            LocalTimelineItem(date(value), TimelineItem(
                value.getString("id"), start(value).plusSeconds(100L - index), "去看展", "",
                emptyList(), emptySet(), value.optJSONArray("record_ids")?.strings().orEmpty().toSet(),
            ))
        }.groupBy(LocalTimelineItem::canonicalDate).mapValues { (_, entries) ->
            // LocalTimelineDay arrives oldest first, while the screen lists newest first.
            LocalTimelineDay(null, entries.sortedBy { it.item.start })
        }

        val after = projection(sample.getJSONArray("projection").objects())
        val entries = (rowsByDay.keys + after.keys).flatMap { day ->
            phoneTimelineEntries(rowsByDay[day].orEmpty(), after[day], records.keys)
        }
        assertEquals(sample.getJSONArray("expectStandalone").strings(),
            entries.filterIsInstance<PhoneTimelineEntry.Local>().map { name(it.row) })
        val shared = entries.filterIsInstance<PhoneTimelineEntry.Shared>()
        val expected = sample.getJSONArray("expectShared").objects()
        assertEquals(expected.map { it.getString("segment") }, shared.map { it.segment.item.id })
        expected.zip(shared).forEach { (want, actual) ->
            assertEquals(want.getJSONArray("embedded").strings(), actual.localRows.map(::name))
            assertEquals(want.getJSONArray("remoteRoots").strings().toSet(), actual.remoteRoots)
        }

        sample.optJSONObject("beforeRoleChange")?.let { before ->
            val authorized = projection(before.getJSONArray("projection").objects())
            val open = before.getJSONArray("openDetails").strings()
            assertEquals(open, phoneTimelineEntries(rowsByDay[today].orEmpty(), authorized[today], records.keys)
                .filterIsInstance<PhoneTimelineEntry.Shared>().map { it.segment.item.id })
            assertEquals(sample.getJSONArray("expectOpenRemoteDetails").strings(), shared.map { it.segment.item.id }.filter { it in open })
        }
    }

    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun samples(): List<Array<Any>> =
            JSONObject(File("../../schema/fixtures/device-local-conversation.json").readText())
                .getJSONArray("home").objects().map { arrayOf(it.getString("id"), it) }
    }
}
