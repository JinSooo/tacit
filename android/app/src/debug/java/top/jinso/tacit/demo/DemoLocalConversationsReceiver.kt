package top.jinso.tacit.demo

// Seed:  adb shell am broadcast -n top.jinso.tacit/.demo.DemoLocalConversationsReceiver -a top.jinso.tacit.debug.SEED_LOCAL_CONVERSATIONS
// Clear: adb shell am broadcast -n top.jinso.tacit/.demo.DemoLocalConversationsReceiver -a top.jinso.tacit.debug.CLEAR_LOCAL_CONVERSATIONS
// Results: adb logcat -s TacitDemo

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.META
import top.jinso.tacit.core.Draft
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.Vault
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.UUID

private const val TAG = "TacitDemo"
private const val SEED = "top.jinso.tacit.debug.SEED_LOCAL_CONVERSATIONS"
private const val CLEAR = "top.jinso.tacit.debug.CLEAR_LOCAL_CONVERSATIONS"

class DemoLocalConversationsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action
        if (action != SEED && action != CLEAR) return
        val pending = goAsync()
        try {
            val runtime = AudioRuntime.get(context)
            runtime.change { runCommand(runtime, seed = action == SEED) }.whenComplete { _, error ->
                try {
                    if (error != null) Log.e(TAG, "Demo command failed", error)
                } finally {
                    pending.finish()
                }
            }
        } catch (error: Exception) {
            Log.e(TAG, "Demo command could not start", error)
            pending.finish()
        }
    }
}

private fun runCommand(runtime: AudioRuntime, seed: Boolean) = synchronized(runtime.lock) {
    val vault = runtime.app.vault
    synchronized(vault) {
        val state = runtime.app.getSharedPreferences("debug-local-conversations", Context.MODE_PRIVATE)
        val existing = state.getString("batch", null)?.let { id ->
            DemoBatch(UUID.fromString(id), state.getLong("retryStart", 0L))
        }
        val demo = DemoLocalConversations(VaultDemoHistory(vault), runtime.store) { pcm, start, id ->
            runtime.store.add(pcm, start, id = id)
        }
        if (seed) {
            val zone = ZoneId.systemDefault()
            val batch = existing ?: DemoBatch.create(Instant.now(), zone)
            val refusal = demo.seed(
                batch, zone,
                captureActive = runtime.recording || runtime.requested || runtime.activeCaptureRun != null,
                retainedFileIds = { retainedAudioFileIds(runtime.context.noBackupFilesDir) },
                rememberBatch = {
                    if (existing == null) check(state.edit().putString("batch", batch.id.toString())
                        .putLong("retryStart", batch.retryStart).commit())
                },
            )
            if (refusal == null) {
                runtime.reconcileManualStatusesLocked()
                val day = Instant.ofEpochMilli(batch.retryStart).atZone(zone).toLocalDate()
                Log.i(TAG, "Demo conversations are ready for $day")
            } else Log.w(TAG, "Seed refused: $refusal")
        } else if (existing == null) {
            Log.i(TAG, "No demo batch to clear")
        } else {
            val refusal = demo.clear(existing) { id -> runtime.playback.stopSampleUsing { it == id } }
            if (refusal == null) {
                check(state.edit().clear().commit())
                runtime.reconcileManualStatusesLocked()
                Log.i(TAG, "Demo conversations cleared")
            } else Log.w(TAG, "Clear refused: $refusal")
        }
    }
}

/** Check filenames before opening the index so an unreadable recording also prevents seeding. */
private fun retainedAudioFileIds(baseDir: File): Set<String> =
    checkNotNull(File(baseDir, "audio").listFiles()).mapNotNullTo(mutableSetOf()) { file ->
        val name = file.name.removeSuffix(".bak").removeSuffix(".new")
        when {
            name.endsWith(META) -> name.removeSuffix(META)
            name.endsWith(".pcm.enc") -> name.removeSuffix(".pcm.enc")
            else -> null
        }
    }

private class VaultDemoHistory(private val vault: Vault) : DemoHistory {
    override fun paired() = vault.syncConnection() != null
    override fun audioRefs() = vault.audioRecordRefs()
    override fun audioRef(clipId: String) = vault.audioSourceRef(clipId)
    override fun ingest(draft: Draft, offset: ZoneOffset) = vault.ingest(draft, offset, localOnlyAudio = true)
    override fun record(id: String) = vault.get(id)
    override fun summaryRecordIds() = vault.ownSummaries().flatMap { it.recordIds }.toSet()
    override fun saveSummary(summary: ConversationSummary) =
        vault.summaryInputRevisions(summary.recordIds)?.let { vault.saveOwnSummary(summary, it) } == true
    override fun hasCorrection(id: String) = vault.latestCorrection(id) != null
    override fun delete(id: String) { vault.delete(id) }
}
