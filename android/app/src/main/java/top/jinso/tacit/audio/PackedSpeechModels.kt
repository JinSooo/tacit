package top.jinso.tacit.audio

import android.content.Context
import android.content.res.AssetManager
import android.content.res.Configuration
import android.content.res.loader.ResourcesLoader
import android.content.res.loader.ResourcesProvider
import android.os.Build
import android.os.ParcelFileDescriptor
import android.system.Os
import androidx.annotation.RequiresApi
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream

/**
 * Only catalogued weights are eligible. Custom imports, the VAD and the QNN driver binary
 * keep their ordinary paths. Sherpa reads the compressed entries through its asset API.
 */
internal object PackedSpeechModels {
    private const val NAME = "offline-weights.zip"
    private const val PREFIX = "tacit-offline/"
    private val entries = SpeechModelCatalog.resources.filter { it.path != "silero_vad.onnx" }
    private val weights = entries.filter { it.path.endsWith(".onnx") }
    private val maintenance = Any()
    private val opening = Any()

    fun packed(dir: File) = File(dir, NAME).isFile
    fun ready(dir: File): Boolean = SpeechModels.required.all { File(dir, it).isFile } ||
        packed(dir) && File(dir, SpeechModels.required[2]).isFile && File(dir, SpeechModels.required[1]).isFile

    private fun copy(input: InputStream, item: SpeechModelResource, output: java.io.OutputStream? = null,
                     active: () -> Boolean = { true }): String {
        val hash = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(128 * 1024)
        var size = 0L
        while (true) {
            check(active())
            val n = input.read(buffer)
            if (n < 0) break
            size += n
            check(size <= item.maxBytes)
            hash.update(buffer, 0, n)
            output?.write(buffer, 0, n)
        }
        val digest = hash.digest().joinToString("") { "%02x".format(it) }
        check(item.accepts(size, digest))
        return digest
    }

    /** Only the maintenance owner writes these siblings. Remove torn copies before space checks. */
    fun clearPartial(dir: File) = synchronized(maintenance) {
        val stages = weights.map { File(dir, it.path + ".new") } + File(dir, "$NAME.new")
        stages.forEach { if (it.isFile) check(it.delete()) }
    }

    /** A stage is never selected by readers. After a crash either all raw files or a
     * complete, fsynced archive is present. A retry also cleans up a partial rollback. */
    fun compact(context: Context, dir: File, active: () -> Boolean): Long = synchronized(maintenance) {
        if (Build.VERSION.SDK_INT < 30 || !active()) return 0L
        val archive = File(dir, NAME)
        val stage = File(dir, "$NAME.new")
        clearPartial(dir)
        val sources = weights.map { File(dir, it.path) }
        val before = sources.sumOf { it.length() } + archive.length()
        if (archive.exists() && sources.none { it.exists() }) return 0L
        val verified = if (!archive.exists()) {
            if (dir.usableSpace < before + 64L * 1024 * 1024 ||
                entries.any { !it.acceptsSize(File(dir, it.path).length()) }) return 0L
            try {
                FileOutputStream(stage).use { file ->
                    ZipOutputStream(file.buffered(128 * 1024)).use { zip ->
                        zip.setLevel(3)
                        for (item in entries) {
                            zip.putNextEntry(ZipEntry("assets/$PREFIX${item.path}"))
                            File(dir, item.path).inputStream().use { copy(it, item, zip, active) }
                            zip.closeEntry()
                        }
                        zip.finish()
                        zip.flush()
                        file.fd.sync()
                    }
                }
                if (stage.length() >= before) return 0L
                val hashes = verify(context, stage, active)
                check(active())
                Os.rename(stage.path, archive.path)
                fsyncDirectory(dir)
                hashes
            } finally { stage.delete() }
        } else verify(context, archive, active)
        // A retry may find a partial restore. Never remove a different model, even an
        // alternate catalogue revision. Keep the expensive checks outside the load lock.
        for (item in entries) {
            val raw = File(dir, item.path)
            if (raw.exists()) check(raw.inputStream().use { copy(it, item, active = active) } == verified[item])
        }
        synchronized(opening) {
            check(active())
            sources.forEach { if (it.exists()) check(it.delete()) }
            fsyncDirectory(dir)
            fsyncDirectory(sources.first().parentFile!!)
        }
        before - archive.length()
    }

    @RequiresApi(30)
    private fun verify(context: Context, file: File, active: () -> Boolean) =
        withAssets(context, file) { assets ->
            entries.associateWith { item ->
                assets.open(PREFIX + item.path, AssetManager.ACCESS_STREAMING).use { copy(it, item, active = active) }
            }
        }

    /** Keep the archive until every original has been checked, synced and published. */
    fun restore(dir: File) = synchronized(maintenance) {
        clearPartial(dir)
        val file = File(dir, NAME)
        if (!file.exists()) return@synchronized
        ZipFile(file).use { zip ->
            for (item in weights) {
                val out = File(dir, item.path)
                val stage = File(dir, "${item.path}.new")
                try {
                    val entry = checkNotNull(zip.getEntry("assets/$PREFIX${item.path}"))
                    if (out.exists()) {
                        val original = zip.getInputStream(entry).use { copy(it, item) }
                        check(out.inputStream().use { copy(it, item) } == original)
                        continue
                    }
                    if (dir.usableSpace < item.maxBytes + 32L * 1024 * 1024) throw AudioFileFormats.SpaceRequired()
                    FileOutputStream(stage).use { stream ->
                        zip.getInputStream(entry).use { copy(it, item, stream) }
                        stream.fd.sync()
                    }
                    stage.inputStream().use { copy(it, item) }
                    Os.rename(stage.path, out.path)
                    fsyncDirectory(out.parentFile!!)
                } finally { stage.delete() }
            }
        }
        synchronized(opening) {
            check(file.delete())
            fsyncDirectory(dir)
        }
    }

    /** Only protect resource acquisition against the short commit above. No capture locks. */
    fun <T> load(context: Context, dir: File, path: String, create: (AssetManager?, String) -> T): T {
        val raw = File(dir, path)
        synchronized(opening) {
            if (raw.isFile || Build.VERSION.SDK_INT < 30 || !packed(dir)) return create(null, raw.path)
            try {
                return withAssets(context, File(dir, NAME)) { create(it, PREFIX + path) }
            } catch (_: Exception) {
                // Some vendor resource loaders can reject a valid archive after an OS update.
                // Release opening before acquiring maintenance, in the same order as compact().
            }
        }
        return synchronized(maintenance) {
            restore(dir)
            create(null, raw.path)
        }
    }

    fun tokens() = PREFIX + SpeechModels.required[1]

    @RequiresApi(30)
    private fun <T> withAssets(context: Context, zip: File, block: (AssetManager) -> T): T {
        // Separate Resources: never add a model archive to the UI's asset search path.
        val resources = context.createConfigurationContext(Configuration()).resources
        check(resources !== context.resources)
        return ParcelFileDescriptor.open(zip, ParcelFileDescriptor.MODE_READ_ONLY).use { fd ->
            ResourcesProvider.loadFromApk(fd).use { provider ->
                val loader = ResourcesLoader().apply { addProvider(provider) }
                try {
                    resources.addLoaders(loader)
                    block(resources.assets)
                } finally {
                    resources.removeLoaders(loader)
                    loader.clearProviders()
                }
            }
        }
    }
}
