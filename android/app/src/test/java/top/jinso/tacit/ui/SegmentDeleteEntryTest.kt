package top.jinso.tacit.ui

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SegmentDeleteEntryTest {
    @Test fun releaseSourcesHaveNoSegmentDeleteActionOrRoute() {
        val main = File("src/main")
        val editor = main.resolve("java/top/jinso/tacit/ui/ConversationLineEditor.kt").readText()
        assertTrue(editor.contains("conversation_change_speaker"))
        for (dir in listOf(main, File("src/release"))) {
            for (file in dir.walkTopDown().filter { it.extension in setOf("kt", "xml", "java") }) {
                val source = file.readText()
                for (entry in listOf("SegmentDeleteSheet", "SegmentDeleteHost", "audio.cut.preview", "audio.cut.commit",
                    "永久删除这", "删除这段原文", "请在有管理权限的电脑上删除")) {
                    assertFalse("${file.path} exposes $entry", source.contains(entry))
                }
            }
        }
    }
}
