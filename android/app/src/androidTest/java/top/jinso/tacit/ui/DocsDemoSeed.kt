package top.jinso.tacit.ui

import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.BuildConfig
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.STORED_CONVERSATION_TITLE
import top.jinso.tacit.audio.audioPublication
import top.jinso.tacit.audio.isMeSpeaker
import top.jinso.tacit.audio.objects
import top.jinso.tacit.audio.putVector
import top.jinso.tacit.core.Draft
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sources.Sources
import java.time.LocalDate
import java.time.ZoneId
import java.util.UUID

private const val DEMO_PREFIX = "tacit-docs-demo-"
private const val DEMO_RECORD_APP = "tacit-docs-demo"
private const val DEMO_SELF = "${DEMO_PREFIX}self"
private const val CLIP_SECONDS = 20

/** Opt-in fixture for screenshots of the installed debug app. */
@RunWith(AndroidJUnit4::class)
class DocsDemoSeed {
    @Test fun replaceDemo() {
        val args = InstrumentationRegistry.getArguments()
        if (args.getString("docsDemo") != "true") return // verify-device.py runs unfiltered, including on phones.
        check(BuildConfig.DEBUG && Build.HARDWARE in setOf("ranchu", "goldfish")) {
            "Docs demo data requires a debug build on an Android emulator."
        }
        val language = args.getString("lang") ?: "en"
        require(language == "en" || language == "zh") { "Use lang=en or lang=zh." }
        val clear = args.getString("clear") == "true"
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as TacitApp
        val vault = app.vault
        val runtime = AudioRuntime.get(app)
        synchronized(runtime.lock) {
            synchronized(vault) {
                check(clear || vault.syncConnection() == null) { "Seed an unpaired emulator." }
                clearDemo(runtime, vault)
                if (!clear) {
                    // Ingest still applies the normal recording-source check. Restore the setting even on failure.
                    val enabled = app.prefs.enabled(Sources.AUDIO)
                    if (!enabled) app.prefs.setEnabled(Sources.AUDIO, true)
                    try {
                        val self = demoNarrator(runtime)
                        val zone = ZoneId.systemDefault()
                        val today = LocalDate.now(zone)
                        for (scene in demoScenes(language)) writeScene(runtime, vault, self, scene, today, zone)
                    } finally {
                        if (!enabled) app.prefs.setEnabled(Sources.AUDIO, false)
                    }
                }
                runtime.changed()
            }
        }
    }

    private fun clearDemo(runtime: AudioRuntime, vault: Vault) {
        val originals = vault.localConversationRecords().filter { (record, _) -> record.app == DEMO_RECORD_APP }
        check(originals.none { it.second != null }) { "A demo record has a correction. Remove it in the app first." }
        for ((record, _) in originals) vault.delete(record.id) // Also removes that record's summary.
        val store = runtime.store
        val index = store.index
        val conversations = index.optJSONArray("conversations")?.objects().orEmpty()
        val transcripts = store.transcripts()
        val keptConversations = conversations.filterNot { it.getString("id").startsWith(DEMO_PREFIX) }
        val keptTranscripts = transcripts.filterNot { it.getString("conversationId").startsWith(DEMO_PREFIX) }
        if (keptConversations.size != conversations.size || keptTranscripts.size != transcripts.size) {
            index.put("conversations", JSONArray(keptConversations))
            index.put("transcripts", JSONArray(keptTranscripts))
            store.commit()
        }
        // Delete the exact encrypted fixture file, including any unfinished atomic write.
        store.removeAtomic(store.itemFile(DEMO_SELF, ".speaker.enc"))
        index.put("speakers", JSONArray(store.speakers().filterNot { it.getString("id") == DEMO_SELF }))
    }

    private fun demoNarrator(runtime: AudioRuntime): String {
        val store = runtime.store
        val existing = store.speakers().firstOrNull { isMeSpeaker(it, null) }
        if (existing != null) return existing.getString("id")
        // Real embeddings have more than one dimension, so this marker cannot match a recorded voice.
        val speaker = JSONObject().put("id", DEMO_SELF).put("me", true)
            .put("order", System.currentTimeMillis()).put("seconds", 0).put("segments", 0)
            .put("conversations", JSONArray()).putVector("vector", floatArrayOf(1f))
        store.saveSpeakers(listOf(speaker))
        store.index.getJSONArray("speakers").put(speaker)
        return DEMO_SELF
    }

