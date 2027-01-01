package top.jinso.tacit.media

import android.app.ActivityManager
import android.content.Context
import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import com.googlecode.tesseract.android.TessBaseAPI
import top.jinso.tacit.audio.relistenMemoryAvailable
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption

internal fun sampleIntervalMs(durationMs: Long): Long =
    if (durationMs <= 10_000) 1000 else maxOf(2000, (durationMs - 1) / 600 + 1)

/** Tesseract needs a directory. Only the verified public language models are materialized. */
private fun languageDirectory(context: Context): File {
    val root = File(context.cacheDir, "media-ocr-88169441")
    val dir = File(root, "tessdata")
    check(dir.isDirectory || dir.mkdirs())
    for (lang in listOf("chi_sim", "chi_tra", "eng")) {
        val name = "$lang.traineddata"
        val model = File(dir, name)
        if (model.isFile && model.length() > 0) continue
        val staging = File.createTempFile("model", ".part", dir)
        try {
            context.assets.open("tessdata/$name").use { input ->
                staging.outputStream().use { out -> input.copyTo(out); out.fd.sync() }
            }
            Files.move(staging.toPath(), model.toPath(), StandardCopyOption.ATOMIC_MOVE)
        } finally { staging.delete() }
    }
    return root
}

internal class FrameText {
    private val seen = mutableMapOf<String, MutableList<Long>>()
    private var size = 0
    private val rows = mutableListOf<MediaCue>()
    val cues: List<MediaCue> get() = rows.map { cue ->
        // Snapshot only when a frame needs more than the original timestamp.
        val repeated = cue.lineTimesMs.takeIf { lines -> lines.any { it.size > 1 } }
        cue.copy(lineTimesMs = repeated?.map { it.toList() }.orEmpty())
    }

    fun append(ms: Long, text: String, movie: Boolean) {
        // Keep the raw fields in memory until MediaLibrary can redact across frames.
        val observations = mutableListOf<List<Long>>()
        val fresh = if (!movie) text.trim() else text.lineSequence().map { it.trim() }.filter { line ->
            if (line.isEmpty()) return@filter false
            val times = seen.getOrPut(line.filterNot(Char::isWhitespace)) { mutableListOf() }
            val first = times.isEmpty()
            if (first) observations.add(times)
            if (times.lastOrNull() != ms) times.add(ms)
            first
        }.joinToString("\n")
        if (fresh.isEmpty()) return
        check(fresh.length <= 200_000 - size)
        size += fresh.length
        rows += MediaCue(CueKind.OCR, ms, fresh, lineTimesMs = observations)
    }
}

internal class MediaOcr(context: Context) : java.io.Closeable {
    private val engine = TessBaseAPI()
    init {
        try {
            check(engine.init(languageDirectory(context).absolutePath, "chi_sim+chi_tra+eng"))
            engine.pageSegMode = TessBaseAPI.PageSegMode.PSM_SPARSE_TEXT
        } catch (error: Throwable) {
            engine.recycle()
            throw error
        }
    }
    fun read(image: Bitmap): String {
        try {
            engine.setImage(image)
            return engine.getUTF8Text().orEmpty()
        } finally { engine.clear() }
    }
    override fun close() = engine.recycle()
}

internal fun recognizeFrames(
    context: Context, item: MediaItem, bytes: MediaBytes, duration: Long?, checkActive: () -> Unit,
): MediaAnalysis {
    val output = FrameText()
    var length = duration
    val memory = context.getSystemService(ActivityManager::class.java)
    fun permit() {
        checkActive()
        val info = ActivityManager.MemoryInfo().also(memory::getMemoryInfo)
        if (!relistenMemoryAvailable(info.lowMemory, info.availMem)) throw MediaMemoryLow()
    }
    try {
        permit()
        MediaOcr(context).use { recognizer ->
            fun scan(image: Bitmap, time: Long) {
                try {
                    output.append(time, recognizer.read(image), item.kind == MediaKind.VIDEO)
                } finally { image.recycle() }
            }
            if (item.kind == MediaKind.IMAGE) {
                scan(bytes.decodeImage(2048), 0)
            } else {
                val movie = MediaMetadataRetriever()
                try {
                    movie.setDataSource(ImportedDataSource(bytes))
                    val end = length ?: checkNotNull(movie.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull())
                    require(end in 1..Long.MAX_VALUE / 1000)
                    length = end
                    val width = checkNotNull(movie.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull())
                    val height = checkNotNull(movie.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull())
                    require(width > 0 && height > 0)
                    val scale = minOf(1.0, 1536.0 / maxOf(width, height))
                    for (ms in 0L until end step sampleIntervalMs(end)) {
                        permit()
                        val image = movie.getScaledFrameAtTime(ms * 1000, MediaMetadataRetriever.OPTION_CLOSEST,
                            maxOf(1, (width * scale).toInt()), maxOf(1, (height * scale).toInt()))
                        scan(checkNotNull(image), ms)
                    }
                } finally { movie.release() }
            }
        }
        return MediaAnalysis(length, output.cues)
    } catch (_: MediaMemoryLow) {
        return MediaAnalysis(length, output.cues, MediaFailure.MEMORY)
    } catch (_: Exception) {
        return MediaAnalysis(length, output.cues, MediaFailure.DECODE)
    } catch (_: LinkageError) {
        return MediaAnalysis(length, output.cues, MediaFailure.DECODE)
    }
}
