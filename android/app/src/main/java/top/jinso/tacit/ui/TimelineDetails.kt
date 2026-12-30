package top.jinso.tacit.ui

import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.platform.LocalDensity
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.DiagnosticCategory
import top.jinso.tacit.R
import top.jinso.tacit.core.SPEAKER_ME
import androidx.compose.foundation.combinedClickable
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.core.chatOf
import top.jinso.tacit.core.sessionTurnRanges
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
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.sp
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
import top.jinso.tacit.sync.canManageText
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.disperseInk
import top.jinso.tacit.ui.components.PrivacyLock
import top.jinso.tacit.ui.components.PageBar
import top.jinso.tacit.ui.components.ProgressLine
import top.jinso.tacit.ui.components.SourceIcon
import top.jinso.tacit.ui.components.PhIcons
import top.jinso.tacit.ui.components.TextAction
import androidx.compose.ui.semantics.semantics
import java.util.concurrent.atomic.AtomicReference

@Composable
private fun ActivityMark(draft: Boolean, visible: Boolean, member: Boolean = false) {
    val dot = tacitColors.muted
    val paper = tacitColors.paper
    val draftLabel = uiStrings().text(R.string.timeline_draft)
    val animate = visible && feedbackEnabled
    val end = Motion.INK_RIPPLE_DELAY_MS + Motion.INK_RIPPLE_MS
    // Reset the baseline when the row leaves the viewport or its page stops being visible.
    val elapsed by key(animate) {
        updateTransition(draft, label = "draft dot").animateFloat(
            transitionSpec = { if (animate && initialState && !targetState) tween(end, easing = LinearEasing) else snap() },
            label = "ink time",
        ) { if (it) 0f else end.toFloat() }
    }
    Spacer(Modifier.size(8.dp).semantics {
        if (draft) contentDescription = draftLabel
    }.drawBehind {
        val stroke = Stroke(1.dp.toPx())
        drawCircle(paper, 3.dp.toPx(), center)
        val time = if (draft) 0f else if (animate) elapsed else end.toFloat()
        val ring = 1f - Motion.MomentEase.at(time, Motion.INK_RING_OUT_DELAY_MS, Motion.INK_RING_OUT_MS)
        if (ring > 0f) {
            drawCircle(dot, 3.dp.toPx(), center, alpha = ring, style = stroke)
        }
        if (!draft) {
            val fill = Motion.InkFillEase.at(time, 0, Motion.INK_FILL_MS)
            val dry = Motion.InkFillEase.at(time, Motion.INK_FILL_MS, Motion.INK_DRY_MS)
            drawCircle(dot, lerp(3.5.dp, if (member) 1.75.dp else 2.5.dp, dry).toPx() * fill, center)
            val release = LinearEasing.at(time, Motion.INK_SPECK_DELAY_MS, Motion.INK_SPECK_MS)
            if (release > 0f && release < 1f) disperseInk(center, dot, release)
            if (time >= Motion.INK_RIPPLE_DELAY_MS && time < end) {
                val ripple = Motion.InkRippleEase.at(time, Motion.INK_RIPPLE_DELAY_MS, Motion.INK_RIPPLE_MS)
                drawCircle(dot, lerp(3.5.dp, 12.5.dp, ripple).toPx(), center, alpha = 0.55f * (1f - ripple), style = stroke)
            }
        }
    })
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
    val reduce = !feedbackEnabled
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

/** Preserve a single spoken range, including AM/PM and the next-day label. */
@Composable
private fun TimelineClock(from: String, to: String?, modifier: Modifier, member: Boolean) {
    val colors = tacitColors
    val ink = if (member) colors.muted else colors.ink
    val style = if (member) timelineClockStyle.copy(fontWeight = FontWeight.Medium) else timelineClockStyle
    if (to == null) {
        // A collapsed group supplies just its most recent time.
        Text(from, modifier, style = style, color = ink)
        return
    }
    val label = buildAnnotatedString {
        append(from)
        withStyle(SpanStyle(color = colors.muted, fontSize = 13.sp, fontWeight = FontWeight.Normal)) {
            append("–")
            append(to)
        }
    }
    if (' ' in from || ' ' in to) {
        ReadingText(label, modifier, style = style, color = ink, breakAt = from.length + 1)
    } else {
        Text(label, modifier, style = style, color = ink)
    }
}

/** Metadata wraps as complete units. Neither a long source name nor the lock takes space from the title. */
@Composable
internal fun ActivityByline(
    from: String, to: String? = null, sources: List<String> = emptyList(), private: Boolean = false,
    draft: Boolean? = null, visible: Boolean = false, member: Boolean = false,
    trailing: @Composable () -> Unit = {},
) {
    val format = uiFormat()
    val metadata: @Composable () -> Unit = {
        val distinct = sources.distinct()
        for (source in distinct) {
            if (distinct.size == 1) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    SourceIcon(source, modifier = Modifier.clearAndSetSemantics {})
                    Caption(format.sourceName(source))
                }
            } else SourceIcon(source)
        }
        if (private) PrivacyLock()
        trailing()
    }
    if (draft == null) {
        // Search includes a calendar date in its leading field.
        FlowRow(
            Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp), itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Text(if (to == null) from else "$from–$to", style = clockStyle, color = tacitColors.readingBody)
            metadata()
        }
        return
    }
    // The time shares the same left edge as the title. Source and disclosure read as a
    // single unit on the right, wrapping below the clock only when the two cannot fit.
    FlowRow(
        Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
        verticalArrangement = Arrangement.spacedBy(4.dp), itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Row(Modifier.padding(end = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val line = with(LocalDensity.current) { timelineClockStyle.lineHeight.toDp() }
            TimelineClock(from, to, Modifier.weight(1f, fill = false), member)
            // With no vertical rail a solid dot would read as punctuation. Keep the draft indicator.
            if (draft) Box(Modifier.height(line), contentAlignment = Alignment.Center) {
                ActivityMark(true, visible, member)
            }
        }
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) { metadata() }
    }
}