    private fun writeScene(
        runtime: AudioRuntime, vault: Vault, self: String, scene: DemoScene, today: LocalDate, zone: ZoneId,
    ) {
        val store = runtime.store
        val ledger = runtime.ledger
        val conversationId = DEMO_PREFIX + scene.key
        val date = today.minusDays(scene.daysAgo)
        val start = date.atTime(scene.hour, scene.minute).atZone(zone).toInstant().toEpochMilli()
        val end = start + scene.minutes * 60_000L
        val speakers = listOf(self, "${conversationId}-guest-1", "${conversationId}-guest-2")
        // Keep the canonical speaker numbers stable across clips. The two guest IDs have no stored voiceprints.
        val labels = JSONObject().put(speakers[1], 1).put(speakers[2], 2).put(self, 3)
        val conversations = store.index.optJSONArray("conversations")
            ?: JSONArray().also { store.index.put("conversations", it) }
        conversations.put(JSONObject().put("id", conversationId).put("labels", labels))

        // Model the surviving transcript index after raw audio has expired. Each published clip has two turns.
        val chunks = scene.turns.chunked(2)
        val recordIds = chunks.mapIndexed { index, turns ->
            val clipStart = start + (end - start - CLIP_SECONDS * 1_000L) * index / chunks.lastIndex
            val utterances = turns.mapIndexed { turnIndex, (person, text) ->
                JSONObject().put("start", turnIndex * 10 * SAMPLE_RATE).put("length", 10 * SAMPLE_RATE)
                    .put("speaker", speakers[person]).put("text", text)
            }
            val clip = JSONObject().put("id", UUID.randomUUID().toString()).put("conversation", conversationId)
                .put("start", clipStart).put("samples", CLIP_SECONDS * SAMPLE_RATE)
                .put("utterances", JSONArray(utterances))
            val publication = checkNotNull(audioPublication(clip, utterances, zone) { ledger.transcriptLabel(clip, it) })
            val record = checkNotNull(vault.ingest(Draft(
                source = Sources.AUDIO, title = STORED_CONVERSATION_TITLE, body = publication.body,
                start = publication.start, end = publication.end, app = DEMO_RECORD_APP,
                sourceRef = "audio:${publication.clipId}", method = "asr",
            ), publication.offset))
            ledger.persistTranscript(clip, record)
            record
        }
        store.commit()
        scene.summary?.let {
            check(vault.saveOwnSummary(ConversationSummary(conversationId, recordIds, start, end, it.title, it.body, it.points),
                checkNotNull(vault.summaryInputRevisions(recordIds))))
        }
    }
}

private data class DemoSummary(val title: String, val body: String, val points: List<String>)

private data class DemoScene(
    val key: String,
    val daysAgo: Long,
    val hour: Int,
    val minute: Int,
    val minutes: Int,
    val turns: List<Pair<Int, String>>,
    val summary: DemoSummary? = null,
)

