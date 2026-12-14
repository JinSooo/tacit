package top.jinso.tacit.audio

import android.app.ActivityManager
import android.os.Process
import android.os.SystemClock
import org.json.JSONObject
import top.jinso.tacit.core.editableTranscriptLine
import top.jinso.tacit.core.Secrets
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Native decoding and file reads run on their own low-priority thread, outside the capture lock. */
internal class PhoneRelistenWorker(private val runtime: AudioRuntime) {
    private val executor = ScheduledThreadPoolExecutor(1) { work ->
        Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
            work.run()
        }, "tacit-relisten")
    }.apply { removeOnCancelPolicy = true }
    private var pending: java.util.concurrent.ScheduledFuture<*>? = null
    private var dueAt = Long.MAX_VALUE
    private var ticket = 0L
    private val vault get() = runtime.app.vault

    @Synchronized fun request(delay: Long = 0) {
        val due = SystemClock.elapsedRealtime() + delay
        if (due >= dueAt) return
        pending?.cancel(false)
        dueAt = due
        val next = ++ticket
        pending = executor.schedule({
            synchronized(this) {
                if (next != ticket) return@schedule
                dueAt = Long.MAX_VALUE
                pending = null
            }
            try { run() } catch (error: Exception) {
                android.util.Log.w("TacitRelisten", "Second pass unavailable: ${error.javaClass.simpleName}")
            }
        }, delay, TimeUnit.MILLISECONDS)
    }

    private fun run() {
        val generation = runtime.generation
        fun busy() = runtime.relistenBusy() || generation != runtime.generation
        if (busy()) return
        runtime.requireInitialized()
        runtime.store.preloadIndex()
        val model = runtime.models.current() ?: return
        val memory = runtime.context.getSystemService(ActivityManager::class.java)
        val scenes = synchronized(runtime.lock) {
            if (busy()) return
            val rows = runtime.store.transcripts().groupBy { it.getString("conversationId") }
            val indexed = rows.values.flatten().filter { row ->
                row.getJSONArray("utterances").objects().any { it.has("language") }
            }.map { it.getString("recordId") }
            val unsettled = vault.unsettledPhoneRelisten(indexed)
            val ends = runtime.ledger.conversationEnds()
            val waiting = runtime.store.clips().filter { clip ->
                microphoneClip(clip) && clip.canAttemptAudio() &&
                    (!clip.getBoolean("analyzed") || clip.getJSONArray("utterances").objects().any { !it.optBoolean("done") })
            }.mapTo(HashSet()) { it.optString("conversation") }
            rows.mapNotNull { (id, members) ->
                if (id.isEmpty() || id in waiting) return@mapNotNull null
                val roots = members.map { it.getString("recordId") }.filterTo(HashSet()) { it in unsettled }
                if (roots.isEmpty()) return@mapNotNull null
                Scene(roots, members, ends.getValue(id) + AudioPolicy.CONVERSATION_GAP_MS)
            }
        }
        for (scene in scenes) {
            if (busy()) return
            val delay = scene.closedAt - System.currentTimeMillis()
            if (delay > 0) {
                request(delay)
                continue
            }
            val (lines, targets) = synchronized(runtime.lock) { candidates(scene) }
            val result = runRelisten(PHONE_RELISTEN_ENABLED, lines, {
                val info = ActivityManager.MemoryInfo().also(memory::getMemoryInfo)
                relistenMemoryAvailable(info.lowMemory, info.availMem)
            }, ::busy, { line ->
                targets[line.segment.id]?.let(::readSamples)
            }, { language -> LocalSpeechEngine.openRelistener(model, language) }) ?: return

            val changed = synchronized(runtime.lock) {
                if (busy()) return
                val kept = result.mapValues { (root, edits) ->
                    edits.filterKeys { index ->
                        val target = targets["$root:$index"] ?: return@filterKeys false
                        runtime.ledger.retainedUtterance(target, runtime.retentionDays(), vault::hasLocalAudioTranscript) != null
                    }
                }
                vault.savePhoneRelisten(scene.roots, kept)
            }
            if (changed) runtime.changed()
        }
    }

    /** One-shot local pass. Recheck retention and edits after inference, before publishing. */
    fun refine(roots: Set<String>): CompletableFuture<Int> = CompletableFuture.supplyAsync({
        runtime.requireInitialized()
        runtime.store.preloadIndex()
        val (lines, targets) = synchronized(runtime.lock) {
            val rows = runtime.store.transcripts().filter { it.getString("recordId") in roots }
            candidates(Scene(roots, rows, 0))
        }
        if (targets.isEmpty()) return@supplyAsync 0
        var updated = 0
        val vocabulary = runtime.transcriptionVocabulary()
        PreciseSession.open(runtime.context).use { decoder ->
            for ((root, group) in lines.groupBy { it.root }) {
                val originals = vault.get(root)?.body?.lines() ?: continue
                val edits = mutableMapOf<Int, String?>()
                for (line in group) {
                    val target = targets[line.segment.id] ?: continue
                    val kept = synchronized(runtime.lock) {
                        runtime.ledger.retainedUtterance(target, runtime.retentionDays(), vault::hasLocalAudioTranscript)
                    } ?: continue
                    val pcm = try { readSamples(kept.audio) } catch (_: Exception) { continue }
                    try {
                        val original = originals.getOrNull(line.lineIndex)?.let { editableTranscriptLine(it).text }.orEmpty()
                        edits[line.lineIndex] = Secrets.redact(decoder.transcribe(pcm, vocabulary.supported(original))).text
                    } catch (_: Exception) {
                        // Keep the previous reading for this line, including a previous manual pass.
                    } finally { pcm.fill(0f) }
                }
                val changed = synchronized(runtime.lock) {
                    val retained = edits.filterKeys { index ->
                        val target = targets["$root:$index"] ?: return@filterKeys false
                        runtime.ledger.retainedUtterance(target, runtime.retentionDays(), vault::hasLocalAudioTranscript) != null
                    }
                    vault.savePhoneRelisten(setOf(root), mapOf(root to retained), manual = true)
                }
                if (changed) {
                    updated++
                    runtime.changed()
                }
            }
        }
        updated
    }, executor)

    private data class Scene(val roots: Set<String>, val rows: List<JSONObject>, val closedAt: Long)

    private fun candidates(scene: Scene): Pair<List<RelistenCandidate>, Map<String, TranscriptAudio>> {
        val now = System.currentTimeMillis()
        val clips = runtime.store.clips().associateBy { it.audioClipId() }
        val lines = mutableListOf<RelistenCandidate>()
        val targets = mutableMapOf<String, TranscriptAudio>()
        for (row in scene.rows) {
            val root = row.getString("recordId")
            val history = vault.get(root) ?: continue
            val original = history.body.split('\n').map { editableTranscriptLine(it).text }
            val utterances = row.getJSONArray("utterances").objects()
            val published = utterances.mapIndexedNotNull { i, u -> publishedUtteranceText(u)?.let { i to it } }
            val clip = clips[row.getString("clipId")]
            val audio = if (clip != null && root in scene.roots && vault.latestCorrection(root) == null &&
                original == published.map { it.second }) {
                retainedTranscriptAudio(clip, row, runtime.retentionDays(), now, runtime.store::exists,
                    vault::hasLocalAudioTranscript, clips::get)
            } else emptyMap()
            published.forEachIndexed { index, (utterance, _) ->
                val u = utterances[utterance]
                val id = "$root:$index"
                val primaryOnly = u.optBoolean("relistenPrimaryOnly")
                val samples = u.getInt("length") + if (primaryOnly) 0 else (u.audioContinuation()?.samples ?: 0)
                lines += RelistenCandidate(root, index, ConversationLanguage.Segment(
                    id, u.opt("language") as? String, samples * 1000L / SAMPLE_RATE,
                    u.optString("speaker").takeIf(String::isNotEmpty),
                    row.getLong("start") + u.getInt("start") * 1000L / SAMPLE_RATE,
                ))
                audio[utterance]?.audio?.takeUnless { primaryOnly }?.let { targets[id] = it }
            }
        }
        return lines.sortedBy { it.segment.startMs } to targets
    }

    private fun readSamples(target: TranscriptAudio): FloatArray {
        val pcm = runtime.store.pcm(target.clipId)
        return try {
            runtime.store.joinAudio(pcm, target.startSample, target.endSample, target.continuation)
        } finally { pcm.fill(0f) }
    }
}
