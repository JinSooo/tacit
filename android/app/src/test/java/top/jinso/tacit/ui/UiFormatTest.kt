package top.jinso.tacit.ui

import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings
import top.jinso.tacit.R
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.json.JSONObject
import org.junit.Test
import top.jinso.tacit.sync.objects
import java.io.File
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId

class UiFormatTest {
    @Test fun aBackupReviewUsesTheExclusiveBoundaryAndKeepsClockSuffixesTogether() {
        val zone = ZoneId.of("Asia/Shanghai")
        fun time(wall: String) = LocalDateTime.parse("2026-12-12T$wall").atZone(zone).toInstant().toEpochMilli()
        fun window(lang: AppLang, start: String, duration: Long) =
            UiFormat(TestStrings(lang), lang, false, zone).backupWindow(time(start) until time(start) + duration, time(start))
        assertEquals("Dec\u00a012, 10:00–10:02\u00a0AM", window(AppLang.EN, "10:00", 120_000L))
        assertEquals("Dec\u00a012, 11:59\u00a0AM–12:01\u00a0PM", window(AppLang.EN, "11:59", 120_000L))
        assertEquals("Dec\u00a012, 11:59\u00a0PM – Dec\u00a013, 12:00\u00a0AM", window(AppLang.EN, "23:59", 60_000L))
        assertEquals("12\u00a0月\u00a012\u00a0日 10:00–10:02", window(AppLang.ZH, "10:00", 120_000L))
        assertEquals("12\u00a0月\u00a012\u00a0日 10:02:14–10:02:22", window(AppLang.ZH, "10:02:14", 8_000L))
        assertEquals("12\u00a0月\u00a012\u00a0日 10:01:58–10:02:04", window(AppLang.ZH, "10:01:58", 6_000L))
        assertEquals("Dec\u00a012, 11:59:58\u00a0AM–12:00:04\u00a0PM", window(AppLang.EN, "11:59:58", 6_000L))
    }

    @Test fun chatClocksMoveAboveTheMessageOnlyWhenSpaceIsTight() {
        fun phone(width: Int, scale: Float, lang: AppLang = AppLang.ZH) =
            UiFormat(TestStrings(lang), lang, false, fontScale = scale, screenWidthDp = width)
        assertFalse(phone(320, 1f).stackTimes)
        assertTrue(phone(320, 2f).stackTimes)
        assertTrue(phone(360, 1.5f, AppLang.EN).stackTimes)
        assertFalse(phone(600, 2f, AppLang.EN).stackTimes)
    }

    private val chinese = UiFormat(TestStrings(AppLang.ZH), AppLang.ZH, use24Hour = false)

    @Test fun recordedClocksUseTheHeaderConventionWithoutChangingSpokenText() {
        val strings = TestStrings(AppLang.EN)
        val format = UiFormat(strings, AppLang.EN, false)
        val raw = "[13:10:00] Me: read [13:10:00]\n[00:01:02] OK\n[28:00:00] invalid"
        assertEquals("1:10:00 PM", format.transcriptClock("13:10:00"))
        assertEquals("[1:10:00 PM] Me: read [13:10:00]\n[12:01:02 AM] OK\n[28:00:00] invalid", format.transcriptTimes(raw))
        assertEquals(raw, UiFormat(strings, AppLang.EN, true).transcriptTimes(raw))
        assertEquals(raw, chinese.transcriptTimes(raw))
    }

    @Test fun englishLabelsHandleClockWidthDurationsAndPlurals() {
        val strings = TestStrings(AppLang.EN)
        val format = UiFormat(strings, AppLang.EN, use24Hour = false)
        val time = LocalDateTime.parse("2026-11-25T12:45:00").atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        assertEquals("12:45 PM", format.clock(time))
        assertEquals("12:45", UiFormat(strings, AppLang.EN, use24Hour = true).clock(time))
        assertEquals("Nov 25, 12:45 PM", format.dateAndClock(time))
        assertEquals("Less than a minute", format.durationLabel(10_000))
        assertEquals("22 秒", chinese.recordingDuration(22_000))
        assertEquals("22 sec", format.recordingDuration(22_000))
        assertEquals("1 min", format.recordingDuration(59_700))
        assertEquals(null, format.recordingDuration(0))
        assertEquals("9 hr 27 min", format.durationLabel(567 * 60_000L))
        assertEquals("Phone recording", format.sourceName("android.audio"))
        assertEquals("Apple Watch recording", format.sourceName("watch.audio"))
        assertEquals("Conversation", recordTitle("对话记录", "watch.audio", strings))
        assertEquals("1 day", format.retentionLabel(1))
        assertEquals("2 days", format.retentionLabel(2))
        assertEquals("1 record", strings.quantity(R.plurals.record_count, 1, "1"))
        assertEquals("1,234 records", strings.quantity(R.plurals.record_count, 1234, "1,234"))
    }