/** Keep a single time margin through conversations, shared entries and expanded groups.
 * Long next-day times and large type get the full line above the text. */
@Composable
internal fun TimelineReadingRow(
    from: String, to: String?, draft: Boolean, visible: Boolean, modifier: Modifier,
    sources: List<String> = emptyList(), private: Boolean = false, member: Boolean = false,
    trailing: (@Composable () -> Unit)? = null,
    content: @Composable (badges: @Composable () -> Unit) -> Unit,
) {
    val colors = tacitColors
    val density = LocalDensity.current
    val timeWidth = with(density) { (if (from.length > 5) 68.sp else 44.sp).toDp() }
    val space = if (member) 8.dp else 12.dp
    val lineHeight = with(density) { timelineClockStyle.lineHeight.toDp() }
    val minimumHeight = if (member) 48.dp else 56.dp
    BoxWithConstraints(modifier.fillMaxWidth().heightIn(min = minimumHeight), propagateMinConstraints = true) {
        val tight = density.fontScale >= 1.35f || maxWidth - timeWidth < 216.dp ||
            from.length > 8 || (to?.length ?: 0) > 8
        if (tight) {
            // Without the shared time margin, a small indent distinguishes
            // members from the next top-level entry at large text sizes.
            Column(Modifier.padding(vertical = space).padding(start = if (member) 12.dp else 0.dp, end = 12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)) {
                ActivityByline(from, to, sources, private, draft, visible, member) { trailing?.invoke() }
                content {}
            }
        } else {
            val distinct = sources.distinct()
            val badges: @Composable () -> Unit = {
                if (distinct.isNotEmpty() || private || trailing != null) FlowRow(
                    modifier = Modifier.padding(start = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                    itemVerticalAlignment = Alignment.CenterVertically,
                ) {
                    for (source in distinct) SourceIcon(source)
                    if (private) PrivacyLock()
                    trailing?.invoke()
                }
            }
            Row(Modifier.fillMaxWidth().drawBehind {
                val axis = timeWidth.toPx() + 12.dp.toPx()
                drawLine(colors.line, Offset(axis, 0f), Offset(axis, size.height), strokeWidth = 1f)
            }.padding(vertical = space).padding(end = 12.dp)) {
                // All three cells use the first line’s height. Querying the
                // shared title’s baseline forces placement before PageStack
                // has its coordinates in the transition lookahead pass.
                Column(Modifier.width(timeWidth).clearAndSetSemantics {
                    text = AnnotatedString(if (to == null) from else "$from–$to")
                }) {
                    Text(from, style = timelineClockStyle, color = if (member) colors.muted else colors.ink,
                        fontWeight = if (member) FontWeight.Medium else null)
                    if (to != null) Text(to, style = clockStyle.copy(fontSize = 13.sp, lineHeight = 18.sp),
                    fontWeight = FontWeight.Normal, color = colors.muted)
                }
                Box(Modifier.width(24.dp).height(lineHeight), contentAlignment = Alignment.Center) {
                    ActivityMark(draft, visible, member)
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    content(badges)
                }
            }
        }
    }
}

/** Larger text often doubles the wrapping of the same sentence. */
@Composable
internal fun timelinePreviewLines(member: Boolean = false, normal: Int = 3): Int = when {
    member -> Int.MAX_VALUE
    LocalDensity.current.fontScale >= 1.35f -> normal * 2
    else -> normal
}

@Composable
internal fun TimelineHeadline(badges: @Composable () -> Unit, headline: @Composable () -> Unit) {
    Row(Modifier.fillMaxWidth()) {
        Box(Modifier.weight(1f)) { headline() }
        Box(Modifier.widthIn(max = 108.dp).heightIn(min = 24.dp), contentAlignment = Alignment.CenterEnd) {
            badges()
        }
    }
}

@Composable
internal fun ProjectedTimelineRow(
    item: TimelineItem, modifier: Modifier, visible: Boolean, dim: Boolean = false,
    segment: LocalTimelineItem? = null, member: Boolean = false, usesGroupHeading: Boolean = false,
    note: @Composable () -> Unit = {}, onClick: () -> Unit,
) {
    val editable = segment?.takeIf { it.manageable && LocalSharedActions.current != null }
    var menu by remember(editable) { mutableStateOf(false) }
    val interaction = if (editable == null) Modifier.clickable(onClick = onClick) else Modifier.combinedClickable(
        onClick = onClick, onLongClickLabel = uiStrings().text(R.string.activity_actions), onLongClick = { menu = true })
    val subdued = dim || item.focus
    val (from, to) = if (member) uiFormat().readingTimes(item.start, item.lastActivity)
        else uiFormat().recentTime(item.start, item.lastActivity)
    TimelineReadingRow(from, to, item.draft, visible, modifier.then(interaction), item.sources, member = member) { badges ->
        if (menu && editable != null) SharedSegmentMenu(editable) { menu = false }
        // A draft's sentence gives way to the written title and description with a cross-fade, in place.
        val quoted = item.quotedTitle
        DraftTextSwap(quoted ?: uiFormat().segmentTitle(item), item.description.takeIf { quoted == null }, item.draft, visible,
        ) { title, description, titleLayer, descriptionLayer ->
            // A shared heading stays in the accessible name of each independently actionable row.
            val repeated = usesGroupHeading && title == item.title && !description.isNullOrBlank()
            val label = if (repeated) Modifier.semantics { text = AnnotatedString(title) } else Modifier
            Column(label, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                TimelineHeadline(badges) {
                    if (repeated) {
                        ReadingText(description.orEmpty(), descriptionLayer, style = timelineSummaryStyle)
                    } else {
                        Text(title, Modifier.pageOrigin(item.id).then(titleLayer),
                            style = if (member) MaterialTheme.typography.titleSmall else timelineTitleStyle,
                            color = if (subdued) tacitColors.muted else tacitColors.ink,
                            fontWeight = if (subdued) FontWeight.Normal else null,
                            maxLines = if (quoted == null) Int.MAX_VALUE else timelinePreviewLines(member, 4), overflow = TextOverflow.Ellipsis)
                    }
                }
                if (!repeated && !description.isNullOrBlank()) ReadingText(description, descriptionLayer, style = timelineSummaryStyle,
                    color = if (subdued) tacitColors.muted else tacitColors.readingBody,
                    maxLines = timelinePreviewLines(member), overflow = TextOverflow.Ellipsis)
            }
        }
        note()
    }
}

/** Present the most recent result. Only the expanded members own edit and delete actions. */
@Composable
internal fun TimelineActivityRow(
    line: TimelineLine.Activity, recorded: RecordedConversations?, visible: Boolean = false, toggle: () -> Unit,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val group = line.group
    val latest = group.latest
    val shared = (latest as? PhoneTimelineEntry.Shared)?.segment?.item
    val local = (latest as? PhoneTimelineEntry.Local)?.row
    val summary = local?.let { recorded?.summaries?.get(it.key) }
    val title = when {
        shared != null -> shared.quotedTitle ?: format.segmentTitle(shared)
        local != null -> summary?.title ?: format.conversationTitle(local.private)
        else -> return
    }
    val (from, to) = if (line.continued) format.clock(group.lastActivity.toEpochMilli()) to null
        else format.recentTime(group.start, group.lastActivity)
    // The count identifies a group. Its members carry the individual source icons.
    val sources = shared?.sources?.distinct() ?: listOf(Sources.AUDIO)
    val sourceNames = sources.joinToString(", ") { format.sourceName(it) }
    val grouped = sources.size > 1
    val label = if (grouped) Modifier.semantics { text = AnnotatedString(sourceNames) } else Modifier
    TimelineReadingRow(from, to, shared?.draft ?: (summary == null), visible,
        Modifier.clickable(role = Role.Button, onClick = toggle).disclosureState(line.open).then(label),
        if (grouped) emptyList() else sources, private = local?.private == true,
        trailing = {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Caption(if (line.continued) strings.text(R.string.timeline_continued)
                    else strings.text(R.string.timeline_parts, countLabel(group.members.size)), color = tacitColors.accent)
                ExpandChevron(line.open, tacitColors.accent, count = group.members.size)
            }
        },
    ) { badges ->
        TimelineHeadline(badges) {
            Text(title, if (line.open) Modifier.pageOrigin(line.key) else Modifier,
                style = if (line.continued) readingTextStyle else timelineTitleStyle,
                color = if (line.continued) tacitColors.muted else tacitColors.ink,
                maxLines = if (shared?.quotedTitle == null) Int.MAX_VALUE else timelinePreviewLines(normal = 4), overflow = TextOverflow.Ellipsis)
        }
        if (!line.continued && !line.open && shared != null && shared.quotedTitle == null && shared.description.isNotBlank()) {
            ReadingText(shared.description, style = timelineSummaryStyle, maxLines = timelinePreviewLines(), overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
internal fun TimelineFoldedRow(line: TimelineLine.Fold, modifier: Modifier, onToggle: () -> Unit) {
    val strings = uiStrings()
    val number = countLabel(line.entries.size)
    val sentence = strings.text(R.string.minor_items_count, number)
    val state = strings.text(if (line.open) R.string.minor_items_expanded else R.string.minor_items_collapsed)
    val action = strings.text(if (line.open) R.string.minor_items_collapse else R.string.minor_items_expand, number)
    val latest = line.entries.first().segment.item
    val from = uiFormat().clock(latest.lastActivity.toEpochMilli())
    TimelineReadingRow(from, null, latest.draft, false,
        modifier.clickable(role = Role.Button, onClickLabel = action, onClick = onToggle)
            .clearAndSetSemantics {
                contentDescription = "$from, $sentence"
                stateDescription = state
                role = Role.Button
                onClick(action) { onToggle(); true }
            },
        trailing = { ExpandChevron(line.open, tacitColors.muted, Modifier.size(16.dp), line.entries.size) },
    ) { badges ->
        TimelineHeadline(badges) {
            Text(sentence, color = tacitColors.muted, style = readingTextStyle)
        }
    }
}

@Composable
internal fun TimelineDetails(
    app: TacitApp, entry: PhoneTimelineEntry.Shared, invalidation: Long, onBack: () -> Unit,
    groupHeadingKey: String?, onOpenLocal: (List<HistoryRecord>) -> Unit,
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
    val (main, backdrop) = remember(originals, local.isEmpty()) {
        splitBackdrop(originals.orEmpty(), local.isNotEmpty()) { it.source }
    }
    val canEdit = LocalSharedActions.current != null
    val blocks = remember(main, canEdit) { originalBlocks(main) { !canEdit || !it.canManageText } }
    val headed = headingBlock(item, blocks, local.isNotEmpty())
    // A draft's line comes from the originals. Hold it back while they load, so it never flashes above itself.
    val loading = originals == null && !offline && remoteIds.isNotEmpty()
    val described = item.description.isNotBlank() &&
        (local.isNotEmpty() || !repeatsOriginals(item, blocks) && !(item.draft && loading))
    Column(Modifier.fillMaxSize()) {
        PageBar("", onBack) { SharedActionsButton(segment = entry.segment) }
        LazyColumn(Modifier.timelineDetailBody(), contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 32.dp)) {
            // Blocks from different sources sit well apart; lines inside one block stay close.
            val gap = Modifier.padding(top = 32.dp)
            item(key = "head") {
                // The timeline names the sources a segment quotes. The originals can hold more.
                val sources = blocks.map { it.first.source }.toSet()
                val mixed = local.isNotEmpty() || headed == null && sources.isNotEmpty() && sources != item.sources.toSet()
                TimelineDetailHeading(item, headed, described, mixed, groupHeadingKey)
            }
            local.forEach { row ->
                item(key = row.key) {
                    TextButton(onClick = { onOpenLocal(row.records) }, Modifier.padding(top = 12.dp),
                        contentPadding = PaddingValues(0.dp)) {
                        Text(if (local.size == 1) strings.text(R.string.phone_conversation)
                            else strings.text(R.string.phone_conversation_at, format.clock(row.start)))
                        Icon(PhIcons.Next, null, Modifier.padding(start = 4.dp).size(16.dp))
                    }
                }
            }
            when {
                remoteIds.isEmpty() && local.isNotEmpty() -> Unit
                remoteIds.isEmpty() -> item(key = "none") { Text(strings.text(R.string.originals_empty), gap, color = tacitColors.muted) }
                offline -> item(key = "offline") {
                    Row(gap, verticalAlignment = Alignment.CenterVertically,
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
                originals == null -> item(key = "loading") { ProgressLine(gap.fillMaxWidth()) }
                originals.isNullOrEmpty() -> item(key = "none") { Text(strings.text(R.string.originals_empty), gap, color = tacitColors.muted) }
                else -> {
                    blocks.forEach { block ->
                        // The page heading already says where a single block comes from.
                        val source = block != headed
                        val top = if (source || described) gap else Modifier.padding(top = 20.dp)
                        if (block.chat == null) {
                            item(key = "original-${block.first.id}") { OriginalBlockView(block, top, source) }
                        } else {
                            // One chat reads top to bottom, like in the chat app.
                            // Every chat opens with where it was said, so it never reads as the tail of the block above.
                            if (source) item(key = "chat-${block.chat}") {
                                Row(top, verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    SourceIcon(block.first.source)
                                    Caption(block.chat)
                                }
                            }
                            block.records.forEachIndexed { index, message ->
                                val space = if (index > 0) Modifier.padding(top = 8.dp) else if (source) Modifier.padding(top = 12.dp) else top
                                item(key = "original-${message.id}") { ChatLine(message, space) }
                            }
                        }
                    }
                    if (backdrop.isNotEmpty()) {
                        item(key = "backdrop") {
                            Box(gap) {
                                DetailLink(strings.quantity(R.plurals.backdrop_count, backdrop.size, countLabel(backdrop.size)),
                                    showsBackdrop, backdrop.size) { showsBackdrop = !showsBackdrop }
                            }
                        }
                        if (showsBackdrop) backdrop.forEach { record ->
                            item(key = "original-${record.id}") { OriginalRecord(record, gap) }
                        }
                    }
                }
            }
        }
    }
}

/**
 * [headed] is the only thing this segment holds, introduced here instead of by a source line below. [described] is
 * false when the description would only repeat words the originals show. A [mixed] segment names each source below.
 */
@Composable
internal fun TimelineDetailHeading(
    item: TimelineItem, headed: OriginalBlock? = null, described: Boolean = true, mixed: Boolean = false,
    groupHeadingKey: String? = null,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val end = format.segmentTimes(item.start, item.end, item.activeSeconds).second
    val start = item.start.toEpochMilli()
    val time = format.dateAndClock(start, format.inAnotherYear(start)) + end?.let { "–$it" }.orEmpty()
    // A segment can start before the conversation or cover several sources: then only its time belongs here.
    val source = headed?.first?.source ?: item.sources.distinct().singleOrNull().takeUnless { mixed }
    val recording = source != null && isConversation(source)
    Column {
        DetailHeading(format.segmentTitle(item), Modifier.pageOrigin(groupHeadingKey ?: item.id)) {
            if (source == null) Caption(time) else {
                // "Conversation" as a title already says what the source name would.
                val name = format.sourceName(source).takeUnless { recording && item.untitled }
                val length = item.end?.takeIf { recording && it > item.start && item.activeSeconds > 0 }
                    ?.let { format.recordingDuration(it.toEpochMilli() - start) }
                val where = headed?.chat ?: headed?.first?.let { sessionProject(it) }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RecordByline(source, name, time, length, Modifier.weight(1f), context = where?.takeIf { it != item.title })
                    headed?.records?.singleOrNull()?.takeIf { headed.chat == null }?.let { SharedActionsButton(record = it) }
                }
            }
        }
        if (described) {
            Spacer(Modifier.height(20.dp))
            if (item.sources.any(::isConversation)) ConversationOverview(item.description) else ReadingBody(item.description)
        }
    }
}

/** A session's stored title is "tool · project · first sentence". */
private fun sessionProject(record: TimelineOriginal): String? = record.title.split(" · ", limit = 3)
    .takeIf { record.source in agentSessionTools && it.size == 3 }?.get(1)?.takeIf { it != "未知项目" }

@Composable
private fun ChatLine(record: TimelineOriginal, modifier: Modifier) {
    val format = uiFormat()
    val speaker = chatOf(record.source, record.title)?.second.orEmpty()
    val name = speakerDisplayName(speaker, format.lang, uiStrings())
    val time = format.clock(record.start.toEpochMilli())
    val content: @Composable RowScope.() -> Unit = {
        SelectionContainer(Modifier.weight(1f).alignByBaseline()) {
            Text(buildAnnotatedString {
                withStyle(SpanStyle(color = if (speaker == SPEAKER_ME) tacitColors.accent else tacitColors.muted)) { append(name) }
                append("　")
                append(record.withBodyEllipsis(record.body))
            }, color = tacitColors.readingBody, style = readingTextStyle)
        }
        SharedActionsButton(Modifier.alignByBaseline(), record = record)
    }
    if (format.stackTimes) {
        Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Caption(time)
            Row(Modifier.fillMaxWidth(), content = content)
        }
    } else Row(modifier.fillMaxWidth()) {
        Caption(time, Modifier.width(format.timeColumnWidth.dp).alignByBaseline())
        content()
    }
}

/** One source's words, opened by a [source] line unless the page heading already introduced it. */
@Composable
internal fun OriginalBlockView(block: OriginalBlock, modifier: Modifier, source: Boolean = true) {
    if (block.conversation) SyncedConversation(block.records, modifier, source)
    else OriginalRecord(block.first, modifier, source = source)
}

@Composable
private fun OriginalSource(source: String, label: String, record: TimelineOriginal?, citation: IntRange? = null) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        SourceIcon(source)
        Caption(label, Modifier.weight(1f))
        if (record != null) SharedActionsButton(record = record, initial = citation)
    }
}

/** A conversation recorded by another device, read as one even when its silences split it into several records. */
@Composable
private fun SyncedConversation(
    records: List<TimelineOriginal>, modifier: Modifier, source: Boolean, editable: Boolean = true, citation: IntRange? = null,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val first = records.first()
    val truncated = records.last().bodyTruncated
    val paragraphs = remember(records) { syncedParagraphs(records) }
    // The original is worth a switch only when it says something the reading version does not.
    val hasOriginal = remember(records, paragraphs, citation) {
        citation != null || records.any { it.previousLines.isNotEmpty() || it.previousSpeakers.isNotEmpty() } ||
            readingDropsWords(records.map { it.body }, paragraphs.readingTexts())
    }
    var showRaw by remember(first.id, citation) { mutableStateOf(citation != null) }
    val ink = if (hasOriginal) Modifier.transcriptInk(showRaw) else Modifier
    Column(modifier, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (source) {
            val range = format.timeRangeLabel(first.start.toEpochMilli(), records.maxOf { it.end ?: it.start }.toEpochMilli())
            OriginalSource(first.source, format.sourceName(first.source) + " · " + range, records.singleOrNull().takeIf { editable }, citation)
        }
        if (hasOriginal) TranscriptHeading(showRaw) { showRaw = !showRaw }
        if (showRaw && citation != null) CitedWords(first, citation, speakers = true)
        else if (hasOriginal && showRaw) Column(ink, verticalArrangement = Arrangement.spacedBy(20.dp)) {
            records.forEach { record ->
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    record.withBodyEllipsis(record.body).split('\n').forEachIndexed { index, line ->
                        if (line.isNotBlank()) ConversationOriginalLine(AnnotatedString(format.transcriptTimes(localizeTranscriptLines(line, format.lang, strings))),
                            before = record.previousLines[index],
                            speakerBefore = record.previousSpeakers[index]?.let { speakerDisplayName(it, format.lang, strings) })
                    }
                }
            }
        } else Box(ink) { ReadOnlyConversation(paragraphs, truncated) }
    }
}

