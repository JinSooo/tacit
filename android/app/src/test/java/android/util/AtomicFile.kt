package android.util

import java.io.File
import java.io.FileOutputStream

/** JVM substitute for Android's file API. Audio store tests use real files and AES. */
class AtomicFile(private val base: File) {
    private val staged = File(base.path + ".new")
    private val backup = File(base.path + ".bak")

    fun startWrite() = staged.outputStream()

    fun finishWrite(stream: FileOutputStream) {
        stream.close()
        check(staged.renameTo(base))
    }

    fun failWrite(stream: FileOutputStream) {
        stream.close()
        staged.delete()
    }

    fun readFully(): ByteArray {
        if (backup.isFile) check(backup.renameTo(base))
        return base.readBytes()
    }
}
