package top.jinso.tacit.ui

import java.io.Closeable
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.SocketException
import kotlin.concurrent.thread

/** One request per connection, bound only to the device's loopback interface. */
internal class LoopbackServer(
    port: Int = 0,
    respond: (path: String, body: String, output: OutputStream) -> Unit,
) : Closeable {
    private val socket = ServerSocket().apply {
        reuseAddress = true
        bind(InetSocketAddress("127.0.0.1", port))
    }
    val port = socket.localPort
    val origin = "http://127.0.0.1:${this.port}"
    private var failure: Throwable? = null
    private val worker = thread(isDaemon = true, name = "test-loopback") {
        try {
            while (!socket.isClosed) {
                val client = try { socket.accept() } catch (error: SocketException) {
                    if (socket.isClosed) break else throw error
                }
                client.use {
                    it.soTimeout = 5_000
                    val input = it.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                    val path = input.readLine().split(" ")[1]
                    var size = 0
                    while (true) {
                        val header = input.readLine()
                        if (header.isEmpty()) break
                        if (header.startsWith("Content-Length:", ignoreCase = true)) {
                            size = header.substringAfter(':').trim().toInt()
                        }
                    }
                    // Device protocol requests are ASCII envelopes.
                    val body = CharArray(size)
                    var read = 0
                    while (read < size) read += input.read(body, read, size - read).also { check(it > 0) }
                    respond(path, String(body), it.getOutputStream())
                }
            }
        } catch (error: Throwable) {
            failure = error
            socket.close()
        }
    }

    override fun close() {
        socket.close()
        worker.join(6_000)
        check(!worker.isAlive)
        failure?.let { throw it }
    }
}

internal fun OutputStream.reply(bytes: ByteArray, count: Int = bytes.size) {
    write("HTTP/1.1 200 OK\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
    write(bytes, 0, count)
    flush()
}