/** The original with its cited words marked and scrolled into view. */
@Composable
private fun CitedWords(record: TimelineOriginal, citation: IntRange, speakers: Boolean) {
    val format = uiFormat()
    val strings = uiStrings()
    fun display(text: String) = format.transcriptTimes(localizeTranscriptLines(text, format.lang, strings))
    // Localized speaker names and clocks can change offsets. Preserve the identified lines in that case.
    val (text, highlight) = remember(record, citation, speakers, format) {
        val raw = record.body
        val localized = if (speakers) display(raw) else raw
        if (raw == localized) raw to citation else {
            val start = raw.lastIndexOf('\n', citation.first - 1) + 1
            val end = raw.indexOf('\n', citation.last + 1).takeIf { it >= 0 } ?: raw.length
            val prefix = display(raw.substring(0, start))
            val lines = display(raw.substring(start, end))
            localized to (prefix.length until prefix.length + lines.length)
        }
    }
    var located by remember(record.id, citation) { mutableStateOf(false) }
    TranscriptWords(record.withBodyEllipsis(text), matches = listOf(highlight), onLocated = if (!located) ({ located = true }) else null)
}

@Composable
internal fun OriginalRecord(
    record: TimelineOriginal, modifier: Modifier, citation: IntRange? = null, editable: Boolean = true, source: Boolean = true,
) {
    if (!record.bodyExpired && isConversation(record.source)) {
        SyncedConversation(listOf(record), modifier, source, editable, citation)
        return
    }
    val format = uiFormat()
    val strings = uiStrings()
    val turns = remember(record) { if (record.source in agentSessionTools) sessionTurnRanges(record.body) else emptyList() }
    var located by remember(record.id, citation) { mutableStateOf(false) }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(if (turns.isEmpty()) 4.dp else 12.dp)) {
        if (source) {
            val start = format.clock(record.start.toEpochMilli())
            val name = if (turns.isNotEmpty()) listOfNotNull(format.sourceName(record.source), sessionProject(record)).joinToString(" · ")
                else recordTitle(record.title, record.source, strings).ifBlank { format.sourceName(record.source) }
            OriginalSource(record.source, "$start · $name", record.takeIf { editable }, citation)
        }
        if (record.bodyExpired) {
            Caption(strings.text(R.string.screen_text_expired))
        } else if (turns.isNotEmpty()) Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
            fun cited(words: IntRange) = citation != null && words.first <= citation.last && citation.first <= words.last
            val first = turns.indexOfFirst { cited(it.second) }
            turns.forEachIndexed { index, (speaker, words) ->
                val said = record.body.substring(words)
                val text = if (index == turns.lastIndex) record.withBodyEllipsis(said) else said
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    TranscriptSpeaker(if (speaker == "AI") format.sourceName(record.source) else speaker)
                    if (citation != null && cited(words)) {
                        // A citation can run across several turns. Mark its part of each, and scroll to the first.
                        val match = maxOf(citation.first, words.first) - words.first..minOf(citation.last, words.last) - words.first
                        TranscriptWords(text, matches = listOf(match),
                            onLocated = if (index == first && !located) ({ located = true }) else null)
                    } else if (speaker == "AI") ReplyBody(text) else ReadingBody(text)
                }
            }
        } else if (citation != null) {
            CitedWords(record, citation, speakers = false)
        } else ReadingBody(record.withBodyEllipsis(readingText(record.body, record.source)))
    }
}

internal fun TimelineOriginal.withBodyEllipsis(text: String): String =
    if (bodyTruncated && !text.endsWith('…')) "$text…" else text
