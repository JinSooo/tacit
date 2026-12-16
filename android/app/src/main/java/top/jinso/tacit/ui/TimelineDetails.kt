package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.DiagnosticCategory
import top.jinso.tacit.R
import top.jinso.tacit.core.SPEAKER_ME
import androidx.compose.foundation.combinedClickable
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.core.chatOf
import top.jinso.tacit.core.sessionTurns
import top.jinso.tacit.core.speakerDisplayName
import top.jinso.tacit.i18n.AppLang
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.EnterExitState
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.updateTransition
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.BlurredEdgeTreatment
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import top.jinso.tacit.TacitApp
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.localizeTranscriptLines
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.TimelineOriginal
import top.jinso.tacit.sync.TimelineOriginalAccess
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.PageBar
import top.jinso.tacit.ui.components.ProgressLine
import top.jinso.tacit.ui.components.SourceIcon
import top.jinso.tacit.ui.components.PhIcons
import top.jinso.tacit.ui.components.TextAction
import java.time.Instant
import java.util.concurrent.atomic.AtomicReference

@Composable
internal fun Modifier.timelineAxis(first: Boolean, last: Boolean, draft: Boolean, visible: Boolean, muted: Boolean = false): Modifier {
    val format = uiFormat()
    val axisX = (format.timelineInset - 8).dp
    val firstLine = if (format.stackTimes) MaterialTheme.typography.bodySmall else MaterialTheme.typography.titleLarge
    val axisY = with(LocalDensity.current) { 12.dp + firstLine.lineHeight.toDp() / 2 }
    val line = tacitColors.faint
    val dot = if (muted) tacitColors.muted else tacitColors.accent
    val paper = tacitColors.paper
    val animate = visible && !LocalReduceMotion.current
    val end = Motion.INK_RIPPLE_DELAY_MS + Motion.INK_RIPPLE_MS
    // Reset the baseline when the row leaves the viewport or its page stops being visible.
    val elapsed by key(animate) {
        updateTransition(draft, label = "draft dot").animateFloat(
            transitionSpec = { if (animate && initialState && !targetState) tween(end, easing = LinearEasing) else snap() },
            label = "ink time",
        ) { if (it) 0f else end.toFloat() }
    }
    return drawBehind {
        val x = axisX.toPx()
        val y = axisY.toPx()
        val center = Offset(x, y)
        val stroke = Stroke(1.dp.toPx())
        drawLine(line, Offset(x, if (first) y else 0f), Offset(x, if (last) y else size.height), stroke.width)
        val time = if (draft) 0f else if (animate) elapsed else end.toFloat()
        val ring = 1f - Motion.MomentEase.at(time, Motion.INK_RING_OUT_DELAY_MS, Motion.INK_RING_OUT_MS)
        if (ring > 0f) {
            drawCircle(paper, 3.5.dp.toPx(), center, alpha = ring)
            drawCircle(dot, 3.dp.toPx(), center, alpha = ring, style = stroke)
        }
        if (!draft) {
            val fill = Motion.InkFillEase.at(time, 0, Motion.INK_FILL_MS)
            val dry = Motion.InkFillEase.at(time, Motion.INK_FILL_MS, Motion.INK_DRY_MS)
            drawCircle(dot, lerp(3.5.dp, 2.5.dp, dry).toPx() * fill, center)
            if (time >= Motion.INK_RIPPLE_DELAY_MS && time < end) {
                val ripple = Motion.InkRippleEase.at(time, Motion.INK_RIPPLE_DELAY_MS, Motion.INK_RIPPLE_MS)
                drawCircle(dot, lerp(3.5.dp, 12.5.dp, ripple).toPx(), center, alpha = 0.55f * (1f - ripple), style = stroke)
            }
        }
    }
}

private data class DraftText(val title: String, val description: String?, val draft: Boolean)

