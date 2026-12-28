package top.jinso.tacit.ui

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.buildAnnotatedString
import org.junit.Assert.*
import org.junit.Test
import org.json.JSONArray
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.audio.TranscriptParticipant
import java.io.File
import java.time.Instant
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.summary.ReadingSpelling

class ConversationSourcesTest {
    @Test fun onlyAnExplicitValidLineClockIsShownWhenNoRecordingIsAvailable() {
        assertEquals("00:00:02", transcriptClockLabel("  [00:00:02] 我：还有两张。"))
        assertNull(transcriptClockLabel("我：明天 10:00:00 集合。"))
        assertNull(transcriptClockLabel("[24:61:00] 我：还有两张。"))
    }

    @Test fun expandingASummaryRetainsOneVerbatimAccessibleText() {
        val lead = AnnotatedString("摄影展开幕。")
        assertEquals("摄影展开幕。展览册在门口。", lead.continuedWith("展览册在门口。").text)
        val en = AnnotatedString("Doors open at 10.")
        assertEquals("Doors open at 10.  Pick up a map.", en.continuedWith("  Pick up a map.").text)
        assertEquals(en, en.continuedWith(null))
    }

    @Test fun compactSummaryKeepsTheSameFirstSentenceAsMac() {
        val cases = JSONArray(File("../../schema/fixtures/conversation-summary-preview.json").readText())
        for (i in 0 until cases.length()) {
            val sample = cases.getJSONArray(i)
            assertEquals(sample.getString(1), compactConversationSummary(sample.getString(0)))
        }
    }

    private val first = "Open the blue door."
    private val second = "Put down the box."
    private val record = HistoryRecord("clip", "android.audio", "Practice",
        "我：$first\n我：$second", 1000, 2000, null, "normal", null, 0)
    private val transcript = ConversationTranscript(record, record)

    private fun source(line: Int, revision: String = record.id) = ConversationPointSource(record.id, revision, line)

    private fun available(
        vararg sources: ConversationPointSource,
        transcript: ConversationTranscript = this.transcript,
    ) = availablePointSources(listOf(sources.toList()), mapOf(record.id to transcript)).single()

    private fun reading(transcript: ConversationTranscript, body: String) =
        readableConversation(listOf(transcript), mapOf(transcript.record.id to TranscriptDetail(body)))

    @Test fun cleanedStartsKeepSpellingLinksAttachedToTheRightWord() {
        val words = "我们我们看下纸鸢档案。"
        val root = record.copy(body = "我：$words")
        val paragraph = reading(ConversationTranscript(root, root), root.body).single()
        val mark = ReadingSpelling(6, 10, "纸园档案")
        val linked = buildAnnotatedString {
            append(words)
            addLink(LinkAnnotation.Clickable("original", null, null), mark.start, mark.end)
        }
        val shown = paragraph.readingText(linked, listOf(mark))
        val link = shown.getLinkAnnotations(0, shown.length).single()
        assertEquals("我们看下纸鸢档案。", shown.text)
        assertEquals("纸鸢档案", shown.text.substring(link.start, link.end))
        assertEquals(words, paragraph.readingText(linked, listOf(mark.copy(start = 0, end = 4))).text)
    }

    @Test fun repeatedStartsAreOnlyHiddenInTheReadingCopy() {
        for (group in listOf("repeats", "pauses")) checkReadingCopy(group)
    }

    private fun checkReadingCopy(group: String) {
        val cases = JSONArray(File("../../schema/fixtures/conversation-reading-$group.json").readText())
        for (i in 0 until cases.length()) {
            val sample = cases.getJSONArray(i)
            val words = sample.getString(0)
            val root = record.copy(body = "我：$words")
            val paragraph = reading(ConversationTranscript(root, root), root.body).single()
            assertEquals(words, paragraph.sentences.single().line.text)
            assertEquals(sample.getString(1), paragraph.readingText(AnnotatedString(words)).text)
            val corrected = reading(ConversationTranscript(root, root.copy(id = "revision")), root.body).single()
            assertEquals(words, corrected.readingText(AnnotatedString(words)).text)
        }
    }

