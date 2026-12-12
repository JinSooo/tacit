package top.jinso.tacit.audio

import android.content.Context
import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URI
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.core.Draft
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.*

@RunWith(AndroidJUnit4::class)
class SegmentDeleteSyncDeviceTest {
    @Test fun syntheticRecorder() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val assets = instrumentation.context.assets
        // Only the isolated runner packages a short-lived loopback rendezvous.
        if ("segment-sync-port" !in assets.list("").orEmpty()) return
        val port = assets.open("segment-sync-port").bufferedReader().use { it.readText().toInt() }
        require(port in 1024..65535 && port != 8787)
        val base = instrumentation.targetContext
        val name = "sync-" + UUID.randomUUID()
        val dir = File(base.noBackupFilesDir, name)
        val keys = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = dir.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(keys::add), mode)
        }
        try { record(context, port) } finally {
            dir.deleteRecursively()
            keys.forEach(base::deleteSharedPreferences)
        }
    }

    private fun record(context: Context, port: Int) {
        fun handshake(step: String, value: JSONObject): JSONObject {
            val c = URI("http://10.0.2.2:$port/$step").toURL().openConnection(Proxy.NO_PROXY) as HttpURLConnection
            try {
                c.instanceFollowRedirects = false
                c.doOutput = true
                c.readTimeout = 45000
                c.connectTimeout = 4000
                c.outputStream.use { it.write(value.toString().toByteArray()) }
                return c.inputStream.bufferedReader().use { JSONObject(it.readText()) }
            } finally { c.disconnect() }
        }
        val keys = DeviceEnvelope.generate()
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        val store = EncryptedAudioStore(context)
        val epoch = 1800000000000L
        val raw = ShortArray(96000) { (1 + it % 20000).toShort() }
        val clipId = store.add(raw, epoch)
        val digest = store.segmentFiles().original("$clipId.pcm.enc").cutDigest()
        val manifest = digest.replace('+', '-').replace('/', '_').trimEnd('=')
        val block = SegmentDeleteBlock(clipId, 0, raw.size, digest)
        val texts = listOf("竹篮装好。", "薄荷蜜罐", "领取纸箱。")
        val ends = listOf(0,38400,57600,96000)
        val saved = JSONArray()
        val clip = store.clips().single().put("analyzed",true).put("conversation","synthetic")
        val owner = "android-abcdefgh"
        var vault = Vault(context, prefs)
        try {
            val root = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "合成", texts.joinToString("\n") { "对方：$it" },
                epoch, epoch+6000, sourceRef = "audio:$clipId", method = "asr")))
            texts.forEachIndexed { i, text ->
                val row = JSONObject().put("start", ends[i]).put("length", ends[i+1]-ends[i]).put("speaker","lab")
                saved.put(JSONObject(row.toString()).put("text",text).put("label",1))
                clip.getJSONArray("utterances").put(row.put("record",root).put("done",true))
            }
            store.index.put("transcripts",JSONArray().put(JSONObject().put("recordId",root).put("clipId",clipId)
                .put("conversationId","synthetic").put("start",epoch).put("end",epoch+6000).put("utterances",saved)))
            store.save(clip)
            val timeline = TimelineCache(EncryptedTimelineDisk(context))
            timeline.bind(owner)
            timeline.apply(1, 1, JSONArray())
            check(timeline.usage().bytes > 0)
            val connection = JSONObject()
            val journal = RelayJournal(connection, {})
            journal.track("box",DeviceEnvelope.Request("{}".toByteArray(),"old"),"ingest",listOf(root),null)
            val info = handshake("phone",JSONObject().put("pk",DeviceEnvelope.public(keys).base64url())
                .put("root",root).put("origin",clipId).put("manifest",manifest))
            val endpoint = "http://10.0.2.2:" + info.getInt("port")
            val client = DeviceClient(info.getString("pk"),keys,{ deviceHttp(endpoint,it) },owner)
            fun send(op: String, data: JSONObject) = client.send("audio.cut.$op",data.put("v",1)
                .put("role","recorder").put("capability","audio_cut_v1"))
            fun pull() = send("pull",JSONObject().put("after",0))
            val decision = pull().getJSONObject("decision")
            val op = decision.getString("op")
            val task = decision.getJSONArray("prepare").getJSONObject(0)
            val engine = SegmentDeleteAudio(store,vault,Any())
            val hub = info.getString("hub")
            val ready = SegmentDeleteSync(engine,hub).prepare(decision,owner,clipId,root,manifest,0,
                listOf(block),clipId,38400L until 57600L)
            check(ready.phase == SegmentPhase.PREPARED)
            send("progress",JSONObject().put("op",op).put("phase","prepared").put("ticket",task.getString("ticket"))
                .put("proofs",JSONArray().put(JSONObject().put("root",root).put("generation",0)
                    .put("manifest",manifest).put("proof",manifest))))
            vault.close()
            handshake("resume",JSONObject())
            vault = Vault(context,prefs)
            val reopened = EncryptedAudioStore(context)
            check(!reopened.exists(clipId))
            val recovery = SegmentDeleteAudio(reopened,vault,Any())
            val entry = pull().getJSONObject("entry")
            fun report(phase: String) = send("progress",JSONObject().put("op",op).put("seq",entry.getLong("seq"))
                .put("receipt",entry.getString("receipt")).put("phase",phase))
            check(entry.getLong("seq") == 1L)
            report("blocked")
            timeline.retireForSegmentDelete()
            check(runCatching { timeline.apply(1, 2, JSONArray()) }.isFailure)
            check(timeline.usage().bytes == 0L)
            journal.withdrawSegmentVersions(setOf(root))
            check(RelayJournal(connection, {}).deliveries().isEmpty())
            val done = SegmentDeleteSync(recovery,hub).apply(entry,owner,checkNotNull(recovery.pending()))
            check(done.phase == SegmentPhase.CLEANED)
            report("switched")
            val samples = EncryptedAudioStore(context).pcm(clipId)
            check(samples.size == raw.size && samples.indices.all {
                samples[it] == if (it in 38400 until 57600) 0f else raw[it] / 32768f
            })
            check(vault.get(root) == null && vault.list("薄荷蜜罐").isEmpty())
            val refs = entry.getJSONArray("roots").getJSONObject(0).getJSONArray("fragments")
            check(refs.length() == 2)
            for (i in 0..1) check(vault.get(refs.getJSONObject(i).getString("new_id"))?.body == "对方：" + texts[i*2])
            check(report("cleaned").getString("phase") == "cleaned")
            recovery.acknowledge(done)
            check(recovery.status(op)?.phase == SegmentPhase.ACKED)
            check(store.segmentFiles().original(block.name).cutDigest() != digest)
        } finally { vault.close() }
    }
}
