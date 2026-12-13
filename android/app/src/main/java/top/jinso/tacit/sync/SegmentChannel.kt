package top.jinso.tacit.sync

import kotlinx.coroutines.CancellationException
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.audio.*
import top.jinso.tacit.data.SegmentCursor
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault

/** Called under SyncCoordinator's mutex. No recording, index or database lock spans a network request. */
internal class SegmentChannel(
    private val destination: SyncDestination, private val vault: Vault, private val engine: SegmentDeleteAudio,
    val recordings: SegmentRecordings, private val withdraw: (Set<String>) -> Unit,
    private val changed: () -> Unit, private val send: TimelineRequest,
) {
    private val hub = destination.hub
    private val sync = SegmentDeleteSync(engine, hub)

    suspend fun register() {
        val known = vault.registeredCuts(destination)
        for (recording in recordings.pending(destination)) {
            for (root in recording.roots) {
                if (root.record.id in known) continue
                try {
                    val reply = send("audio.cut.register", recording.registration(root))
                    if (reply.opt("registered") == true) vault.registeredCut(destination, root.record.id, recording.manifest)
                } catch (error: DeviceStatus) {
                    // A refused old root cannot starve a newer recording. Transient outages retry next round.
                    if (error.status !in setOf(400, 404, 409)) throw error
                }
            }
        }
    }

    suspend fun poll(viewer: Boolean) {
        engine.recover { null }
        val saved = vault.segmentCursors(hub)
        val roles = if (viewer) listOf("recorder", "viewer") else listOf("recorder")
        for (previous in saved.filter { it.device != destination.device && it.role == "recorder" && it.pending != null })
            pull(previous)
        for (role in roles) {
            try {
                pull(saved.singleOrNull { it.role == role && it.device == destination.device }
                    ?: SegmentCursor(destination.device, role))
            } catch (error: DeviceStatus) {
                // A viewer can be demoted between sync rounds. Discard its cache and allow the role refresh.
                if (role != "viewer" || error.status != 403) throw error
                withdraw(emptySet())
            }
        }
    }

    private fun SegmentCursor.body() = JSONObject().put("v", 1).put("role", role)
        .put("capability", "audio_cut_v1").put("target", device)

    private suspend fun pull(initial: SegmentCursor) {
        var cursor = initial
        while (true) {
            val page = send("audio.cut.pull", cursor.body().put("after", cursor.seq).put("pending", cursor.pending))
            val entry = page.optJSONObject("entry")
            if (entry == null) {
                check(page.integer("head") == cursor.seq && !page.getBoolean("more"))
                val decision = page.optJSONObject("decision") ?: return
                check(cursor.role == "recorder")
                val op = decision.getString("op")
                check(cursor.pending == null || cursor.pending == op)
                when (decision.getString("state")) {
                    "cancelled", "expired" -> {
                        engine.pending()?.takeIf { it.opId == op && it.hub == hub }?.let {
                            engine.decide(it, SegmentDecision.Abort)
                            changed()
                        }
                        vault.saveSegmentCursor(hub, cursor.copy(pending = null))
                    }
                    "preview" -> if (cursor.device == destination.device) prepare(cursor, decision)
                    else -> error("Missing committed segment page")
                }
                return
            }
            val seq = entry.integer("seq")
            check(seq == cursor.seq + 1 && seq <= page.integer("head") &&
                entry.getString("target") == cursor.device && entry.getString("role") == cursor.role)
            val op = entry.getString("op")
            check(cursor.pending == null || cursor.pending == op)
            var phase = entry.getString("phase")
            val phases = listOf("pending", "blocked", "switched", "cleaned")
            check(phase in phases)
            suspend fun report(next: String, error: String? = null) {
                if (error == null && phases.indexOf(phase) >= phases.indexOf(next)) return
                val answer = send("audio.cut.progress", cursor.body().put("op", op).put("seq", seq)
                    .put("receipt", entry.getString("receipt")).put("phase", next).put("error_code", error))
                check(answer.getString("op") == op && answer.integer("seq") == seq && answer.getString("phase") == next)
                phase = next
            }
            val local = try {
                if (cursor.role == "viewer") {
                    check(entry.getBoolean("reset"))
                    withdraw(emptySet())
                    null
                } else {
                    val progress = checkNotNull(engine.status(op))
                    check(progress.hub == hub && (progress.seq == 0L || progress.seq == seq))
                    val ids = entry.getJSONArray("roots").objects().mapTo(mutableSetOf()) { it.getString("root") }
                    withdraw(ids + vault.correctionsOf(ids))
                    val done = if (progress.phase == SegmentPhase.PREPARED) sync.apply(entry, cursor.device, progress)
                        else progress
                    check(done.phase == SegmentPhase.CLEANED || done.phase == SegmentPhase.ACKED)
                    changed()
                    done
                }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                if (phase != "cleaned") report(phase, if (error is java.io.IOException) "storage" else "needs_review")
                throw error
            }
            // Publishing the replacement does not wait on the network. A lost reply replays only missing phases.
            report("blocked")
            report("switched")
            report("cleaned")
            if (local?.phase == SegmentPhase.CLEANED) engine.acknowledge(local)
            cursor = cursor.copy(seq = seq, pending = null)
            vault.saveSegmentCursor(hub, cursor)
            if (!page.getBoolean("more")) return
        }
    }

    private suspend fun prepare(cursor: SegmentCursor, decision: JSONObject) {
        val op = decision.getString("op")
        val tasks = decision.getJSONArray("prepare").objects()
        val first = tasks.first()
        val ticket = first.getString("ticket")
        val roots = tasks.map { it.getString("root") }
        check(tasks.all { it.getString("ticket") == ticket && it.getString("owner") == cursor.device })
        val pending = engine.pending()
        val ready = if (pending == null) {
            val recording = recordings.read(destination, roots.first())
            val registered = vault.registeredCuts(destination)
            check(recording.roots.all { registered[it.record.id] == recording.manifest })
            vault.saveSegmentCursor(hub, cursor.copy(pending = op))
            sync.prepare(decision, cursor.device, recording)
        } else {
            check(pending.hub == hub && pending.opId == op)
            val plan = engine.pendingPlan(op)
            check(plan.roots.map { it.id }.sorted() == roots.sorted())
            engine.prepare(plan)
        }
        check(ready.phase == SegmentPhase.PREPARED)
        val proofs = tasks.map {
            check(it.getString("manifest") == ready.manifestVersion && it.getString("origin") == ready.origin &&
                it.integer("generation") == ready.generation - 1)
            JSONObject().put("root", it.getString("root")).put("generation", ready.generation - 1)
                .put("manifest", ready.manifestVersion).put("proof", ready.manifestVersion)
        }
        val reply = send("audio.cut.progress", cursor.body().put("op", op).put("phase", "prepared")
            .put("ticket", ticket).put("proofs", JSONArray(proofs)))
        check(reply.getString("op") == op && reply.getString("phase") == "prepared")
    }
}