@Composable
internal fun DraftTextSwap(
    title: String,
    description: String?,
    draft: Boolean,
    visible: Boolean,
    content: @Composable (String, String?, Modifier, Modifier) -> Unit,
) {
    if (!visible) {
        content(title, description, Modifier, Modifier)
        return
    }
    val reduce = LocalReduceMotion.current
    key(reduce) {
        val change = updateTransition(DraftText(title, description, draft), label = "draft text")
        val polish = !reduce && change.currentState.draft && !change.targetState.draft
        change.AnimatedContent(
            transitionSpec = {
                ContentTransform(
                    EnterTransition.None, ExitTransition.None,
                    sizeTransform = if (polish || reduce) null else SizeTransform { _, _ -> Motion.enter<IntSize>() },
                )
            },
            contentKey = { it.title to it.description },
        ) { shown ->
            val textTransition = transition
            val exiting = textTransition.targetState == EnterExitState.PostExit
            val titleAlpha = textTransition.animateFloat(
                transitionSpec = { draftTextTiming(polish, reduce, targetState, Motion.INK_TITLE_DELAY_MS) },
                label = "title opacity",
            ) { if (it == EnterExitState.Visible) 1f else 0f }
            val descriptionAlpha = textTransition.animateFloat(
                transitionSpec = { draftTextTiming(polish, reduce, targetState, Motion.INK_DESCRIPTION_DELAY_MS) },
                label = "description opacity",
            ) { if (it == EnterExitState.Visible) 1f else 0f }
            fun layer(alpha: State<Float>): Modifier = Modifier.graphicsLayer { this.alpha = alpha.value }
            val blur = polish && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
            val titleLayer = if (blur) layer(titleAlpha).blur(
                (if (exiting) 2.dp else 3.dp) * (1f - titleAlpha.value), BlurredEdgeTreatment.Unbounded,
            ) else layer(titleAlpha)
            val descriptionLayer = if (blur) layer(descriptionAlpha).blur(
                (if (exiting) 2.dp else 3.dp) * (1f - descriptionAlpha.value), BlurredEdgeTreatment.Unbounded,
            ) else layer(descriptionAlpha)
            content(shown.title, shown.description, titleLayer, descriptionLayer)
        }
    }
}

private fun draftTextTiming(
    polish: Boolean, reduce: Boolean, target: EnterExitState, delayMs: Int,
): FiniteAnimationSpec<Float> = when {
    reduce -> Motion.quick<Float>()
    !polish && target == EnterExitState.PostExit -> Motion.exit<Float>()
    !polish -> Motion.enter<Float>()
    target == EnterExitState.PostExit -> tween(Motion.INK_TEXT_OUT_MS, easing = Motion.MomentEaseIn)
    else -> tween(Motion.INK_TEXT_IN_MS, delayMillis = delayMs, easing = Motion.MomentEase)
}

/** Keep time and title readable together when large type leaves too little room beside the axis. */
@Composable
internal fun TimelineRowLayout(
    modifier: Modifier, from: String, to: String?, muted: Boolean = false, onAxis: Boolean = true,
    content: @Composable RowScope.() -> Unit,
) {
    val format = uiFormat()
    val range = listOfNotNull(from, to).joinToString("–")
    val ink = if (muted) tacitColors.muted else tacitColors.ink
    if (format.stackTimes) {
        Column(modifier.padding(start = if (onAxis) format.timelineInset.dp else 0.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(range, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = ink)
            Row(Modifier.fillMaxWidth(), content = content)
        }
    } else {
        Row(modifier) {
            Column(Modifier.width(format.timelineInset.dp).padding(top = if (onAxis) 4.dp else 0.dp)
                .clearAndSetSemantics { contentDescription = range }, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(from, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = ink)
                if (to != null) Caption(to)
            }
            content()
        }
    }
}

@Composable
internal fun ProjectedTimelineRow(
    item: TimelineItem, modifier: Modifier, visible: Boolean, dim: Boolean = false,
    segment: LocalTimelineItem? = null, onClick: () -> Unit,
) {
    val editable = segment?.takeIf { it.manageable && LocalSharedActions.current != null }
    var menu by remember(editable) { mutableStateOf(false) }
    val interaction = if (editable == null) Modifier.clickable(onClick = onClick) else Modifier.combinedClickable(
        onClick = onClick, onLongClickLabel = uiStrings().text(R.string.activity_actions), onLongClick = { menu = true })
    // 零碎段和专注块退到背景里，仍可点开原始记录（共用样例 schema/fixtures/timeline-quiet-focus.json）。
    val fade = if (dim) 0.6f else if (item.focus) 0.8f else 1f
    val (from, to) = uiFormat().segmentTimes(item.start, item.end, item.activeSeconds)
    TimelineRowLayout(modifier.fillMaxWidth().heightIn(min = 56.dp).then(interaction)
        .padding(top = 12.dp, bottom = 12.dp, end = 12.dp), from, to) {
        Column(Modifier.weight(1f).alpha(fade)) {
            if (menu && editable != null) SharedSegmentMenu(editable) { menu = false }
            // A draft's sentence gives way to the written title and description with a cross-fade, in place.
            DraftTextSwap(item.title, item.description, item.draft, visible) { title, description, titleLayer, descriptionLayer ->
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    // Sources sit at the end of the title's first line; the description below uses the full
                    // width, so every row wraps at the same edge (same as the Mac timeline).
                    Row {
                        Text(title, Modifier.weight(1f).pageOrigin(item.id).then(titleLayer),
                            style = MaterialTheme.typography.titleLarge,
                            color = if (item.focus) tacitColors.muted else Color.Unspecified,
                            fontWeight = if (item.focus) FontWeight.Normal else null)
                        if (item.sources.isNotEmpty()) TitleLineMarks {
                            item.sources.distinct().forEach { SourceIcon(it, 16.dp) }
                        }
                    }
                    if (!description.isNullOrBlank()) Text(description, descriptionLayer,
                        color = if (item.focus) tacitColors.muted else tacitColors.readingBody, style = readingTextStyle)
                }
            }
        }
    }
}

