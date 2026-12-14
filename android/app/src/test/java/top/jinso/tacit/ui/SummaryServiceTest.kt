package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.summary.SummaryModel
import top.jinso.tacit.summary.openAIPresets

class SummaryServiceTest {
    private fun service(id: String) = openAIPresets.single { it.id == id }

    @Test fun searchFindsTheProviderByAliasOrRecommendedModelAcrossLanguages() {
        for ((name, id) in listOf(" 千问 " to "dashscope", "doubao" to "ark", "月之暗面" to "kimi",
            "OPENROUTER" to "openrouter", "GLM" to "bigmodel")) {
            assertTrue(name, service(id).searchResult(name, null, null) != null)
        }
        val preset = service("deepseek")
        val alternate = preset.recommended().last()
        assertNotEquals(preset.defaultModel("minute"), alternate)
        assertEquals(alternate, preset.searchResult(alternate, null, null)?.model)
        val editing = SummaryDraft.select(preset, null).copy(model = "studio-latest")
        assertEquals(alternate, preset.searchResult(alternate, editing, null)?.model)
        assertEquals(editing, preset.searchResult("DeepSeek", editing, null))
        assertNull(preset.searchResult("nonexistent", null, null))
    }

    @Test fun newServiceGetsItsDefaultAndReturningRestoresAnExactComputerCopy() {
        val saved = SummaryModel("https://api.deepseek.com/chat/completions/", "example-custom", "synthetic", "low")
        val next = service("kimi")
        assertEquals(SummaryModel(next.base, next.defaultModel("minute"), ""),
            SummaryDraft.select(next, saved).resolve(saved, ""))
        val original = SummaryDraft.select(service("deepseek"), saved)
        assertEquals(saved, original.resolve(saved, ""))
        val changed = original.copy(model = "new").resolve(saved, "")
        assertEquals(saved.key, changed.key)
        assertNull(changed.reasoningEffort)
    }

    @Test fun savedCredentialsBelongToOneGatewayPathAndWorkspaceOnly() {
        val saved = SummaryModel("https://gateway.example/team-a/v1", "model", "synthetic", "low")
        val draft = SummaryDraft.select(null, saved)
        for (replacement in listOf("https://gateway.example/team-b/v1", "https://gateway.example/team-A/v1",
            "https://gateway.example/team-a/v1?k=a", "https://gateway.example:8443/team-a/v1",
            "https://another.example/team-a/v1", "https://user@gateway.example/team-a/v1")) {
            val target = draft.copy(address = replacement).resolve(saved, "")
            assertEquals("", target.key)
            assertNull(target.reasoningEffort)
        }
        assertTrue(sameSummaryService(saved.base, "https://GATEWAY.example:443/team-a/v1/chat/completions/"))
        val ali = service("dashscope")
        val workspace = saved.copy(base = ali.address("museum"))
        val copied = SummaryDraft.select(ali, workspace)
        assertEquals(workspace, copied.resolve(workspace, ""))
        assertEquals("", copied.copy(workspace = "orchard").resolve(workspace, "").key)
        assertEquals("", copied.copy(workspace = "").resolve(workspace, "").key)
    }

    @Test fun customTranscriptionBasesKeepTheirOwnPathsEvenIfTheyEndInChatCompletions() {
        val base = "https://gateway.example/studio"
        assertTrue(sameServiceAddress(base, "https://GATEWAY.example:443/studio/"))
        assertFalse(sameServiceAddress(base, "https://gateway.example/other"))
        assertFalse(sameServiceAddress(base, base + "/chat/completions"))
        assertFalse(sameServiceAddress(base, base + "?route=other"))
        assertFalse(sameServiceAddress("", ""))
    }
}
