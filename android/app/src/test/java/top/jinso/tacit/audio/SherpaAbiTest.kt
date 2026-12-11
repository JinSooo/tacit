package top.jinso.tacit.audio

import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.QnnConfig
import org.junit.Assert.*
import org.junit.Test

class SherpaAbiTest {
    @Test fun senseVoiceLanguageUsesTheFullRecognizerConfigShape() {
        val auto = OfflineRecognizerConfig().apply { modelConfig.senseVoice.language = "auto" }
        val forced = auto.copy(modelConfig = auto.modelConfig.copy(
            senseVoice = auto.modelConfig.senseVoice.copy(language = "zh"),
        ))
        assertEquals("auto", auto.modelConfig.senseVoice.language)
        assertEquals("zh", forced.modelConfig.senseVoice.language)
        assertEquals(auto, forced.copy(modelConfig = forced.modelConfig.copy(
            senseVoice = forced.modelConfig.senseVoice.copy(language = "auto"),
        )))

        // Inspect the API without running the classes' JNI-loading initializers on the JVM.
        fun apiClass(name: String) = Class.forName(
            "com.k2fsa.sherpa.onnx.$name", false, OfflineRecognizerConfig::class.java.classLoader,
        )
        assertEquals(Void.TYPE, apiClass("OfflineRecognizer")
            .getMethod("setConfig", OfflineRecognizerConfig::class.java).returnType)
        assertEquals(Void.TYPE, apiClass("OfflineStream")
            .getMethod("setOption", String::class.java, String::class.java).returnType)
        assertEquals(String::class.java, apiClass("OfflineRecognizerResult").getMethod("getLang").returnType)
    }

    @Test fun officialConfigDefaultsLinkThroughTheCompleteMatchingApi() {
        // The QNN APK's native code reads these fields even for provider=cpu.
        // Replacing only QnnConfig breaks callers of its Kotlin mask constructor.
        val model = OfflineRecognizerConfig().modelConfig
        listOf(model.transducer.qnnConfig, model.paraformer.qnnConfig, model.whisper.qnnConfig,
            model.moonshine.qnnConfig, model.senseVoice.qnnConfig, model.nemo.qnnConfig,
            model.zipformerCtc.qnnConfig).forEach { config ->
            assertFalse(config.htpPerfMode)
            assertEquals("",config.backendLib)
        }
        assertEquals(Boolean::class.javaPrimitiveType,QnnConfig::class.java.getDeclaredField("htpPerfMode").type)
    }
}