/**
 * 相邻的几段零碎内容折成的一行，和段行同一列时间、同一条轴，字用次要色；点开后几段原地接在下面、淡显，再点收起。
 * 读屏听到的是完整的一句，不是拆开的时间和数字。
 */
@Composable
internal fun TimelineFoldedRow(start: Instant, end: Instant, count: Int, open: Boolean, modifier: Modifier, onToggle: () -> Unit) {
    val format = uiFormat()
    val strings = uiStrings()
    val from = format.clock(start.toEpochMilli())
    val to = format.clock(end.toEpochMilli()).takeIf { it != from }
    val number = countLabel(count)
    val sentence = strings.text(R.string.minor_items_summary, from, to ?: from, number)
    val state = strings.text(if (open) R.string.minor_items_expanded else R.string.minor_items_collapsed)
    val action = strings.text(if (open) R.string.minor_items_collapse else R.string.minor_items_expand, number)
    TimelineRowLayout(modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(role = Role.Button, onClickLabel = action, onClick = onToggle)
        .padding(top = 12.dp, bottom = 12.dp, end = 12.dp)
        .clearAndSetSemantics {
            contentDescription = sentence
            stateDescription = state
            role = Role.Button
            onClick(action) { onToggle(); true }
        }, from, to, muted = true) {
        Text(strings.text(R.string.minor_items_count, number), Modifier.weight(1f).padding(top = 4.dp),
            color = tacitColors.muted, style = readingTextStyle)
        ExpandChevron(open, tacitColors.muted, Modifier.padding(start = 12.dp, top = 4.dp).size(16.dp))
    }
}

/** 16dp marks (source icons, the privacy lock) centred on the first line of an 18/26 title, whatever the font scale. */
@Composable
internal fun TitleLineMarks(content: @Composable RowScope.() -> Unit) {
    val line = with(LocalDensity.current) { MaterialTheme.typography.titleLarge.lineHeight.toDp() }
    Row(Modifier.padding(start = 12.dp).height(line), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp), content = content)
}

