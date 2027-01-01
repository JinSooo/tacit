package top.jinso.tacit.ui

import androidx.lifecycle.SavedStateHandle
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.media.*
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

class MediaReadingTest {
    private val date = LocalDate.of(2026, 9, 15)
    private val whenSaved = Instant.parse("2026-09-14T16:02:00Z").toEpochMilli()
    private val zone = ZoneId.of("Asia/Shanghai")
    private val batch = MediaBatch("展厅入口", "左侧入口，方案 C++", true, "tour", whenSaved)
    private val image = MediaItem("photo", batch, 0, "north.JPG", MediaKind.IMAGE, "image/jpeg", 900, MediaState.READY)
    private val video = MediaItem("clip", batch, 1, "demo.mp4", MediaKind.VIDEO, "video/mp4", 144_000,
        MediaState.READY, durationMs = 25_000, cues = listOf(
            MediaCue(CueKind.SPEECH, 3_400, "左侧入口暂时保留", 6_200),
            MediaCue(CueKind.OCR, 18_000, "展厅北门"),
        ))

    @Test fun batchIsOneLocalRowOnTheSaveDayWithoutAddingMovieDurationOrRecordingActions() {
        val days = LocalConversationDays(emptyList(), zone, listOf(video, image))
        assertEquals(setOf(date), days.imports.keys)
        val groups = days.groupsFor(date, emptyMap(), emptySet(), null, "android", zone)
        val row = timelineLines(groups, emptySet(), date, zone).single() as TimelineLine.Row
        assertEquals(listOf(image, video), (row.entry as PhoneTimelineEntry.Imported).files)
        assertEquals(Instant.ofEpochMilli(whenSaved), row.entry.start)
        assertTrue(dayActivity(listOf(row.entry), date, zone).all.isEmpty())
        assertNull(row.entry.editableActivity(emptySet(), emptySet()))
        assertTrue(days.groupsFor(date, emptyMap(), emptySet(), "mac", "android", zone).isEmpty())
        assertEquals(groups, days.groupsFor(date, emptyMap(), emptySet(), "android", "android", zone))
        assertTrue(days.groupsFor(date.plusDays(1), emptyMap(), emptySet(), null, "android", zone).isEmpty())
    }

    @Test fun anUnpairedPhoneCanLocateTheMatchingMemberAndExactCueWithoutSpeakerMarkers() {
        val files = listOf(image, video)
        val speech = findMedia(files, " 左侧入口 ").single()
        assertEquals(MediaTarget("clip", "左侧入口", 0), speech.target)
        assertEquals(3400L, speech.item.cues[speech.target.cue!!].atMs)
        assertEquals("左侧入口暂时保留", speech.snippet.text)
        assertEquals("左侧入口", speech.snippet.text.substring(speech.snippet.highlight))
        assertTrue(speech.item.batch.private)
        val visual = findMedia(files, "北门").single()
        assertEquals(MediaTarget("clip", "北门", 1), visual.target)
        assertEquals(18_000L, visual.item.cues[visual.target.cue!!].atMs)
        assertEquals("photo", findMedia(files, "NoRth.jpg").single().item.id)
        assertEquals("clip", findMedia(files, "demo").single().item.id)
        assertNull(findMedia(files, "方案 c++").single().target.cue)
        assertEquals("photo", findMedia(files, "展厅入口").single().target.id)
        assertTrue(findMedia(files, "   ").isEmpty())
        assertTrue(findMedia(listOf(image), "北门").isEmpty())
    }

    @Test fun aModelProblemLeavesTheSavedOriginalVisibleWithNoInventedTranscript() {
        val failed = video.copy(state = MediaState.FAILED, failure = MediaFailure.MODEL, cues = emptyList())
        assertEquals(failed, findMedia(listOf(failed), "demo.mp4").single().item)
        assertTrue(findMedia(listOf(failed), "暂时保留").isEmpty())
        assertEquals("0:03", mediaClock(3_400))
        assertEquals("1:00:02", mediaClock(3_602_040))
    }

    @Test fun rotationAndPlayerRetryKeepTheLastPositionPausedForThisDetailOnly() {
        val saved = SavedStateHandle()
        val reading = ReadingModel(saved)
        val hit = findMedia(listOf(video), "北门").single().target
        reading.media = hit
        fun player(item: MediaItem = video) = MediaPlayback(item, checkNotNull(reading.mediaSession))
        val first = player()
        assertEquals(18_000L, first.position)
        first.seek(9_870)
        first.pause()
        val rotated = player()
        first.seek(0) // A late event from the outgoing view must not move the new player.
        assertEquals(9_870L, rotated.position)
        assertFalse(rotated.playing)
        rotated.seek(21_000)
        rotated.fail()
        assertTrue(rotated.failed)
        val retried = player(video.copy(cues = emptyList()))
        rotated.seek(0)
        assertEquals(21_000L, retried.position)
        assertFalse(retried.playing)
        assertFalse(retried.prepared)
        assertFalse(retried.failed)
        assertNull(ReadingModel(saved).media)
        assertTrue(saved.keys().isEmpty())
    }

    @Test fun switchingFilesAndReopeningTheSameSearchHitStartFreshEvenIfTheOldPageLingers() {
        val reading = ReadingModel()
        val hit = findMedia(listOf(video), "左侧入口").single().target
        fun player(item: MediaItem) = MediaPlayback(item, checkNotNull(reading.mediaSession))
        reading.media = hit
        val leaving = player(video)
        leaving.seek(8_000)
        val audio = video.copy(id = "another", kind = MediaKind.AUDIO, cues = emptyList())
        reading.media = MediaTarget(audio.id)
        val next = player(audio)
        assertEquals(0L, next.position)
        next.seek(7_000)
        leaving.seek(9_000)
        assertEquals(7_000L, player(audio).position)
        reading.media = hit
        assertEquals(3_400L, player(video).position)
        val closing = player(video)
        closing.seek(12_000)
        reading.media = null
        assertNull(reading.mediaSession)
        reading.media = hit
        closing.seek(18_000)
        assertEquals(3_400L, player(video).position)
        assertFalse(player(video).playing)
    }
}
