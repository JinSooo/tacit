package top.jinso.tacit.ui

import android.graphics.Bitmap
import androidx.activity.OnBackPressedDispatcher
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.SegmentDeleteInvalid
import top.jinso.tacit.audio.SegmentLine
import top.jinso.tacit.audio.SegmentSpan
import top.jinso.tacit.audio.expandSegmentDelete
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.AppLocale

class SegmentDeleteUIDeviceTest {
    @get:Rule val compose = createComposeRule()
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val sent = mutableListOf<CutAction>()
    private val previews = mutableListOf<PhonePreview>()
    private var mode by mutableStateOf(DisplayMode.LIGHT)
    private val firstOp = "1".padStart(26, '0')
    private val nextOp = "2".padStart(26, '0')
    private val root = "A".padStart(26, '0')
    private val labels by lazy { AppLocale.strings(instrumentation.targetContext) }
    private fun text(id: Int) = labels.text(id)
    private val confirm get() = labels.quantity(R.plurals.segment_delete_confirm, 2, 2)
    private val selectEnd get() = text(R.string.segment_delete_select_end)

    // Reuse the shared scene's times and words in a synthetic phone-only recording.
    // The original mixed scene must never be submitted as an own request. A/H/S test
    // sample boundaries, recovery, replay, authentication and delivery independently.
    private val scene by lazy {
        instrumentation.context.assets.open("fixtures/segment-delete.json").bufferedReader().use {
            JSONObject(it.readText()).getJSONObject("scene")
        }
    }

    private fun rows(changed: Boolean): List<Utterance> {
        val original = scene.getJSONArray("lines")
        val byID = (0 until original.length()).map { original.getJSONObject(it) }.associateBy { it.getString("id") }
        val revision = if (changed) "B".padStart(26, '0') else root
        return listOf("a0", "a1", "m1", "a2").mapIndexed { index, alias ->
            val row = byID.getValue(alias)
            val span = row.getJSONArray("span")
            Utterance(Point(root, revision, index), if (alias == "m1") "我" else "对方 1",
                if (alias == "m1" && changed) "蓝色的纸船" else row.getString("text"),
                SegmentSpan(span.getLong(0), span.getLong(1)))
        }
    }

    private fun preview(first: Point, last: Point, ready: Boolean = true, changed: Boolean = false): PhonePreview {
        val lines = rows(changed)
        val request = PreviewRequest(if (changed) nextOp else firstOp, "own", "2027-01-15", "s1",
            "2027-01-15T08:00:00Z", listOf(root), first, last)
        val selected = SegmentSpan(lines.first { it.id == first }.span.start, lines.first { it.id == last }.span.until())
        val cut = expandSegmentDelete(selected, lines.map { SegmentLine(root, it.id.line, it.span) },
            setOf(root), SegmentSpan(0, 6000000))
        val body = Commit(request, (if (changed) "b" else "a").repeat(64), listOf(cut.start, cut.until()))
        return PhonePreview(body, CopyTarget("phone", "recorder", "这台手机"), lines,
            lines.filter { it.span.intersects(cut) }.map { it.id }.toSet(),
            listOf(CopyTarget("mac-desk", "viewer", "书房电脑"), CopyTarget("pad", "viewer", "平板"), CopyTarget("old", "viewer", "旧电脑"),
                CopyTarget("archive", "backup", "书房备份"), CopyTarget("other", "unverified", "客厅电脑")), expired = true, review = emptyList(), ready = ready)
            .also { previews.add(it) }
    }

    private fun host(own: Boolean = true, online: Boolean = true, paired: Boolean = true, ready: Boolean = true) =
        SegmentDeleteHost(rows(false), own, online, paired, { first, last ->
            try { preview(first, last, ready) } catch (_: SegmentDeleteInvalid) { null }
        }, { sent.add(it) })

