package top.jinso.tacit.ui

import android.content.ClipData
import android.content.ClipDescription
import android.content.ContextWrapper
import android.content.Intent
import android.os.Build
import android.os.Parcel
import android.os.Parcelable
import androidx.core.content.IntentCompat
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.TranscriptLine

/** Exercise Android's parcel format without changing the clipboard or opening a share target. */
class ConversationExportTest {
    private fun <T : Parcelable> roundTrip(value: T, creator: Parcelable.Creator<T>): T {
        val parcel = Parcel.obtain()
        return try {
            value.writeToParcel(parcel, 0)
            parcel.setDataPosition(0)
            creator.createFromParcel(parcel)
        } finally {
            parcel.recycle()
        }
    }

    @Test fun longCopyAndReadableShareKeepTheirSeparateScopes() {
        val context = object : ContextWrapper(InstrumentationRegistry.getInstrumentation().targetContext) {
            var chooser: Intent? = null
            override fun startActivity(intent: Intent) { chooser = roundTrip(intent, Intent.CREATOR) }
        }
        val lines = List(1801) { if (it == 1618) "🧭临时证\n北门" else "第 $it 段。" }
        val paragraphs = lines.map { ConversationParagraph(TranscriptLine("我", it), emptyList()) }
        val words = lines.joinToString("\n\n") { "我\n$it" }
        val full = conversationShareText("路线", "09:45", "摘要", listOf("先取证"), paragraphs) { it }
        val clip = roundTrip(recordTextClip(context, full, sensitive = true), ClipData.CREATOR)
        assertEquals(1, clip.itemCount)
        assertEquals("路线\n\n09:45\n\n摘要\n\n• 先取证\n\n$words", clip.getItemAt(0).text.toString())
        if (Build.VERSION.SDK_INT >= 33) {
            assertEquals(true, clip.description.extras?.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE))
        }

        val preview = requireNotNull(conversationPreview("摘要", paragraphs) { it })
        for ((whole, expected) in listOf(false to "摘要", true to words)) {
            context.chooser = null
            assertTrue(shareRecordText(context, preview.text(whole)))
            val chooser = requireNotNull(context.chooser)
            assertEquals(Intent.ACTION_CHOOSER, chooser.action)
            val send = requireNotNull(IntentCompat.getParcelableExtra(chooser, Intent.EXTRA_INTENT, Intent::class.java))
            assertEquals(Intent.ACTION_SEND, send.action)
            assertEquals("text/plain", send.type)
            assertEquals(expected, send.getStringExtra(Intent.EXTRA_TEXT))
        }
    }
}