private fun demoScenes(language: String): List<DemoScene> = if (language == "zh") listOf(
    DemoScene("harbor", 0, 9, 40, 25, listOf(
        0 to "潮声计划的老码头访谈，先按渡船、绳结和夜班分三节吧。",
        1 to "盐灯叔提到雾里的铜铃，那段放在渡船一节开头正合适。",
        0 to "那张码头照片我想留整页，右边的雾里还能看见旧浮标。",
        2 to "照片下面可以只写年份，长一点的故事挪到对页。",
        1 to "目录里的夜班还指向第十六页，排完照片就要改成十八页。",
        0 to "我先核对照片的图注，再把新版目录发给印刷间。",
        2 to "周四我去看打样，顺便问浅灰的雾能不能印出来。",
        0 to "好，三个拿不准的地名继续留在校对清单里。",
    ), DemoSummary(
        "老码头访谈册改按话题编排",
        "潮声计划把老码头的访谈分成渡船、绳结和夜班三节。码头照片留整页，夜班一节的新页码是十八。",
        listOf("核对照片图注和目录页码。", "周四看印刷样张。", "保留三处待核对的地名。"),
    )),
    DemoScene("maps", 0, 14, 10, 22, listOf(
        0 to "灯塔的第一版离线地图按省下载，先让人在出门前看见地图包大小。",
        1 to "石苔姐在雾松岭打开地图时没信号，但昨天存的路线还能看。",
        0 to "那就把下载入口放在省名旁边，别藏在路线详情里。",
        2 to "大的地图包能不能先显示要占多少空间？",
        0 to "显示估算大小，下载中断后从已经下好的地方接着下。",
        1 to "路线照片先留在线上，不然一个省的包又要大一圈。",
        2 to "我周末会用飞行模式走一遍回程，看看能不能找到岔口。",
        0 to "也看一下切到隔壁省时，有没有提示地图还没下载。",
    )),
    DemoScene("captions", 1, 16, 0, 20, listOf(
        0 to "潮声计划里那张旧浮标照片，能确认拍的是北堤还是西堤吗？",
        1 to "盐灯叔说北堤的护栏有两个豁口，照片里刚好能数出来。",
        0 to "我会把北堤写进照片图注，暂时把拍摄年份留空。",
        1 to "背面有一道蓝铅笔印，等把高分辨率扫描放大再看。",
        0 to "档案里的原照片先不裁切，印刷时再去掉右下角的裂口。",
        1 to "行，我明天带一张渡船票来，票背面也许有那个年份。",
    )),
) else listOf(
    DemoScene("harbor", 0, 9, 40, 25, listOf(
        0 to "For Tide Notes, let's split the harbor interviews into ferries, ropework, and the night shift.",
        1 to "Uncle Saltlamp remembers hearing the brass bell in the fog; that belongs at the start of the ferry section.",
        0 to "I'd give the harbor photo a whole page so we can still see the old buoy through the fog.",
        2 to "Put the year under the photo and let the longer story run on the facing page.",
        1 to "The contents still send readers to page sixteen for the night shift, but it'll start on eighteen after we lay out the photo.",
        0 to "I'll check the caption and send the revised contents to the print room.",
        2 to "I'll look at the proof on Thursday and ask if the fog will hold up in light gray.",
        0 to "Good, let's leave those three uncertain place names on the proofing list.",
    ), DemoSummary(
        "The harbor booklet gets a new layout",
        "Tide Notes split the old harbor interviews into ferries, ropework, and the night shift. The harbor photo gets a full page, and the night shift now starts on page eighteen.",
        listOf("Check the photo caption and contents.", "Review the print proof on Thursday.", "Keep three place names on the proofing list."),
    )),
    DemoScene("maps", 0, 14, 10, 22, listOf(
        0 to "Lighthouse should offer offline maps by province and show the package size before hikers leave home.",
        1 to "Pebblemoss lost signal on Fogpine Ridge, but she could still see the route she'd saved the night before.",
        0 to "Put the download button next to the province name where people can find it easily.",
        2 to "Can we show how much space the larger packages need?",
        0 to "Show an estimate and resume the download where it stopped if the connection drops.",
        1 to "Let's leave trail photos online for now so the packages stay small.",
        2 to "I'll hike the return route in airplane mode this weekend and check that I can find the fork.",
        0 to "Try crossing into the next province too and see what the app says when its map is missing.",
    )),
    DemoScene("captions", 1, 16, 0, 20, listOf(
        0 to "Can we tell if the old buoy photo in Tide Notes shows the north or the west breakwater?",
        1 to "Uncle Saltlamp says the north railing had two gaps and you can count both in the photo.",
        0 to "I'll put the north breakwater in the photo caption and leave the year blank for now.",
        1 to "There's a blue pencil mark on the back that we can check once we have the full-resolution scan.",
        0 to "Keep the archive photo uncropped so the printer can trim the torn corner in the layout.",
        1 to "I'll bring in a ferry ticket tomorrow in case the year is on the back.",
    )),
)
