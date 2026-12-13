package top.jinso.tacit.ui

import android.graphics.Bitmap
import androidx.activity.OnBackPressedDispatcher
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.AnnotatedString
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

class SegmentDeleteUIDeviceTest {
    @get:Rule val compose = createComposeRule()
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val sent = mutableListOf<CutAction>()
    private val previews = mutableListOf<PhonePreview>()
    private var mode by mutableStateOf(DisplayMode.LIGHT)
    private val firstOp = "1".padStart(26, '0')
    private val nextOp = "2".padStart(26, '0')
    private val root = "A".padStart(26, '0')
    private val confirm = "永久删除这 2 句"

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
        compose.setContent { ProvideUiLocalization { TacitTheme(Appearance(mode, ThemeAccent.JADE)) { SegmentDeleteSheet(host) } } }
    }

    private val deleteItem = hasText("删除这一段…") or hasText("Delete this part…")

    private fun startAt(line: String) {
        compose.onNodeWithText(line).performTouchInput { longClick() }
        compose.onNode(deleteItem).performClick()
    }

    private fun select() {
        startAt("蓝色纸船")
        compose.onNodeWithText("选择最后一句").assertIsDisplayed()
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

    @Test fun ownSelectionExpandsAndOnlyItsReceiptWithdraws() {
        val host = host()
        show(host)
        select()
        compose.onNodeWithText("竹篮装好。").assertIsDisplayed()
        compose.onNodeWithText("领取纸箱。").assertIsDisplayed()
        compose.onNodeWithText("00:02.4 – 00:03.6").assertIsDisplayed()
        compose.onAllNodesWithText("重叠发言").assertCountEquals(2)
        for (name in listOf("仅有缓存", "备份", "原声已清理", "待核对", "客厅电脑", confirm)) compose.onNodeWithText(name).assertIsDisplayed()
        shots("preview")
        compose.onNodeWithText(confirm).performClick()
        val displayed = previews.single()
        compose.runOnIdle { host.confirm(displayed.commit) }
        compose.onNodeWithText("正在确认…").assertIsNotEnabled()
        compose.onNodeWithText("取消").assertIsNotEnabled()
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
        compose.onNodeWithText("已从后台撤下").assertDoesNotExist()
        val devices = bound.devices
        compose.runOnIdle {
            host.status(firstOp, "committed", delivery = listOf(Delivery(devices[0], "cleaned"),
                Delivery(devices[1].copy(name = "办公电脑"), "pending"), Delivery(devices[2], "pending", "upgrade_required"),
                Delivery(devices[3], "blocked", "storage")))
        }
        assertNull(host.plan)
        compose.onNodeWithText("办公电脑").assertIsDisplayed()
        compose.onNodeWithText("mac-desk").assertDoesNotExist()
        compose.onNodeWithText("蓝色纸船").assertDoesNotExist()
        compose.onAllNodesWithText("待核对").assertCountEquals(2)
        for (name in listOf("已从后台撤下", "已清理", "等待连接", "需要升级", "清理失败", "无法撤回"))
            compose.onNodeWithText(name).assertIsDisplayed()
        shots("success")
        compose.runOnIdle {
            host.status(firstOp, "committed", delivery = listOf(Delivery(devices[1], "cleaned")))
        }
        compose.onAllNodesWithText("已清理").assertCountEquals(2)
        compose.onNodeWithText("等待连接").assertDoesNotExist()
    }

    @Test fun conflictRequiresFreshConfirmationAndQuotaNeverSplits() {
        val host = host()
        show(host)
        select()
        compose.onNodeWithText(confirm).performClick()
        val old = previews.single()
        compose.runOnIdle { host.reject(firstOp, 409) }
        assertEquals(CutAction.Reread, sent.last())
        compose.onNodeWithText(confirm).assertDoesNotExist()
        val point = rows(true)[2].id
        val fresh = preview(point, point, changed = true)
        compose.runOnIdle { host.reload(fresh); host.confirm(old.commit) }
        assertEquals(2, sent.size)
        compose.onNodeWithText("蓝色的纸船").assertIsDisplayed()
        compose.onNodeWithText("已变化").assertIsDisplayed()
        assertEquals(setOf(point), host.changes)
        shots("conflict")
        compose.onNodeWithText(confirm).performClick()
        assertEquals(CutAction.Confirm(fresh.commit), sent.last())
        compose.runOnIdle { host.reject(nextOp, 429) }
        compose.onNodeWithText("已达到删除上限，请稍后再试").assertIsDisplayed()
        assertEquals(3, sent.size)
    }

    @Test fun distinctEndpointsAndWholeSceneRejection() {
        val host = host()
        show(host)
        startAt("薄荷蜜罐")
        compose.onNodeWithText("蓝色纸船").performClick()
        compose.onNodeWithText(confirm).assertIsEnabled()
        val request = previews.single().commit.request
        assertEquals(1, request.first.line)
        assertEquals(2, request.last.line)
        val whole = host()
        whole.begin(whole.lines.first())
        whole.end(whole.lines.last())
        assertEquals("待核对", whole.failure)
        assertNull(whole.plan)
        assertTrue(sent.isEmpty())
    }

    @Test fun waitingThenCancel() {
        val host = host(ready = false)
        show(host)
        select()
        compose.onNodeWithText(confirm).assertIsNotEnabled()
        compose.runOnIdle { host.confirm(previews.single().commit); host.status(firstOp, "preview", ready = true) }
        compose.onNodeWithText(confirm).assertIsEnabled()
        compose.onNodeWithText("取消").performClick()
        compose.runOnIdle { host.timeout(); host.status(firstOp, "cancelled") }
        assertEquals(listOf(CutAction.Cancel(firstOp), CutAction.Status(firstOp)), sent)
        assertEquals(SegmentDeleteHost.Phase.CLOSED, host.phase)
    }

    @Test fun mixedAndDisconnectedNeverPreview() {
        val mixed = host(own = false)
        show(mixed)
        compose.onNodeWithText("请在有管理权限的电脑上删除").assertIsDisplayed()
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
            TacitTheme(Appearance(mode, ThemeAccent.JADE)) { SegmentSelectionBar(selection, mixed = true) }
        }
        compose.onNodeWithText("请在有管理权限的电脑上删除").assertIsDisplayed()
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
        compose.onNodeWithText("选择最后一句").assertDoesNotExist()
        compose.onNode(deleteItem).performClick()
        compose.onNodeWithText("选择最后一句").assertIsDisplayed()
        compose.runOnIdle { assertEquals(0, selection.start) }
        compose.onNodeWithTag("transcript").performTouchInput { click(bottomCenter) }
        compose.onNodeWithText("选择最后一句").assertDoesNotExist()
        startAt("原文0")
        compose.runOnIdle { back.onBackPressed() }
        compose.onNodeWithText("选择最后一句").assertDoesNotExist()
        compose.runOnIdle { assertTrue(chosen.isEmpty()) }
        startAt("原文0")
        compose.onNodeWithText("原文1").performTouchInput { click() }
        compose.onNodeWithText("选择最后一句").assertDoesNotExist()
        startAt("原文1")
        compose.onNodeWithText("原文1").performClick()
        startAt("原文1")
        compose.onNodeWithText("原文0").performClick()
        compose.runOnIdle { assertEquals(listOf(0 to 1, 1 to 1, 0 to 1), chosen) }
    }
}
