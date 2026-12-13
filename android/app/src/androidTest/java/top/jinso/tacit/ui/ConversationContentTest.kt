package top.jinso.tacit.ui

import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sync.uploadBatch
import top.jinso.tacit.sources.Sources
import java.io.File
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class ConversationContentTest {
    /** Review 2026-12-12 round 2 item 7: a recording opened from a summary point lost the original speaker's name. */
    @Test fun aRecordingReachedFromASummaryPointKeepsTheOriginalSpeakersNameForRestore() = isolated { vault ->
        val opened = transcript(vault, "[10:10:01] 我：Fold the card.\n[10:10:04] 对方 1：Bring the blue paper.")
        val cited = transcript(vault, "[10:20:01] 我：Hang the kite.\n[10:20:04] 对方 1：Use the long string.")
        vault.setParticipantAlias(cited, cited, 1, null, "小海", emptySet())
        val change = vault.correctConversationSpeaker(cited,
            TranscriptLineCorrection(cited, 1, "Use the long string.", "对方 1"), "我")
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        val ids = listOf(opened, cited)
        val summary = ConversationSummary("summary-${UUID.randomUUID()}", ids, 0, 1, "Kites", "Kites and cards.",
            listOf("Use the long string."), listOf(listOf(ConversationPointSource(cited, change, 1))),
            aliasRevisions = vault.summaryAliasRevisions(ids))
        check(vault.saveOwnSummary(summary, requireNotNull(vault.summaryInputRevisions(ids))))

        val content = loadConversationContent(vault, listOf(requireNotNull(vault.get(opened))), 0)
        val reached = requireNotNull(content.sourceTranscripts[cited])
        assertEquals(change, reached.revision.id)
        assertEquals(mapOf(1 to "对方 1"), content.speakerOriginals[cited])
        assertEquals("小海", reached.aliases["1"]?.name)
    }

    @Test fun cutRequiresRegistrationOnThisHubAndDevice() = isolated { vault ->
        fun pair(hub: String, device: String) = vault.pairSyncConnection(JSONObject().put("hub", hub).put("device", device))
        val destination = SyncDestination("fixture-hub", "android-abcdefgh")
        pair(destination.hub, destination.device)
        val root = transcript(vault, "[10:10:01] 我：折纸船。")
        val other = transcript(vault, "[10:10:04] 我：画风筝。")
        val records = listOf(root, other).map { requireNotNull(vault.get(it)) }
        fun eligible() = loadConversationContent(vault, records, vault.changes.value).cutRoots
        vault.applyReceipt(destination, vault.uploadBatch(destination).map { it.first }, emptyMap())
        assertEquals(emptySet<String>(), eligible())
        vault.registeredCut(destination, root, "fixture-manifest")
        assertEquals(setOf(root), eligible())
        vault.saveSyncConnection(null)
        assertEquals(emptySet<String>(), eligible())
        pair(destination.hub, "android-bcdefghi")
        assertEquals(emptySet<String>(), eligible())
        vault.saveSyncConnection(null)
        pair("another-hub", destination.device)
        assertEquals(emptySet<String>(), eligible())
    }

    private fun transcript(vault: Vault, body: String) = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", body,
        sourceRef = "audio:content-${UUID.randomUUID()}", method = "asr")))

    private fun isolated(test: (Vault) -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "conversation-content-${UUID.randomUUID()}"
        val root = File(base.noBackupFilesDir, name)
        val prefNames = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = root.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(prefNames::add), mode)
        }
        val vault = Vault(context, Preferences(context).apply { setEnabled(Sources.AUDIO, true) })
        try {
            test(vault)
        } finally {
            vault.close()
            root.deleteRecursively()
            prefNames.forEach(base::deleteSharedPreferences)
        }
    }
}