@Composable
internal fun TimelineDetails(
    app: TacitApp, entry: PhoneTimelineEntry.Shared, invalidation: Long, onBack: () -> Unit,
    onOpenLocal: (List<HistoryRecord>) -> Unit,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val owner = LocalActivity.current as? LifecycleOwner
    val reportOriginals = rememberDiagnosticReport(app, DiagnosticCategory.ORIGINALS)
    val item = entry.segment.item
    val local = entry.localRows
    val remoteIds = entry.remoteRoots
    var fetched by remember(item.id, remoteIds, invalidation) { mutableStateOf<List<TimelineOriginal>?>(null) }
    val originals = fetched?.filter { it.id in remoteIds }
    var offline by remember(remoteIds, invalidation) { mutableStateOf(false) }
    // Why the originals could not be read, and how many tries failed: a known lack of network is said at once.
    var noNetwork by remember(remoteIds, invalidation) { mutableStateOf(false) }
    var failures by remember(remoteIds, invalidation) { mutableIntStateOf(0) }
    val retries = remember(remoteIds, invalidation) { Channel<Unit>(Channel.CONFLATED) }
    LaunchedEffect(owner, remoteIds, invalidation) {
        if (remoteIds.isEmpty()) return@LaunchedEffect
        owner?.lifecycle?.repeatOnLifecycle(Lifecycle.State.STARTED) {
            val connectivity = app.getSystemService(ConnectivityManager::class.java)
            val activeNetwork = AtomicReference(connectivity.activeNetwork)
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (activeNetwork.getAndSet(network) != network) retries.trySend(Unit)
                }
                override fun onLost(network: Network) { activeNetwork.updateAndGet { if (it == network) null else it } }
            }
            retries.tryReceive()
            connectivity.registerDefaultNetworkCallback(callback)
            try {
                val cached = try {
                    app.sync.cachedTimelineOriginals(remoteIds, TimelineOriginalAccess.DETAIL)
                } catch (error: CancellationException) {
                    throw error
                } catch (_: Exception) {
                    emptyList()
                }
                // Replace the visible list in one update. Withdrawn rows are absent from the cache.
                if (fetched != null || cached.isNotEmpty()) fetched = cached
                while (true) {
                    offline = false
                    noNetwork = activeNetwork.get() == null
                    if (noNetwork) {
                        // No network at all: waiting out every address and the mailbox would only keep a spinner up.
                        if (fetched.isNullOrEmpty()) {
                            offline = true
                            failures++
                        }
                        retries.receive()
                        continue
                    }
                    try {
                        fetched = app.sync.timelineOriginals(remoteIds, TimelineOriginalAccess.DETAIL)
                        failures = 0
                        break
                    } catch (error: CancellationException) {
                        throw error
                    } catch (_: Exception) {
                        if (fetched.isNullOrEmpty()) {
                            offline = true
                            failures++
                        }
                        retries.receive()
                    }
                }
                // Keep the live result only while this detail page is visible.
                awaitCancellation()
            } finally {
                connectivity.unregisterNetworkCallback(callback)
                if (owner?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED) != true) fetched = null
                offline = false
            }
        }
    }
    var showsBackdrop by remember(item.id) { mutableStateOf(false) }
    Column(Modifier.fillMaxSize()) {
        PageBar("", onBack) { SharedActionsButton(segment = entry.segment) }
        LazyColumn(contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 32.dp)) {
            // Blocks from different sources sit well apart; lines inside one block stay close.
            val gap = Modifier.padding(top = 32.dp)
            item(key = "head") {
                val recording = item.sources.firstOrNull(::isConversation)
                    ?: Sources.AUDIO.takeIf { local.isNotEmpty() }
                    ?: originals?.firstOrNull { isConversation(it.source) }?.source
                TimelineDetailHeading(item, recording)
            }
            local.forEach { row ->
                item(key = row.key) {
                    TextButton(onClick = { onOpenLocal(row.records) }, Modifier.itemMotion(this).padding(top = 12.dp),
                        contentPadding = PaddingValues(0.dp)) {
                        Text(if (local.size == 1) strings.text(R.string.phone_conversation)
                            else strings.text(R.string.phone_conversation_at, format.clock(row.start)))
                        Icon(PhIcons.Next, null, Modifier.padding(start = 4.dp).size(16.dp))
                    }
                }
            }
            // Keyed so the loading line fades out as the originals fade in.
            when {
                remoteIds.isEmpty() && local.isNotEmpty() -> Unit
                remoteIds.isEmpty() -> item(key = "none") { Text(strings.text(R.string.originals_empty), Modifier.itemMotion(this).then(gap), color = tacitColors.muted) }
                offline -> item(key = "offline") {
                    Row(Modifier.itemMotion(this).then(gap), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(strings.text(if (noNetwork) R.string.originals_no_network else R.string.originals_unavailable),
                            Modifier.weight(1f), color = tacitColors.attention, style = readingTextStyle)
                        TextAction(strings.text(R.string.retry), {
                            app.recentOperations.record(DiagnosticButton.RETRY)
                            retries.trySend(Unit)
                        }, color = tacitColors.accent)
                        // Reporting is for a failure that a retry did not fix, not for a phone that is simply offline.
                        if (failures > 1 && !noNetwork) ReportAction(reportOriginals)
                    }
                }
                originals == null -> item(key = "loading") { ProgressLine(Modifier.itemMotion(this).then(gap).fillMaxWidth()) }
                originals.isNullOrEmpty() -> item(key = "none") { Text(strings.text(R.string.originals_empty), Modifier.itemMotion(this).then(gap), color = tacitColors.muted) }
                else -> {
                    val (main, backdrop) = splitBackdrop(originals, local.isNotEmpty()) { it.source }
                    val chats = main.filter { it.body.isNotBlank() && chatOf(it.source, it.title) != null }
                        .groupBy { chatOf(it.source, it.title)?.first }
                    val listed = mutableSetOf<String?>()
                    main.forEach { record ->
                        val chat = chatOf(record.source, record.title)?.first
                        val messages = chats[chat]
                        if (messages == null || record !in messages) {
                            item(key = "original-${record.id}") { OriginalRecord(record, Modifier.itemMotion(this).then(gap)) }
                        } else if (listed.add(chat)) {
                            // One chat reads top to bottom, like in the chat app.
                            // Every chat opens with where it was said, so it never reads as the tail of the block above.
                            item(key = "chat-$chat") {
                                Row(Modifier.itemMotion(this).then(gap), verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    SourceIcon(record.source)
                                    Caption(chat.orEmpty())
                                }
                            }
                            messages.forEachIndexed { index, message ->
                                val top = if (index == 0) 12.dp else 8.dp
                                item(key = "original-${message.id}") { ChatLine(message, Modifier.itemMotion(this).padding(top = top)) }
                            }
                        }
                    }
                    if (backdrop.isNotEmpty()) {
                        item(key = "backdrop") {
                            Box(Modifier.itemMotion(this).then(gap)) {
                                DetailLink(strings.quantity(R.plurals.backdrop_count, backdrop.size, countLabel(backdrop.size)), showsBackdrop) { showsBackdrop = !showsBackdrop }
                            }
                        }
                        if (showsBackdrop) backdrop.forEach { record ->
                            item(key = "original-${record.id}") { OriginalRecord(record, Modifier.itemMotion(this).then(gap)) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun TimelineDetailHeading(item: TimelineItem, recording: String?) {
    val format = uiFormat()
    val end = format.segmentTimes(item.start, item.end, item.activeSeconds).second
    val time = format.dateAndClock(item.start.toEpochMilli()) + end?.let { "–$it" }.orEmpty()
    Column {
        if (recording == null) {
            Caption(time)
            DetailTitle(item.title, Modifier.pageOrigin(item.id))
            if (item.description.isNotBlank()) ReadingBody(item.description)
        } else {
            ConversationHeading(item.title, Modifier.pageOrigin(item.id)) {
                // A timeline item can start before the conversation or cover several sources.
                if (item.sources.isEmpty() || item.sources.any { it != recording }) {
                    Caption(time)
                } else Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    SourceIcon(recording, 20.dp)
                    val duration = item.end?.takeIf { it > item.start && item.activeSeconds > 0 }
                        ?.let { " · " + format.durationLabel(it.toEpochMilli() - item.start.toEpochMilli()) }.orEmpty()
                    Caption(format.sourceName(recording) + " · " + time + duration)
                }
            }
            if (item.description.isNotBlank()) ConversationOverview(item.description)
        }
    }
}

@Composable
private fun ChatLine(record: TimelineOriginal, modifier: Modifier) {
    val format = uiFormat()
    val speaker = chatOf(record.source, record.title)?.second.orEmpty()
    val name = speakerDisplayName(speaker, format.lang, uiStrings())
    TimelineRowLayout(modifier.fillMaxWidth(), format.clock(record.start.toEpochMilli()), null, muted = true, onAxis = false) {
        SelectionContainer(Modifier.weight(1f)) {
            Text(buildAnnotatedString {
                withStyle(SpanStyle(color = if (speaker == SPEAKER_ME) tacitColors.accent else tacitColors.muted)) { append(name) }
                append("　")
                append(record.withBodyEllipsis(record.body))
            }, color = tacitColors.readingBody, style = readingTextStyle)
        }
        SharedActionsButton(record)
    }
}

@Composable
internal fun OriginalRecord(
    record: TimelineOriginal, modifier: Modifier, citation: IntRange? = null, editable: Boolean = true,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val turns = remember(record) { if (record.source in agentSessionTools) sessionTurns(record.body) else emptyList() }
    var showRaw by remember(record.id, citation) { mutableStateOf(citation != null) }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(if (turns.isEmpty() && !isConversation(record.source)) 4.dp else 12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SourceIcon(record.source)
            val start = format.clock(record.start.toEpochMilli())
            if (!isConversation(record.source) || start !in record.title) Caption(start)
            // A session's stored title is "tool · project · first sentence", and the sentence opens the text below.
            val parts = record.title.split(" · ", limit = 3)
            Caption(if (turns.isNotEmpty() && parts.size == 3) parts.take(2).filter { it != "未知项目" }.joinToString(if (format.lang == AppLang.ZH) "，" else ", ")
                else recordTitle(record.title, record.source, strings).ifBlank { format.sourceName(record.source) },
                Modifier.weight(1f, fill = false))
            if (editable) SharedActionsButton(record, citation)
        }
        if (!record.bodyExpired && isConversation(record.source)) {
            TranscriptHeading(showRaw) { showRaw = !showRaw }
        }
        if (record.bodyExpired) {
            Caption(strings.text(R.string.screen_text_expired))
        } else if (showRaw && citation != null) {
            // Localized speaker names can change offsets. Preserve the identified lines in that case.
            val (text, highlight) = remember(record, citation, format.lang) {
                val raw = record.body
                val localized = if (isConversation(record.source) || turns.isNotEmpty())
                    localizeTranscriptLines(raw, format.lang, strings) else raw
                if (raw == localized) raw to citation else {
                    val start = raw.lastIndexOf('\n', citation.first - 1) + 1
                    val end = raw.indexOf('\n', citation.last + 1).takeIf { it >= 0 } ?: raw.length
                    val prefix = localizeTranscriptLines(raw.substring(0, start), format.lang, strings)
                    val lines = localizeTranscriptLines(raw.substring(start, end), format.lang, strings)
                    localized to (prefix.length until prefix.length + lines.length)
                }
            }
            var located by remember(record.id, citation) { mutableStateOf(false) }
            TranscriptWords(record.withBodyEllipsis(text), matches = listOf(highlight), onLocated = if (!located) ({ located = true }) else null)
        } else if (turns.isNotEmpty()) Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
            turns.forEachIndexed { index, turn ->
                val text = if (index == turns.lastIndex) record.withBodyEllipsis(turn.text) else turn.text
                Column {
                    TranscriptSpeaker(if (turn.speaker == "AI") format.sourceName(record.source) else turn.speaker)
                    if (turn.speaker == "AI") ReplyBody(text) else ReadingBody(text)
                }
            }
        } else if (isConversation(record.source)) {
            if (showRaw) {
                record.withBodyEllipsis(record.body).split('\n').forEachIndexed { index, line ->
                    if (line.isBlank()) Spacer(Modifier.height(12.dp))
                    else ConversationOriginalLine(AnnotatedString(localizeTranscriptLines(line, format.lang, strings)),
                        before = record.previousLines[index],
                        speakerBefore = record.previousSpeakers[index]?.let { speakerDisplayName(it, format.lang, strings) })
                }
            } else ReadOnlyConversation(record.body, record.relisten, record.bodyTruncated)
        }
        else ReadingBody(record.withBodyEllipsis(readingText(record.body, record.source)))
    }
}

internal fun TimelineOriginal.withBodyEllipsis(text: String): String =
    if (bodyTruncated && !text.endsWith('…')) "$text…" else text