    private fun show(host: SegmentDeleteHost) {
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(mode, ThemeAccent.JADE)) {
                    TacitDialogSurface(onDismissRequest = {}) { inset -> SegmentDeleteSheet(host, inset) }
                }
            }
        }
    }

    private val deleteItem get() = hasText(text(R.string.conversation_delete_part))

    private fun inSheet(label: String): SemanticsNodeInteraction {
        compose.onNodeWithTag("cut-sheet").performScrollToNode(hasText(label))
        return compose.onNodeWithText(label).assertIsDisplayed()
    }

    private fun startAt(line: String) {
        compose.onNodeWithText(line).performTouchInput { longClick() }
        compose.onNode(deleteItem).performClick()
    }

    private fun select() {
        startAt("蓝色纸船")
        compose.onNodeWithText(selectEnd).assertIsDisplayed()
        compose.onNodeWithText("蓝色纸船").performClick()
    }

    private fun shots(state: String) {
        for ((appearance, name) in listOf(DisplayMode.LIGHT to "light", DisplayMode.DARK to "dark")) {
            compose.runOnIdle { mode = appearance }
            compose.waitForIdle()
            val image = compose.onNodeWithTag("cut-sheet").captureToImage().asAndroidBitmap()
            val file = File(instrumentation.targetContext.cacheDir, "android-$name-$state.png")
            file.outputStream().use { check(image.compress(Bitmap.CompressFormat.PNG, 100, it)) }
        }
    }

    @Test fun bothLanguagesExplainWhatStaysAndCountOnlyTranscriptLines() {
        val zh = AppLocale.strings(instrumentation.targetContext, AppLang.ZH)
        val en = AppLocale.strings(instrumentation.targetContext, AppLang.EN)
        val unnamed = CopyTarget("hidden-id", "viewer", "")
        assertEquals("另一台设备", unnamed.displayName(zh))
        assertEquals("Another device", unnamed.displayName(en))
        assertEquals("另一台设备", unnamed.copy(name = "另一台设备").displayName(en))
        assertEquals("永久删除这 2 句", zh.quantity(R.plurals.segment_delete_confirm, 2, 2))
        assertEquals("Permanently delete 1 line", en.quantity(R.plurals.segment_delete_confirm, 1, 1))
        assertEquals("Permanently delete 2 lines", en.quantity(R.plurals.segment_delete_confirm, 2, 2))
        assertEquals("待核对，本次保留", zh.text(R.string.segment_delete_retained))
        assertEquals("Unverified copies will be kept this time", en.text(R.string.segment_delete_retained))
        assertEquals("无法撤回已分享的内容、导出文件、独立备份和解除配对设备上的副本。", zh.text(R.string.segment_delete_warning))
        for (id in listOf(R.string.segment_delete_warning, R.string.segment_delete_excluded_copies)) {
            for (copy in listOf("已分享的内容", "导出文件", "独立备份", "解除配对设备上的副本"))
                assertTrue(zh.text(id).contains(copy))
            for (copy in listOf("shared content", "exported files", "independent backups", "copies on unpaired devices"))
                assertTrue(en.text(id).contains(copy, ignoreCase = true))
        }
    }

    @Test fun narrowLargeTextKeepsLongNamesWarningsAndConfirmationReachable() {
        val host = host()
        val longName = "ArchiveStation".repeat(4)
        val lines = List(34) { i ->
            Utterance(Point(root, root, i), "对方 12", "Sample line $i",
                SegmentSpan(i * 100_000L, (i + 1) * 100_000L))
        }
        val selected = lines.subList(1, 33)
        val request = PreviewRequest(firstOp, "own", "2027-01-15", "s1", "2027-01-15T08:00:00Z", listOf(root),
            selected.first().id, selected.last().id)
        val commit = Commit(request, "a".repeat(64), listOf(selected.first().span.start, selected.last().span.until()))
        val recorder = CopyTarget("phone", "recorder", "")
        host.show(PhonePreview(commit, recorder, lines, selected.map { it.id }.toSet(),
            listOf(CopyTarget("other", "unverified", longName)), false, emptyList(), true))
        var closed = false
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 2f)) {
                ProvideUiLocalization {
                    TacitTheme(Appearance(mode, ThemeAccent.JADE)) {
                        Box(Modifier.safeDrawingPadding().width(288.dp).height(320.dp)) {
                            SegmentDeleteSheet(host, 16.dp, if (host.phase == SegmentDeleteHost.Phase.RECEIPT) ({ closed = true }) else null)
                        }
                    }
                }
            }
        }
        fun checkLayout(label: String) {
            val results = mutableListOf<TextLayoutResult>()
            compose.onNodeWithText(label, useUnmergedTree = true)
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(results) }
            assertFalse(label, results.single().hasVisualOverflow)
        }
        inSheet(text(R.string.segment_delete_other_device))
        inSheet(selected.last().text).assert(hasStateDescription(text(R.string.segment_delete_marked)))
        inSheet(longName).assert(hasText(text(R.string.segment_delete_retained)))
        checkLayout(longName)
        inSheet(text(R.string.segment_delete_warning))
        checkLayout(text(R.string.segment_delete_warning))
        inSheet(text(R.string.cancel)).assertIsEnabled()
        val count = selected.size
        val title = labels.quantity(R.plurals.segment_delete_confirm, count, count)
        val confirmButton = inSheet(title).performScrollTo().assertIsEnabled().assertHeightIsAtLeast(48.dp)
        checkLayout(title)
        val button = confirmButton.getUnclippedBoundsInRoot()
        val viewport = compose.onNodeWithTag("cut-sheet").getUnclippedBoundsInRoot()
        assertTrue(button.left >= viewport.left && button.right <= viewport.right)
        assertTrue(button.top >= viewport.top && button.bottom <= viewport.bottom)
        confirmButton.performTouchInput { click() }
        compose.runOnIdle {
            assertEquals(CutAction.Confirm(commit), sent.single())
            host.status(firstOp, "committed", delivery = listOf(Delivery(recorder, "cleaned")))
        }
        compose.onNodeWithText(text(R.string.segment_delete_withdrawn)).assertIsDisplayed()
        inSheet(longName).assert(hasText(text(R.string.segment_delete_review)))
        inSheet(text(R.string.close)).performClick()
        compose.runOnIdle { assertTrue(closed) }
    }

    @Test fun ownSelectionExpandsAndOnlyItsReceiptWithdraws() {
        val host = host()
        show(host)
        select()
        inSheet("00:02.4 – 00:03.6")
        val marked = hasStateDescription(text(R.string.segment_delete_marked))
        inSheet("竹篮装好。").assert(marked.not())
        val overlap = hasText(text(R.string.segment_delete_overlap))
        inSheet("薄荷蜜罐").assert(overlap and marked and hasText(labels.text(R.string.speaker_number, "1")))
        inSheet("蓝色纸船").assert(overlap and marked and hasText(text(R.string.speaker_me)))
        inSheet("领取纸箱。").assert(marked.not())
        for (id in listOf(R.string.segment_delete_cache, R.string.segment_delete_backup, R.string.segment_delete_expired))
            inSheet(text(id))
        inSheet("客厅电脑").assert(hasText(text(R.string.segment_delete_retained)))
        inSheet(text(R.string.segment_delete_permanent))
        inSheet(text(R.string.segment_delete_warning))
        inSheet(confirm).assertIsEnabled()
        shots("preview")
        inSheet(confirm).performClick()
        val displayed = previews.single()
        compose.runOnIdle { host.confirm(displayed.commit) }
        inSheet(text(R.string.segment_delete_confirming)).assertIsNotEnabled()
        inSheet(text(R.string.cancel)).assertIsNotEnabled()
        shots("confirming")
        val sentBody = (sent.single() as CutAction.Confirm).body
        assertEquals(displayed.commit, sentBody)
        assertEquals(listOf(2400000L, 3600000L), sentBody.cut)
        assertEquals(Point(root, root, 2), sentBody.request.first)
        assertEquals(sentBody.request.first, sentBody.request.last)
        assertEquals(listOf(root), sentBody.request.members)
        // Extra fields would be rejected by 6.14. Resolve the exact plan bound by the MAC.
        val bound = previews.single { it.commit.planMac == sentBody.planMac }
        assertEquals(setOf(Point(root, root, 1), Point(root, root, 2)), bound.removed)
        assertEquals(listOf("薄荷蜜罐", "蓝色纸船"), bound.hits.map { it.text })
        assertEquals(listOf("这台手机", "书房电脑", "平板", "旧电脑", "书房备份", "客厅电脑"), bound.devices.map { it.name })
        compose.runOnIdle {
            host.timeout()
            host.status(nextOp, "committed")
            host.status(firstOp, "preview")
        }
        assertEquals(CutAction.Status(firstOp), sent.last())
        compose.onNodeWithText(text(R.string.segment_delete_withdrawn)).assertDoesNotExist()
        val devices = bound.devices
        compose.runOnIdle {
            host.status(firstOp, "committed", delivery = listOf(Delivery(devices[0], "cleaned"),
                Delivery(devices[1].copy(name = "办公电脑"), "pending"), Delivery(devices[2], "pending", "upgrade_required"),
                Delivery(devices[3], "blocked", "storage")))
        }
        assertNull(host.plan)
        compose.onNodeWithText(text(R.string.segment_delete_withdrawn)).assertIsDisplayed()
        compose.onNodeWithText("蓝色纸船").assertDoesNotExist()
        inSheet("这台手机").assert(hasText(text(R.string.segment_delete_cleaned)))
        inSheet("办公电脑").assert(hasText(text(R.string.segment_delete_waiting)))
        compose.onNodeWithText("mac-desk").assertDoesNotExist()
        inSheet("平板").assert(hasText(text(R.string.segment_delete_upgrade)))
        inSheet("旧电脑").assert(hasText(text(R.string.segment_delete_failed)))
        for (name in listOf("书房备份", "客厅电脑")) inSheet(name).assert(hasText(text(R.string.segment_delete_review)))
        for (id in listOf(R.string.segment_delete_offline, R.string.segment_delete_exclusions, R.string.segment_delete_excluded_copies))
            inSheet(text(id))
        shots("success")
        compose.runOnIdle {
            host.status(firstOp, "committed", delivery = listOf(Delivery(devices[1], "cleaned")))
        }
        for (name in listOf("这台手机", "书房电脑")) inSheet(name).assert(hasText(text(R.string.segment_delete_cleaned)))
        compose.onNodeWithText(text(R.string.segment_delete_waiting)).assertDoesNotExist()
    }

    @Test fun conflictRequiresFreshConfirmationAndQuotaNeverSplits() {
        val host = host()
        show(host)
        select()
        inSheet(confirm).performClick()
        val old = previews.single()
        compose.runOnIdle { host.reject(firstOp, 409) }
        assertEquals(CutAction.Reread, sent.last())
        compose.onNodeWithText(confirm).assertDoesNotExist()
        compose.onNodeWithText(text(R.string.segment_delete_rereading)).assertIsDisplayed()
        val point = rows(true)[2].id
        val fresh = preview(point, point, changed = true)
        compose.runOnIdle { host.reload(fresh); host.confirm(old.commit) }
        assertEquals(2, sent.size)
        compose.onNodeWithText(text(R.string.segment_delete_updated)).assertIsDisplayed()
        inSheet("蓝色的纸船").assert(hasText(text(R.string.segment_delete_changed)))
        assertEquals(setOf(point), host.changes)
        shots("conflict")
        inSheet(confirm).performClick()
        assertEquals(CutAction.Confirm(fresh.commit), sent.last())
        compose.runOnIdle { host.reject(nextOp, 429) }
        compose.onNodeWithText(text(R.string.segment_delete_limit)).assertIsDisplayed()
        assertEquals(3, sent.size)
    }

    @Test fun distinctEndpointsAndWholeSceneRejection() {
        val host = host()
        show(host)
        startAt("薄荷蜜罐")
        compose.onNodeWithText("蓝色纸船").performClick()
        inSheet(confirm).assertIsEnabled()
        val request = previews.single().commit.request
        assertEquals(1, request.first.line)
        assertEquals(2, request.last.line)
        val whole = host()
        whole.begin(whole.lines.first())
        whole.end(whole.lines.last())
        assertEquals(R.string.segment_delete_review, whole.failure)
        assertNull(whole.plan)
        assertTrue(sent.isEmpty())
    }

    @Test fun waitingThenCancel() {
        val host = host(ready = false)
        show(host)
        select()
        inSheet(confirm).assertIsNotEnabled()
        compose.runOnIdle { host.confirm(previews.single().commit); host.status(firstOp, "preview", ready = true) }
        inSheet(confirm).assertIsEnabled()
        inSheet(text(R.string.cancel)).performClick()
        inSheet(text(R.string.segment_delete_cancelling)).assertIsNotEnabled()
        compose.runOnIdle { host.timeout(); host.status(firstOp, "cancelled") }
        assertEquals(listOf(CutAction.Cancel(firstOp), CutAction.Status(firstOp)), sent)
        assertEquals(SegmentDeleteHost.Phase.CLOSED, host.phase)
    }

    @Test fun mixedAndDisconnectedNeverPreview() {
        val mixed = host(own = false)
        show(mixed)
        compose.onNodeWithText(text(R.string.segment_delete_manage)).assertIsDisplayed()
        compose.onNodeWithText("蓝色纸船").assertDoesNotExist()
        for (blocked in listOf(mixed, host(online = false), host(paired = false))) {
            blocked.begin(blocked.lines[1])
            blocked.end(blocked.lines[2])
        }
        assertTrue(previews.isEmpty() && sent.isEmpty())
    }

    @Test fun unregisteredLineKeepsEditingNamingSpeakerAndCopy() {
        lateinit var expected: List<String>
        var changed = false
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    val strings = uiStrings()
                    expected = listOf(R.string.conversation_edit_line, R.string.conversation_change_speaker,
                        R.string.conversation_name_participant, R.string.conversation_copy_line).map { strings.text(it) }
                    ConversationOriginalLine(AnnotatedString("纸船"), onEdit = {}, onSpeaker = { changed = true }, onName = {})
                }
            }
        }
        compose.onNodeWithText("纸船").performTouchInput { click() }
        compose.onNode(isPopup()).assertDoesNotExist()
        compose.onNodeWithText("纸船").performTouchInput { longClick() }
        compose.onNode(deleteItem).assertDoesNotExist()
        for (title in expected) compose.onNodeWithText(title).assertIsDisplayed()
        compose.onAllNodes(hasAnyAncestor(isPopup()) and hasClickAction()).assertCountEquals(4)
        compose.onNodeWithText(expected[1]).performClick()
        compose.waitForIdle()
        assertTrue(changed)
    }

    @Test fun committedWithdrawalDismissesShareAndDropsBothEdits() {
        val reading = ReadingModel()
        val record = top.jinso.tacit.core.HistoryRecord(root, "android.audio", "合成", "分享纸船", 0, 1000,
            null, "normal", null, 0)
        reading.conversation = listOf(record)
        reading.detail = record
        val edits = reading.transcriptEdits
        edits.line.value = ConversationLineDraft(root, top.jinso.tacit.core.TranscriptLineCorrection(root, 0, record.body), "草稿")
        edits.name.value = ConversationAliasDraft(top.jinso.tacit.data.ConversationPointSource(root, root, 0), null, "对方")
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(mode, ThemeAccent.JADE)) {
                    if (reading.conversation.isNotEmpty())
                        ConversationShareDialog(ConversationPreview(record.body, false, emptyList()), false, {}) {}
                }
            }
        }
        compose.runOnIdle { reading.withdrawSegment(setOf(nextOp)) }
        compose.onNodeWithText(record.body).assertIsDisplayed()
        compose.runOnIdle { reading.withdrawSegment(setOf(root)) }
        compose.onNodeWithText(record.body).assertDoesNotExist()
        assertFalse(edits.active)
        assertNull(reading.detail)
    }

    @Test fun mixedSelectionCannotSubmitFromTheOriginalPage() {
        val selection = SegmentLineSelection(listOf(true))
        checkNotNull(selection.startAction(0)).invoke()
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(mode, ThemeAccent.JADE)) { SegmentSelectionBar(selection, mixed = true) }
            }
        }
        compose.onNodeWithText(text(R.string.segment_delete_manage)).assertIsDisplayed()
        compose.onNode(deleteItem).assertDoesNotExist()
    }

    @Test fun unregisteredLinesKeepTheirMenuAndCannotBeCrossed() {
        val selection = SegmentLineSelection(listOf(true, false, true))
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(mode, ThemeAccent.JADE)) {
                    Column {
                        repeat(3) { index ->
                            ConversationOriginalLine(AnnotatedString("纸船$index"),
                                onCutStart = selection.startAction(index), onCutEnd = selection.endAction(index) { _, _ -> fail() })
                        }
                        if (selection.start != null) SegmentSelectionBar(selection, mixed = false)
                    }
                }
            }
        }
        compose.onNodeWithText("纸船1").performTouchInput { longClick() }
        compose.onNode(deleteItem).assertDoesNotExist()
        compose.onAllNodes(hasAnyAncestor(isPopup()) and hasClickAction()).assertCountEquals(1)
        compose.runOnIdle {
            assertNull(selection.start)
            checkNotNull(selection.startAction(0)).invoke()
            assertNull(selection.endAction(2) { _, _ -> fail() })
        }
    }

    @Test fun registeredMenuStartsSelectionAndTappingAnEndpointPreviewsImmediately() {
        val selection = SegmentLineSelection(listOf(true, true))
        val chosen = mutableListOf<Pair<Int, Int>>()
        lateinit var back: OnBackPressedDispatcher
        lateinit var expected: List<String>
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(mode, ThemeAccent.JADE)) {
                    back = checkNotNull(LocalOnBackPressedDispatcherOwner.current).onBackPressedDispatcher
                    val strings = uiStrings()
                    expected = listOf(R.string.conversation_edit_line, R.string.conversation_change_speaker,
                        R.string.conversation_copy_line, R.string.conversation_delete_part).map { strings.text(it) }
                    TranscriptEditorLayout(actions = {
                        if (selection.start != null) SegmentSelectionBar(selection, mixed = false)
                    }) {
                        LazyColumn(Modifier.fillMaxSize().testTag("transcript").cancelOnBlank(selection)) {
                            items(2) { index ->
                                ConversationOriginalLine(AnnotatedString("原文$index"), onEdit = {}, onSpeaker = {},
                                    onCutStart = selection.startAction(index),
                                    onCutEnd = selection.endAction(index) { a, b -> chosen.add(a to b) })
                            }
                        }
                    }
                }
            }
        }
        compose.onNodeWithText("原文0").performTouchInput { click() }
        compose.onNode(isPopup()).assertDoesNotExist()
        compose.onNodeWithText("原文0").performTouchInput { longClick() }
        val items = compose.onAllNodes(hasAnyAncestor(isPopup()) and hasClickAction()).assertCountEquals(4)
        expected.forEachIndexed { i, label -> items[i].assertTextEquals(label) }
        compose.onNodeWithText(selectEnd).assertDoesNotExist()
        compose.onNode(deleteItem).performClick()
        compose.onNodeWithText(selectEnd).assertIsDisplayed()
        compose.runOnIdle { assertEquals(0, selection.start) }
        compose.onNodeWithTag("transcript").performTouchInput { click(bottomCenter) }
        compose.onNodeWithText(selectEnd).assertDoesNotExist()
        startAt("原文0")
        compose.runOnIdle { back.onBackPressed() }
        compose.onNodeWithText(selectEnd).assertDoesNotExist()
        compose.runOnIdle { assertTrue(chosen.isEmpty()) }
        startAt("原文0")
        compose.onNodeWithText("原文1").performTouchInput { click() }
        compose.onNodeWithText(selectEnd).assertDoesNotExist()
        startAt("原文1")
        compose.onNodeWithText("原文1").performClick()
        startAt("原文1")
        compose.onNodeWithText("原文0").performClick()
        compose.runOnIdle { assertEquals(listOf(0 to 1, 1 to 1, 0 to 1), chosen) }
    }
}