    @Test fun sharedReadableConversationFixtures() {
        val cases = JSONArray(File("../../schema/fixtures/conversation-readable.json").readText())
        for (caseIndex in 0 until cases.length()) {
            val sample = cases.getJSONObject(caseIndex)
            val name = sample.getString("name")
            val records = sample.getJSONArray("records")
            val details = mutableMapOf<String, TranscriptDetail>()
            val fragments = (0 until records.length()).map { index ->
                val item = records.getJSONObject(index)
                val id = item.getString("id")
                val body = item.getString("body")
                val root = record.copy(id = id, body = item.optString("original_body", body),
                    start = Instant.parse(item.getString("t_start")).toEpochMilli(),
                    end = Instant.parse(item.getString("t_end")).toEpochMilli())
                val participants = item.optJSONObject("participants")
                details[id] = TranscriptDetail(root.body, participants = participants?.keys()?.asSequence()?.associate {
                    it.toInt() to TranscriptParticipant(name, participants.getInt(it))
                }.orEmpty())
                ConversationTranscript(root, root.copy(id = item.getString("revision_id"), body = body))
            }
            val paragraphs = readableConversation(fragments, details)
            val expected = sample.getJSONArray("turns")
            assertEquals(name, expected.length(), paragraphs.size)
            for ((index, turn) in paragraphs.withIndex()) {
                val wire = expected.getJSONObject(index)
                assertEquals(name, wire.getString("speaker"), turn.line.speaker)
                assertEquals(name, wire.getString("text"), turn.line.text)
                val sources = wire.getJSONArray("sources")
                assertEquals(name, sources.length(), turn.sentences.size)
                for ((i, sentence) in turn.sentences.withIndex()) {
                    val position = sources.getJSONObject(i)
                    assertEquals(name, ConversationPointSource(position.getString("record_id"),
                        position.getString("revision_id"), position.getInt("line_index")), sentence.source)
                    assertEquals(name, position.getInt("start") until position.getInt("end"), sentence.range)
                    assertEquals(name, sentence.line.text, turn.line.text.substring(sentence.range))
                }
            }
            val points = sample.getJSONArray("point_sources")
            val locations = sample.getJSONArray("raw_rows")
            val pointSources = (0 until points.length()).map { index ->
                val sources = points.getJSONArray(index)
                (0 until sources.length()).map {
                    val item = sources.getJSONObject(it)
                    ConversationPointSource(item.getString("record_id"), item.getString("revision_id"), item.getInt("line_index"))
                }
            }
            val byId = fragments.associateBy { it.record.id }
            assertEquals(name, pointSources, availablePointSources(pointSources, byId))
            for ((index, point) in pointSources.withIndex()) {
                for ((i, source) in point.withIndex()) {
                    val row = fragments.takeWhile { it.record.id != source.recordId }.sumOf { it.lines.size } + source.lineIndex
                    assertEquals(name, locations.getJSONArray(index).getInt(i), row)
                }
            }
            val export = conversationShareText(null, "2026-12-10", null, emptyList(), paragraphs) { it }
            assertEquals(name, "2026-12-10" + paragraphs.joinToString("") { "\n\n${it.line.speaker}\n${it.line.text}" }, export)
        }
    }

    @Test fun usesIdentityAcrossFragmentsAndPreservesSameNamedParticipants() {
        val one = record.copy(id = "one", body = "小岚：Check the blank.")
        val two = one.copy(id = "two", body = "小岚：Mark the edge.\n小岚：Confirm the color.")
        val secondVersion = two.copy(id = "two-revised", body = "小岚：Mark both edges.\n小岚：Confirm the color.")
        val firstPerson = TranscriptParticipant("scene", 1)
        val secondPerson = TranscriptParticipant("scene", 2)
        val details = mapOf(one.id to TranscriptDetail(one.body, participants = mapOf(0 to firstPerson)),
            two.id to TranscriptDetail(two.body, participants = mapOf(0 to firstPerson, 1 to secondPerson)))
        val paragraphs = readableConversation(listOf(ConversationTranscript(one, one), ConversationTranscript(two, secondVersion)), details)
        assertEquals(listOf("Check the blank. Mark both edges.", "Confirm the color."), paragraphs.map { it.line.text })
        assertEquals(ConversationPointSource(two.id, secondVersion.id, 0), paragraphs.first().sentences[1].source)
    }

    @Test fun findsOnlyTheCitedSecondSentenceInTheMergedTurn() {
        val source = source(1)
        assertEquals(listOf(source), available(source))
        val paragraph = reading(transcript, "对方 1：$first\n对方 1：$second").single()
        val passage = paragraph.sentences[1]
        assertEquals(source, passage.source)
        assertEquals(first.length + 1 until first.length + 1 + second.length, passage.range)
        assertEquals(second, paragraph.line.text.substring(passage.range))
    }

