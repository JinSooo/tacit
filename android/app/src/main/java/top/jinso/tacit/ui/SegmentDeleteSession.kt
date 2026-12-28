package top.jinso.tacit.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.SegmentRecording
import top.jinso.tacit.audio.SegmentSpan
import top.jinso.tacit.audio.objects
import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.transcriptLine
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.sync.DeviceStatus

internal data class SegmentSelection(val members: Set<String>, val first: Point, val last: Point)

internal fun PreviewRequest.json(): JSONObject {
    fun Point.json() = JSONObject().put("root", root).put("revision", revision).put("line", line)
    return JSONObject().put("op", op).put("scope", scope).put("date", date).put("segment", segment)
        .put("start", start).put("members", JSONArray(members)).put("first", first.json()).put("last", last.json())
}

internal fun Commit.json() = JSONObject().put("v", v).put("request", request.json()).put("planMac", planMac)
    .put("cut", JSONArray(cut))

internal fun SegmentRecording.request(selection: SegmentSelection): PreviewRequest {
    val members = roots.map { it.record.id }
    check(members.toSet() == selection.members && selection.first.root in members && selection.last.root in members)
    val time = Instant.ofEpochMilli(start)
    return PreviewRequest(Ids.next(), "own", time.atZone(ZoneId.systemDefault()).toLocalDate().toString(), origin,
        time.toString(), members, selection.first, selection.last)
}

private fun JSONObject.device(target: String, role: String): CopyTarget {
    val name = (optJSONObject("devices")?.opt(target) as? String)?.trim()
    return CopyTarget(target, role, name.orEmpty())
}

internal fun SegmentRecording.preview(owner: String, request: PreviewRequest, reply: JSONObject): PhonePreview {
    check(reply.getString("op") == request.op && reply.getString("state") == "preview")
    val interval = reply.getJSONArray("cut")
    val cut = SegmentSpan(interval.getLong(0), interval.getLong(1))
    val lines = roots.flatMap { root ->
        val body = root.record.body.split('\n')
        root.lines.mapIndexed { i, span ->
            val words = transcriptLine(body[i])
            Utterance(Point(root.record.id, root.record.id, i), words.speaker, words.text, span)
        }
    }
    val targets = reply.getJSONArray("targets").objects()
    check(targets.map { it.getString("root") }.sorted() == roots.filter { it.span.intersects(cut) }.map { it.record.id }.sorted())
    val removed = targets.flatMap { target ->
        val root = target.getString("root")
        check(target.getString("owner") == owner && target.getString("revision") == root &&
            target.getString("manifest") == manifest && target.getLong("generation") == 0L)
        target.getJSONArray("removed").objects().map { line ->
            val id = Point(root, root, line.getInt("line"))
            val span = line.getJSONArray("span")
            check(lines.single { it.id == id }.span == SegmentSpan(span.getLong(0), span.getLong(1)))
            id
        }
    }
    check(removed.size == removed.toSet().size && removed.toSet() ==
        lines.filter { it.span.intersects(cut) }.map { it.id }.toSet())
    val copies = reply.getJSONArray("copies").objects().map {
        reply.device(it.getString("target"), it.getString("role"))
    }
    return PhonePreview(Commit(request, reply.getString("planMac"), listOf(cut.start, cut.until())),
        reply.device(owner, "recorder"), lines, removed.toSet(), copies,
        targets.any { it.getString("audio") == "expired" }, emptyList(), reply.getBoolean("ready"))
}

/** Survives rotation and withdrawal of the source page. Only the active preview retains its text. */
internal class SegmentDeleteSession(private val selection: SegmentSelection, val destination: SyncDestination) {
    private val actions = Channel<CutAction>(Channel.UNLIMITED)
    val host = SegmentDeleteHost(emptyList(), true, true, true, { _, _ -> null }) { actions.trySend(it) }
    private var op: String? = null

    private suspend fun preview(app: TacitApp) {
        val fresh = app.sync.segmentRequest(destination) { channel, send ->
            channel.register()
            val recording = channel.recordings.read(destination, selection.first.root)
            val request = recording.request(selection)
            val response = send("audio.cut.preview", JSONObject().put("v", 1).put("request", request.json()))
            recording.preview(destination.device, request, response)
        }
        op = fresh.commit.request.op
        if (host.phase == SegmentDeleteHost.Phase.LOADING) host.reload(fresh) else host.show(fresh)
    }

    private suspend fun exchange(app: TacitApp, action: CutAction): JSONObject =
        app.sync.segmentRequest(destination) { channel, send ->
            val lookup = JSONObject().put("v", 1).put("op", checkNotNull(op))
            val reply = when (action) {
                is CutAction.Confirm -> send("audio.cut.commit", action.body.json())
                is CutAction.Cancel -> send("audio.cut.cancel", lookup)
                is CutAction.Status -> send("audio.cut.status", lookup)
                CutAction.Reread -> error("New preview required")
            }
            check(reply.getString("op") == op)
            when (reply.getString("state")) {
                "preview" -> if (!reply.optBoolean("ready")) channel.poll(false)
                "committed" -> try {
                    // Cleanup can be retried by the normal sync loop. Its failure cannot reject a signed commit.
                    channel.poll(false)
                } catch (error: Exception) {
                    if (error is CancellationException) throw error
                }
                "cancelled", "expired" -> channel.poll(false)
            }
            reply
        }