    @Test fun windowsRecordsUseTheSameRecognizableSymbolsAndNamesAsMacRecords() {
        val english = UiFormat(TestStrings(AppLang.EN), AppLang.EN, use24Hour = true)
        for ((kind, icon) in mapOf("wechat" to R.drawable.src_chats_circle, "audio" to R.drawable.src_wave,
            "browser" to R.drawable.src_globe, "screen" to R.drawable.src_app_window)) {
            assertEquals(icon, top.jinso.tacit.ui.components.sourceMark("windows.$kind").glyph)
            assertEquals(icon, top.jinso.tacit.ui.components.sourceMark("mac.$kind").glyph)
            for (format in listOf(chinese, english)) {
                assertEquals(format.sourceName("mac.$kind"), format.sourceName("windows.$kind"))
            }
        }
    }

    @Test fun sourceNamesUseUserFacingLabels() {
        assertEquals("手机录音", chinese.sourceName("android.audio"))
        assertEquals("手表录音", chinese.sourceName("watch.audio"))
        assertEquals("Apple Watch", chinese.deviceName("watch"))
        assertTrue(hasSpeakerMarkers("watch.audio"))
        assertEquals("对话", chinese.sourceName("mac.audio"))
        assertEquals("手机聊天", chinese.sourceName("android.notification"))
        assertEquals("手机应用", chinese.sourceName("android.usage"))
        assertEquals("AI 补写", chinese.sourceName("manual.agent"))
        assertEquals("终端", chinese.sourceName("mac.shell"))
        assertEquals("Git", chinese.sourceName("mac.git"))
        assertEquals("剪贴板", chinese.sourceName("mac.clipboard"))
        assertEquals("文件", chinese.sourceName("mac.file"))
        assertEquals("日历", chinese.sourceName("mac.calendar"))
        assertEquals("其他", chinese.sourceName("unknown.source"))
    }

    @Test fun detailTimeShowsOneClockWithinAMinuteAndBothDatesAcrossMidnight() {
        fun time(local: String) = LocalDateTime.parse(local).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        val start = time("2026-11-25T23:59:10")
        assertEquals("2026 年 11 月 25 日 23:59 · 不到 1 分钟",
            chinese.detailTimeLabel(start, time("2026-11-25T23:59:45"), true))
        assertEquals("2026 年 11 月 25 日 23:59–2026 年 11 月 26 日 00:00 · 1 分钟",
            chinese.detailTimeLabel(start, time("2026-11-26T00:00:25"), true))
        assertEquals("14:20–14:23", chinese.timeRangeLabel(time("2026-11-25T14:20:05"), time("2026-11-25T14:23:10")))
        assertEquals("14:20", chinese.timeRangeLabel(time("2026-11-25T14:20:05"), time("2026-11-25T14:20:45")))
        assertEquals("11 月 25 日 23:59–11 月 26 日 00:02", chinese.timeRangeLabel(start, time("2026-11-26T00:02:00")))
        val english12 = UiFormat(TestStrings(AppLang.EN), AppLang.EN, use24Hour = false)
        assertEquals("2:20 PM–2:23 PM", english12.timeRangeLabel(time("2026-11-25T14:20:05"), time("2026-11-25T14:23:10")))
        assertEquals("1,234", countLabel(1234))
    }

    @Test fun timelineRowsShowWhenASegmentStartedAndEnded() {
        val example = JSONObject(File("../../schema/fixtures/segment-times.json").readText())
        val format = UiFormat(TestStrings(AppLang.ZH), AppLang.ZH, use24Hour = false, zone = ZoneId.of(example.getString("zone")))
        for (sample in example.getJSONArray("cases").objects()) {
            fun time(key: String) = OffsetDateTime.parse(sample.getString(key)).toInstant()
            if (sample.has("recent")) {
                assertEquals(sample.getString("recent") to null, format.recentTime(time("start"), time("end")))
            }
            val (start, end) = format.segmentTimes(time("start"), time("end"), sample.getDouble("active_seconds"))
            val expected = sample.getJSONArray("expected")
            assertEquals(sample.getString("name"), (0 until expected.length()).map(expected::getString), listOfNotNull(start, end))
        }
    }