    @Test fun retainsBothSourcesInCitationOrderAndKeepsRepeatedSentencesSeparate() {
        val repeated = record.copy(body = "我：$first\n我：$first")
        val transcript = ConversationTranscript(repeated, repeated)
        val references = listOf(source(1), source(0))
        assertEquals(references, available(*references.toTypedArray(), transcript = transcript))
        val sentences = reading(transcript, repeated.body).single().sentences
        assertEquals((first.length + 1) until (2 * first.length + 1), sentences[1].range)
        assertEquals(0 until first.length, sentences[0].range)
    }

    @Test fun keepsBlankLinesInTheOriginalNumbering() {
        val withBlank = record.copy(body = "我：$first\n\n我：$second")
        val transcript = ConversationTranscript(withBlank, withBlank)
        val references = available(source(1), source(2), transcript = transcript)
        assertEquals(listOf(source(2)), references)
        assertEquals("我：$second", transcript.lines[2])
        assertEquals(first.length + 1, reading(transcript, withBlank.body).single().sentences.last().range.first)
    }

    @Test fun ignoresSourcesWhoseRecordIsMissing() {
        assertEquals(listOf(emptyList<ConversationPointSource>()),
            availablePointSources(listOf(listOf(source(0))), emptyMap()))
    }

    @Test fun usesTheMatchingCorrectionInBothViews() {
        val correction = record.copy(id = "revision", body = "Leave the box by the window.", corrects = record.id)
        val transcript = ConversationTranscript(record, correction)
        val source = source(0, correction.id)
        assertEquals(listOf(source), available(source, transcript = transcript))
        assertEquals(correction.body, transcript.lines[source.lineIndex])
        assertEquals(source, reading(transcript, correction.body).single().sentences.single().source)
    }

    @Test fun ignoresSourcesForSupersededRevisionsWhileKeepingValidOnes() {
        val correction = record.copy(id = "revision", corrects = record.id)
        val transcript = ConversationTranscript(record, correction)
        val current = source(1, correction.id)
        assertEquals(listOf(current), available(source(0), current, transcript = transcript))
    }

    @Test fun ignoresLineNumbersOutsideTheCurrentBody() {
        assertEquals(listOf(source(1)), available(source(-1), source(1), source(2)))
    }

    @Test fun fallsBackToTheRawLineIfCleanupOmittedIt() {
        val withFiller = record.copy(body = "我：嗯\n我：$second")
        val transcript = ConversationTranscript(withFiller, withFiller)
        assertEquals(listOf(source(0)), available(source(0), transcript = transcript))
        assertEquals(source(1), reading(transcript, withFiller.body).single().sentences.single().source)
        assertEquals("我：嗯", transcript.lines[0])
    }

    @Test fun fallsBackToTheRawLineIfRenderedTextNoLongerMatches() {
        val paragraph = reading(transcript, "我：$second\n我：$first").single()
        assertTrue(paragraph.sentences.all { it.source == null })
    }

    @Test fun legacySummariesWithNullSourcesHaveNoClickablePoints() {
        assertTrue(availablePointSources(null, mapOf(record.id to transcript)).isEmpty())
    }

    @Test fun emptyPointSlotsDoNotShiftLaterCitations() {
        val references = listOf(emptyList(), listOf(source(1)))
        assertEquals(references, availablePointSources(references, mapOf(record.id to transcript)))
    }

    @Test fun longReadingSkipsEmptyTimeIntervalsAndUsesTheFirstAvailableTurn() {
        val cases = JSONArray(File("../../schema/fixtures/conversation-chapters.json").readText())
        for (index in 0 until cases.length()) {
            val row = cases.getJSONObject(index)
            val starts = row.getJSONArray("starts")
            val indices = row.getJSONArray("indices")
            val times = List(starts.length()) { starts.getLong(it) }
            assertEquals(List(indices.length()) { indices.getInt(it) }, conversationChapterIndices(times))
        }
        val body = "我：第一段。\n对方 1：第二段。"
        val root = record.copy(body = body)
        val reading = ConversationTranscript(root, root)
        val details = mapOf(root.id to TranscriptDetail(body, spokenAt = mapOf(0 to 35000L, 1 to 1_235_000L)))
        val turns = readableConversation(listOf(reading), details)
        assertEquals(listOf(35000L, 1_235_000L), turns.map { it.sentences.first().spokenAt })
        assertEquals(listOf(0 to 35000L, 1 to 1_235_000L), conversationChapters(turns, listOf(reading), details))
        val stale = reading.copy(revision = root.copy(id = "changed"))
        assertTrue(conversationChapters(turns, listOf(stale), details).isEmpty())
    }
}