    private fun receive(reply: JSONObject) {
        val delivery = reply.getJSONArray("delivery").objects().map { item ->
            val device = reply.device(item.getString("target"), item.getString("role"))
            Delivery(device, item.getString("phase"), item.opt("error_code") as? String)
        }
        host.status(reply.getString("op"), reply.getString("state"), reply.optBoolean("ready"), delivery)
    }

    suspend fun run(app: TacitApp) {
        try {
            if (op == null) preview(app)
            while (host.phase !in setOf(SegmentDeleteHost.Phase.CLOSED, SegmentDeleteHost.Phase.FAILED)) {
                val action = withTimeoutOrNull(1000) { actions.receive() } ?: CutAction.Status(checkNotNull(op))
                try {
                    if (action == CutAction.Reread) {
                        val old = exchange(app, CutAction.Cancel(checkNotNull(op)))
                        if (old.getString("state") == "committed") receive(old) else preview(app)
                    } else {
                        val reply = exchange(app, action)
                        receive(reply)
                        if (action is CutAction.Status && reply.getString("state") == "preview") host.resumeAfterTimeout()
                    }
                } catch (error: DeviceStatus) {
                    if (action is CutAction.Confirm) {
                        host.reject(action.body.request.op, error.status)
                        if (error.status != 409) exchange(app, CutAction.Cancel(checkNotNull(op)))
                    } else throw error
                } catch (error: java.io.IOException) {
                    if (action == CutAction.Reread) throw error
                    // Never submit another commit on a timeout. Poll the original operation.
                    if (action is CutAction.Cancel || action is CutAction.Confirm) host.timeout()
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (host.phase != SegmentDeleteHost.Phase.RECEIPT && host.phase != SegmentDeleteHost.Phase.FAILED) {
                host.fail(when {
                    error is DeviceStatus && error.status == 403 -> R.string.segment_delete_manage
                    error is java.io.IOException && error !is DeviceStatus -> R.string.segment_delete_waiting
                    else -> R.string.segment_delete_review
                })
            }
        }
    }
}

@Composable internal fun SegmentDialog(session: SegmentDeleteSession, app: TacitApp, close: () -> Unit) {
    val host = session.host
    LaunchedEffect(session) { session.run(app) }
    val done = host.phase == SegmentDeleteHost.Phase.RECEIPT || host.phase == SegmentDeleteHost.Phase.FAILED
    if (host.phase == SegmentDeleteHost.Phase.CLOSED) {
        LaunchedEffect(session) { close() }
        return
    }
    TacitDialogSurface(onDismissRequest = { if (done) close() else host.cancel() }) { inset ->
        if (host.phase == SegmentDeleteHost.Phase.SELECT) {
            Text(uiStrings().text(R.string.segment_delete_checking),
                Modifier.verticalScroll(rememberScrollState()).padding(inset), color = tacitColors.muted)
        } else SegmentDeleteSheet(host, inset, if (done) close else null)
    }
}

internal class SegmentLineSelection(private val registered: List<Boolean>) {
    var start by mutableStateOf<Int?>(null)
        private set
    private var selectable = IntRange.EMPTY

    fun clear() { start = null }

    fun startAction(index: Int): (() -> Unit)? {
        if (!registered[index]) return null
        return {
            // Tapping either side is allowed, but never jump over an unregistered transcript.
            val before = (index - 1 downTo 0).firstOrNull { !registered[it] } ?: -1
            val after = (index + 1 until registered.size).firstOrNull { !registered[it] } ?: registered.size
            selectable = before + 1 until after
            start = index
        }
    }

    fun endAction(index: Int, preview: (Int, Int) -> Unit): (() -> Unit)? {
        val anchor = start ?: return null
        if (index !in selectable) return null
        return {
            if (start == anchor) {
                clear()
                preview(minOf(anchor, index), maxOf(anchor, index))
            }
        }
    }
}

// Child taps and scrolling consume the gesture first. Only an unhandled tap cancels selection.
internal fun Modifier.cancelOnBlank(selection: SegmentLineSelection?): Modifier =
    if (selection?.start == null) this else pointerInput(selection) { detectTapGestures { selection.clear() } }

@Composable internal fun SegmentSelectionBar(selection: SegmentLineSelection, mixed: Boolean) {
    BackHandler(enabled = LocalContentActive.current) { selection.clear() }
    val strings = uiStrings()
    FlowRow(Modifier.fillMaxWidth().cancelOnBlank(selection).padding(horizontal = 12.dp),
        horizontalArrangement = Arrangement.SpaceBetween, itemVerticalAlignment = Alignment.CenterVertically) {
        TextButton(onClick = selection::clear) { Text(strings.text(R.string.cancel), color = tacitColors.ink) }
        Text(strings.text(if (mixed) R.string.segment_delete_manage else R.string.segment_delete_select_end),
            color = tacitColors.muted)
    }
}