    // 精简声音列表：设置页只管理“我”的声音，不平铺陌生人列表。
    @Test fun myVoiceOverviewShowsConfirmedMacSyncOrLongestPlayableCandidate() {
        fun voice(
            id: String,
            me: Boolean,
            seconds: Double,
            last: Long?,
            name: String? = null,
            ignored: Boolean = false,
            sampleAvailable: Boolean = true,
        ) = top.jinso.tacit.audio.AudioSpeaker(id, me, ignored, 1, seconds, sampleAvailable, name, 1, last)

        val day = LocalDateTime.parse("2026-11-25T10:00:00").atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        val confirmed = myVoiceOverview(
            listOf(
                voice("a", true, 30.0, day - 86_400_000),
                voice("b", true, 90.0, day),
                voice("c", false, 600.0, null),
                voice("d", false, 40.0, day, ignored = true),
            ),
            hasLocalVoice = false,
        )
        assertEquals(listOf("b", "a"), confirmed.confirmed.map { it.id })
        assertFalse(confirmed.hasVoiceprint)
        assertNull(confirmed.candidate)
        assertEquals("今天 10:00 · 共 1 分钟", chinese.speakerStatus(confirmed.confirmed[0], now = day + 3_600_000))
        assertEquals("昨天 10:00 · 不到 1 分钟", chinese.speakerStatus(confirmed.confirmed[1], now = day + 3_600_000))

        val voiceprintOnly = myVoiceOverview(listOf(voice("c", false, 600.0, day)), hasLocalVoice = true)
        assertTrue(voiceprintOnly.confirmed.isEmpty())
        assertTrue(voiceprintOnly.hasVoiceprint)
        assertNull(voiceprintOnly.candidate)

        val unconfirmed = myVoiceOverview(
            listOf(
                voice("named", false, 300.0, day, name = "小林"),
                voice("expired", false, 200.0, day, sampleAvailable = false),
                voice("ignored", false, 180.0, day, ignored = true),
                voice("short", false, 25.0, day),
                voice("long", false, 90.0, day),
            ),
            hasLocalVoice = false,
        )
        assertTrue(unconfirmed.confirmed.isEmpty())
        assertFalse(unconfirmed.hasVoiceprint)
        assertEquals("long", unconfirmed.candidate?.id)
        assertEquals(0, unconfirmed.skippedCandidateCount)
        assertEquals("共 10 分钟", chinese.speakerStatus(voice("c", false, 600.0, null), now = day))

        // 升级前已命名的可试听声音在无其他匿名候选时仍可作为回退候选，避免无法确认“我”。
        val namedOnly = myVoiceOverview(
            listOf(voice("named", false, 120.0, day, name = "小林")),
            hasLocalVoice = false,
        )
        assertEquals("named", namedOnly.candidate?.id)
        assertEquals(0, namedOnly.skippedCandidateCount)

        // 全部可试听候选被误点“不是”跳过时，暴露 skippedCandidateCount 供设置页恢复。
        val allSkipped = myVoiceOverview(
            listOf(
                voice("ignored-playable", false, 180.0, day, ignored = true, sampleAvailable = true),
                voice("ignored-expired", false, 120.0, day, ignored = true, sampleAvailable = false),
            ),
            hasLocalVoice = false,
        )
        assertNull(allSkipped.candidate)
        assertEquals(1, allSkipped.skippedCandidateCount)
    }

    @Test fun accelerationCopyExplainsNpuPurposeAndStatesInBothLanguages() {
        val zh = TestStrings(AppLang.ZH)
        val en = TestStrings(AppLang.EN)

        assertEquals("芯片加速转写", zh.text(R.string.acceleration))
        assertEquals("Hardware acceleration", en.text(R.string.acceleration))

        val zhUnprepared = accelerationDisplay(ready = false, fallback = false, strings = zh)
        assertEquals("用手机 NPU 加快本机转写并更省电（约 162 MB，可选）", zhUnprepared.status)
        assertNull(zhUnprepared.value)
        assertFalse(zhUnprepared.problem)

        val zhEnabled = accelerationDisplay(ready = true, fallback = false, strings = zh)
        assertNull(zhEnabled.status)
        assertEquals("已启用", zhEnabled.value)
        assertFalse(zhEnabled.problem)

        val zhFallback = accelerationDisplay(ready = true, fallback = true, strings = zh)
        assertEquals("暂时不可用，已自动改用普通转写", zhFallback.status)
        assertNull(zhFallback.value)
        assertTrue(zhFallback.problem)

        val enUnprepared = accelerationDisplay(ready = false, fallback = false, strings = en)
        assertEquals("Uses your phone's NPU for faster, lower-power transcription (~162 MB, optional)", enUnprepared.status)
        assertNull(enUnprepared.value)
        assertFalse(enUnprepared.problem)

        val enEnabled = accelerationDisplay(ready = true, fallback = false, strings = en)
        assertNull(enEnabled.status)
        assertEquals("Enabled", enEnabled.value)
        assertFalse(enEnabled.problem)

        val enFallback = accelerationDisplay(ready = true, fallback = true, strings = en)
        assertEquals("Temporarily unavailable; switched to standard transcription", enFallback.status)
        assertNull(enFallback.value)
        assertTrue(enFallback.problem)
    }
}
