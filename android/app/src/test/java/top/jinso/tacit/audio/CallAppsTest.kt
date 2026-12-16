package top.jinso.tacit.audio

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.*
import org.junit.Test
import org.w3c.dom.Element

class CallAppsTest {
    @Test fun oneOptInIncludesVoiceAndMeetingClientsWithoutQueryingEveryLauncherOrRecorder() {
        val xml = DocumentBuilderFactory.newInstance().newDocumentBuilder()
            .parse(File("src/main/AndroidManifest.xml"))
        val queries = xml.getElementsByTagName("queries").item(0) as Element
        assertEquals(0, queries.getElementsByTagName("intent").length)
        val clients = queries.getElementsByTagName("package")
        val visible = (0 until clients.length).map { (clients.item(it) as Element).getAttribute("android:name") }
        val iconOnly = setOf("com.anthropic.claude", "com.openai.chatgpt")
        assertEquals(CallApps.supported, visible.toSet() - iconOnly)
        assertEquals(visible.size, visible.distinct().size)
        assertTrue(visible.containsAll(listOf("com.alibaba.android.rimet", "com.tencent.mm", "com.tencent.wemeet.app",
            "com.tencent.wework", "com.tencent.mobileqq", "com.ss.android.lark", "com.microsoft.teams",
            "us.zoom.videomeetings")))
        for (other in listOf("com.android.phone", "com.android.soundrecorder", "com.google.android.dialer",
            "com.android.dialer", "com.android.contacts", "com.android.chrome", "com.openai.chatgpt")) {
            assertFalse(other in CallApps.supported)
        }
    }
}
