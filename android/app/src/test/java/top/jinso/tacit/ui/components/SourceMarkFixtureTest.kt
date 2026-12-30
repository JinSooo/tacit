package top.jinso.tacit.ui.components

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.R
import java.io.File

/** 没有应用图标时画什么，和 Mac 共用 schema/fixtures/source-marks.json。 */
class SourceMarkFixtureTest {
    private val drawables = mapOf(
        "watch-wave" to R.drawable.src_watch_wave,
        "wave" to R.drawable.src_wave, "phone-wave" to R.drawable.src_phone_wave, "pen" to R.drawable.src_pen,
        "fix" to R.drawable.src_fix, "chats-circle" to R.drawable.src_chats_circle, "globe" to R.drawable.src_globe,
        "terminal-window" to R.drawable.src_terminal_window, "app-window" to R.drawable.src_app_window,
        "chat-circle-dots" to R.drawable.src_chat_circle_dots, "device-mobile" to R.drawable.src_device_mobile,
        "asterisk" to R.drawable.src_asterisk, "open-ai-logo" to R.drawable.src_open_ai_logo,
        "code" to R.drawable.src_code, "file-text" to R.drawable.src_file_text,
        "squares-four" to R.drawable.src_squares_four,
    )

    @Test
    fun marksFollowTheSharedFixture() {
        val cases = JSONObject(File("../../schema/fixtures/source-marks.json").readText()).getJSONArray("cases")
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val source = case.getString("source")
            val mark = sourceMark(source)
            assertEquals(source, case.getString("family"), mark.family.name.lowercase().replace('_', '-'))
            assertEquals(source, case.getString("tone"), mark.tone.name.lowercase())
            assertEquals(source, drawables.getValue(case.getString("glyph")), mark.glyph)
        }
    }
}
