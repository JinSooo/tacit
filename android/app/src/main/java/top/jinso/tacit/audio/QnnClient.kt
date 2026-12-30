package top.jinso.tacit.audio

import android.content.*
import android.os.*
import android.system.OsConstants
import java.io.File
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

internal class QnnRequestInterrupted : IOException("加速执行中断，将改用普通转写")

/** Called only by the serialized audio worker; Binder callbacks never wait on that worker. */
internal class QnnClient(context: Context, private val models: File, private val precise: Boolean = false) : AutoCloseable {
    private val context = context.applicationContext
    private val connected = CountDownLatch(1)
    @Volatile private var remote: Messenger? = null
    @Volatile private var pending: CountDownLatch? = null
    @Volatile private var result: Bundle? = null
    @Volatile private var dead = false
    var ready = false; private set
    private val callbackThread = HandlerThread("tacit-qnn-result").apply { start() }
    private val replies = Messenger(Handler(callbackThread.looper) { message -> result = message.data; pending?.countDown(); true })
    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) { remote = Messenger(binder); connected.countDown() }
        override fun onServiceDisconnected(name: ComponentName) { failed() }
        override fun onBindingDied(name: ComponentName) { failed() }
        override fun onNullBinding(name: ComponentName) { failed() }
    }
    private var bound = false
    private fun failed() { dead = true; ready = false; connected.countDown(); pending?.countDown() }
    fun validate() {
        check(Looper.myLooper() != Looper.getMainLooper()) { "请在后台准备语音模型" }
        if (!bound) {
            bound = context.bindService(Intent(context, if (precise) PreciseService::class.java else QnnService::class.java), connection, Context.BIND_AUTO_CREATE)
            check(bound) { "无法启动本地加速服务" }
        }
        check(connected.await(20,TimeUnit.SECONDS) && !dead && remote != null) { "加速服务未就绪" }
        check(request(QnnService.LOAD, Bundle().apply { putString("model", models.path) }).getBoolean("ready")) { "加速模型尚未加载" }
        ready = true
    }
    fun transcribe(pcm: FloatArray, prompt: String = ""): String = recognize(pcm, prompt).text

    fun recognize(pcm: FloatArray, prompt: String = ""): SpeechRecognition {
        check(ready && !dead)
        require(pcm.size in 1..QnnPolicy.maxSamples)
        val memory = SharedMemory.create("tacit-speech", pcm.size * 4)
        try {
            val buffer = memory.mapReadWrite()
            try { buffer.order(java.nio.ByteOrder.nativeOrder()).asFloatBuffer().put(pcm) }
            finally { SharedMemory.unmap(buffer) }
            check(memory.setProtect(OsConstants.PROT_READ))
            val reply = request(QnnService.DECODE, Bundle().apply {
                putParcelable("pcm", memory)
                putInt("count", pcm.size)
                if (precise) putString("prompt", prompt)
            })
            return SpeechRecognition(reply.getString("text").orEmpty(), reply.getString("language"))
        } finally { memory.close() }
    }
    @Synchronized private fun request(kind: Int, data: Bundle): Bundle {
        if (dead) throw QnnRequestInterrupted()
        val wait = CountDownLatch(1); result = null; pending = wait
        try {
            requireNotNull(remote).send(Message.obtain(null,kind).apply { this.data = data;replyTo = replies })
            if (!wait.await(180,TimeUnit.SECONDS) || dead) { failed();throw QnnRequestInterrupted() }
            val value = result ?: throw IOException("加速服务没有返回结果")
            value.getString("error")?.let { throw IOException(it) }
            return value
        } finally { pending = null }
    }
    override fun close() {
        failed()
        if (bound) { runCatching { context.unbindService(connection) };bound = false }
        callbackThread.quitSafely()
    }
}

// These diagnostic events also let device tests distinguish real acceleration from fallback.
internal const val QNN_UNAVAILABLE = "加速不可用，使用 CPU"
internal const val QNN_INTERRUPTED = "加速中断，使用 CPU"

internal class AcceleratedSpeechEngine(private val cpu: LocalSpeechEngine, private val context: Context,
    private val models: File?, private val changed: (String) -> Unit) : SpeechEngine, AutoCloseable {
    private var qnn: QnnClient? = null
    private var qnnAvailable = models != null && QnnCatalog.supported()
    init {
        changed(if (qnnAvailable) "NPU 模型已就绪，等待转写" else "使用 CPU")
    }
    private fun qnnForTranscription(): QnnClient? {
        qnn?.let { return it }
        if (!qnnAvailable) return null
        val candidate = QnnClient(context, checkNotNull(models))
        try {
            candidate.validate()
        } catch (error: Exception) {
            disableQnn(candidate, "validate", error, QNN_UNAVAILABLE)
            pauseAfterQnnInterruption(error)
            return null
        } catch (error: LinkageError) {
            disableQnn(candidate, "validate", error, QNN_UNAVAILABLE)
            return null
        }
        qnn = candidate
        changed("NPU 加速已启用")
        return candidate
    }
    override fun segments(pcm: FloatArray) = cpu.segments(pcm)
    override fun detector() = cpu.detector()
    override fun embedding(samples: FloatArray) = cpu.embedding(samples)
    override fun quietReplies(samples: FloatArray, occupied: List<IntRange>) = cpu.quietReplies(samples, occupied)
    override fun transcribe(samples: FloatArray): String =
        transcribe({ SpeechRecognition(cpu.transcribe(samples)) }) { active ->
            SpeechRecognition(QnnPolicy.transcribe(samples, active::transcribe))
        }.text

    override fun recognize(samples: FloatArray): SpeechRecognition =
        transcribe({ cpu.recognize(samples) }) { active ->
            val languages = mutableSetOf<String?>()
            val text = QnnPolicy.transcribe(samples) { chunk ->
                val result = active.recognize(chunk)
                if (result.text.isNotBlank()) languages += result.language
                result.text
            }
            SpeechRecognition(text, languages.singleOrNull())
        }

    private fun transcribe(cpuFallback: () -> SpeechRecognition,
        decode: (QnnClient) -> SpeechRecognition): SpeechRecognition {
        val active = qnnForTranscription() ?: return cpuFallback()
        return try { decode(active) }
        catch (error: Exception) {
            disableQnn(active, "decode", error, QNN_INTERRUPTED)
            pauseAfterQnnInterruption(error)
            cpuFallback()
        }
    }
    private fun pauseAfterQnnInterruption(error: Exception) {
        if (error is QnnRequestInterrupted || error is DeadObjectException || error is InterruptedException) {
            throw AudioProcessingUnavailable(error)
        }
    }
    override fun finishAnalysis() = cpu.finishAnalysis()
    override fun finishTranscription() {
        qnn?.close()
        qnn = null
        cpu.finishTranscription()
    }
    /** Error class only: messages can carry paths, and nothing from a recording may reach logcat. */
    private fun disableQnn(client: QnnClient, stage: String, error: Throwable, status: String) {
        android.util.Log.w("TacitQnn", "NPU $stage failed: ${error.javaClass.simpleName}; using CPU")
        client.close()
        qnn = null
        qnnAvailable = false
        changed(status)
    }
    override fun close() { finishAnalysis(); finishTranscription() }
}
