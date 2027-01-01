package top.jinso.tacit.media

import android.app.ActivityManager
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.DetectedSpeech
import top.jinso.tacit.audio.LocalSpeechEngine
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.StreamingSpeech
import top.jinso.tacit.audio.relistenMemoryAvailable
import kotlin.math.abs

/** Never open the normal transcription pipeline here. Imported voices don't train speakers,
 * inherit a cloud setting, or create phone conversations. */
internal fun analyzeMedia(
    app: TacitApp, item: MediaItem, open: () -> MediaBytes, checkActive: () -> Unit,
): MediaAnalysis {
    val audio = if (item.kind == MediaKind.IMAGE) MediaAnalysis() else try {
        open().use { transcribeMedia(app, item, it, checkActive) }
    } catch (_: Exception) {
        MediaAnalysis(failure = MediaFailure.DECODE)
    }
    if (item.kind == MediaKind.AUDIO) return audio
    checkActive()
    // The system extractor releases its data source. Give the frame decoder a fresh handle.
    val visual = try {
        open().use { bytes ->
            recognizeFrames(app, item, bytes, audio.durationMs) {
                checkActive()
                while (AudioRuntime.get(app).recordingProcessorBusy) {
                    Thread.sleep(250)
                    checkActive()
                }
            }
        }
    } catch (_: OutOfMemoryError) {
        MediaAnalysis(failure = MediaFailure.MEMORY)
    } catch (_: Exception) {
        MediaAnalysis(failure = MediaFailure.DECODE)
    }
    return combineMediaAnalysis(audio, visual)
}

internal fun combineMediaAnalysis(audio: MediaAnalysis, visual: MediaAnalysis) =
    MediaAnalysis(visual.durationMs ?: audio.durationMs,
        audio.cues + visual.cues, audio.failure ?: visual.failure,
        failedTracks = buildSet {
            if (audio.failure != null) add(CueKind.SPEECH)
            if (visual.failure != null) add(CueKind.OCR)
        })

private fun transcribeMedia(
    app: TacitApp, item: MediaItem, source: MediaBytes, checkActive: () -> Unit,
): MediaAnalysis {
    val extractor = MediaExtractor()
    try {
        extractor.setDataSource(ImportedDataSource(source))
        val tracks = List(extractor.trackCount) { extractor.getTrackFormat(it) }
        val duration = tracks.filter { it.containsKey(MediaFormat.KEY_DURATION) }
            .maxOfOrNull { it.getLong(MediaFormat.KEY_DURATION) / 1000 }?.takeIf { it > 0 }
        val audio = tracks.indexOfFirst { it.getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true }
        if (audio < 0) {
            check(item.kind == MediaKind.VIDEO && tracks.any { it.getString(MediaFormat.KEY_MIME)?.startsWith("video/") == true })
            return MediaAnalysis(duration)
        }
        val runtime = AudioRuntime.get(app)
        val model = runtime.models.current() ?: return MediaAnalysis(duration, failure = MediaFailure.MODEL)
        val memory = app.getSystemService(ActivityManager::class.java)
        fun permit() {
            checkActive()
            while (runtime.recordingProcessorBusy) {
                Thread.sleep(250)
                checkActive()
            }
            val info = ActivityManager.MemoryInfo().also(memory::getMemoryInfo)
            if (!relistenMemoryAvailable(info.lowMemory, info.availMem)) throw MediaMemoryLow()
        }
        val cues = mutableListOf<MediaCue>()
        try {
            permit()
            extractor.selectTrack(audio)
            LocalSpeechEngine(app, model).use { engine ->
                var originUs = 0L
                var samples = 0L
                var stream: StreamingSpeech? = null
                fun speech(span: DetectedSpeech) {
                    permit()
                    val text = engine.recognize(span.samples).text.trim()
                    if (text.isNotEmpty()) {
                        fun time(at: Long) = (originUs / 1000 + at * 1000 / SAMPLE_RATE).coerceAtLeast(0)
                        cues += MediaCue(CueKind.SPEECH, time(span.start), text, time(span.start + span.samples.size))
                    }
                }
                try {
                    decodeAudio(extractor, tracks[audio], checkActive) { ptsUs, pcm ->
                        // A video may start with silence or contain discontinuous edits.
                        if (stream == null || abs(ptsUs - originUs - samples * 1_000_000 / SAMPLE_RATE) > 125_000) {
                            stream?.finish(::speech)
                            stream?.close()
                            originUs = ptsUs
                            samples = 0
                            stream = StreamingSpeech(engine.detector())
                        }
                        stream!!.accept(pcm, 0, pcm.size, ::speech)
                        samples += pcm.size
                    }
                    stream?.finish(::speech)
                } finally { stream?.close() }
            }
        } catch (_: MediaMemoryLow) {
            return MediaAnalysis(duration, failure = MediaFailure.MEMORY)
        }
        return MediaAnalysis(duration, cues)
    } finally { extractor.release() }
}

internal class MediaMemoryLow : Exception()

private fun decodeAudio(
    extractor: MediaExtractor, format: MediaFormat, checkActive: () -> Unit, consume: (Long, FloatArray) -> Unit,
) {
    val codec = MediaCodec.createDecoderByType(checkNotNull(format.getString(MediaFormat.KEY_MIME)))
    try {
        codec.configure(format, null, null, 0)
        codec.start()
        val info = MediaCodec.BufferInfo()
        var eof = false
        var pcm: MediaPcm? = null
        var idle = 0
        while (true) {
            checkActive()
            if (!eof) {
                val slot = codec.dequeueInputBuffer(10_000)
                if (slot >= 0) {
                    val input = checkNotNull(codec.getInputBuffer(slot)).apply { clear() }
                    val size = extractor.readSampleData(input, 0)
                    if (size == -1) {
                        codec.queueInputBuffer(slot, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                        eof = true
                    } else {
                        codec.queueInputBuffer(slot, 0, size, extractor.sampleTime, 0)
                        extractor.advance()
                    }
                    idle = 0
                }
            }
            val slot = codec.dequeueOutputBuffer(info, 10_000)
            if (slot == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) pcm = null
            if (slot < 0) {
                check(++idle < 1000)
                continue
            }
            idle = 0
            val floats = try {
                if (info.size == 0 || info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) null
                else {
                    val converter = pcm ?: codec.outputFormat.toMediaPcm().also { pcm = it }
                    val output = checkNotNull(codec.getOutputBuffer(slot))
                    output.position(info.offset).limit(info.offset + info.size)
                    converter.convert(output)
                }
            } finally { codec.releaseOutputBuffer(slot, false) }
            if (floats != null) {
                try { consume(info.presentationTimeUs, floats) } finally { floats.fill(0f) }
            }
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
        }
    } finally { codec.release() }
}

private fun MediaFormat.toMediaPcm(): MediaPcm {
    val encoding = if (containsKey(MediaFormat.KEY_PCM_ENCODING)) getInteger(MediaFormat.KEY_PCM_ENCODING)
        else AudioFormat.ENCODING_PCM_16BIT
    require(encoding == AudioFormat.ENCODING_PCM_16BIT || encoding == AudioFormat.ENCODING_PCM_FLOAT)
    return MediaPcm(getInteger(MediaFormat.KEY_SAMPLE_RATE), getInteger(MediaFormat.KEY_CHANNEL_COUNT),
        encoding == AudioFormat.ENCODING_PCM_FLOAT)
}
