package expo.modules.video

import android.net.Uri
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.io.RandomAccessFile
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Lightweight local HTTP Range server for casting downloaded file:// videos
 * to Google Cast receivers on the same LAN.
 */
object PurePlayerLocalCastServer {
  private var serverSocket: ServerSocket? = null
  private val running = AtomicBoolean(false)
  private val executor = Executors.newCachedThreadPool()
  private var servedFile: File? = null

  private fun getLanIp(): String {
    try {
      val interfaces = NetworkInterface.getNetworkInterfaces()
      while (interfaces.hasMoreElements()) {
        val iface = interfaces.nextElement()
        if (!iface.isUp || iface.isLoopback) continue
        val addrs = iface.inetAddresses
        while (addrs.hasMoreElements()) {
          val addr = addrs.nextElement()
          if (addr is Inet4Address && !addr.isLoopbackAddress && addr.isSiteLocalAddress) {
            return addr.hostAddress ?: continue
          }
        }
      }
    } catch (_: Throwable) {}
    return "127.0.0.1"
  }

  private fun contentTypeFor(file: File): String {
    return when (file.extension.lowercase()) {
      "mkv" -> "video/x-matroska"
      "webm" -> "video/webm"
      "mov" -> "video/quicktime"
      "avi" -> "video/x-msvideo"
      else -> "video/mp4"
    }
  }

  @Synchronized
  fun start(fileUriString: String): String {
    stop()
    val path = Uri.parse(fileUriString).path ?: fileUriString.removePrefix("file://")
    val file = File(path)
    if (!file.exists() || !file.isFile) {
      throw IllegalArgumentException("Local video file not found: $path")
    }
    servedFile = file

    val socket = ServerSocket(0)
    serverSocket = socket
    running.set(true)

    executor.execute {
      while (running.get() && !socket.isClosed) {
        try {
          val client = socket.accept()
          executor.execute { handleClient(client, file) }
        } catch (_: Throwable) {
          if (!running.get()) break
        }
      }
    }

    val ip = getLanIp()
    val ext = file.extension.lowercase().ifBlank { "mp4" }
    return "http://$ip:${socket.localPort}/video.$ext"
  }

  @Synchronized
  fun stop() {
    running.set(false)
    servedFile = null
    try {
      serverSocket?.close()
    } catch (_: Throwable) {}
    serverSocket = null
  }

  private fun handleClient(client: Socket, file: File) {
    client.use { sock ->
      try {
        val reader = BufferedReader(InputStreamReader(BufferedInputStream(sock.getInputStream())))
        val requestLine = reader.readLine() ?: return
        val isHead = requestLine.startsWith("HEAD", ignoreCase = true)

        var rangeHeader: String? = null
        while (true) {
          val line = reader.readLine() ?: break
          if (line.isBlank()) break
          if (line.startsWith("Range:", ignoreCase = true)) {
            rangeHeader = line.substringAfter(":").trim()
          }
        }

        val totalLen = file.length()
        val mime = contentTypeFor(file)
        var start = 0L
        var end = totalLen - 1
        var isPartial = false

        if (rangeHeader != null && rangeHeader.startsWith("bytes=", ignoreCase = true)) {
          val spec = rangeHeader.substringAfter("bytes=").trim()
          val parts = spec.split("-")
          val s = parts.getOrNull(0)?.trim()?.toLongOrNull()
          val e = parts.getOrNull(1)?.trim()?.toLongOrNull()
          if (s != null && s >= 0 && s < totalLen) {
            start = s
            end = if (e != null && e >= start && e < totalLen) e else totalLen - 1
            isPartial = true
          }
        }

        val contentLen = (end - start + 1).coerceAtLeast(0L)
        val out = BufferedOutputStream(sock.getOutputStream())
        val headers = StringBuilder().apply {
          append(if (isPartial) "HTTP/1.1 206 Partial Content\r\n" else "HTTP/1.1 200 OK\r\n")
          append("Content-Type: $mime\r\n")
          append("Accept-Ranges: bytes\r\n")
          append("Access-Control-Allow-Origin: *\r\n")
          append("Connection: close\r\n")
          append("Content-Length: $contentLen\r\n")
          if (isPartial) {
            append("Content-Range: bytes $start-$end/$totalLen\r\n")
          }
          append("\r\n")
        }
        out.write(headers.toString().toByteArray(Charsets.US_ASCII))

        if (!isHead && contentLen > 0) {
          RandomAccessFile(file, "r").use { raf ->
            raf.seek(start)
            val buffer = ByteArray(65536)
            var remaining = contentLen
            while (remaining > 0) {
              val toRead = minOf(buffer.size.toLong(), remaining).toInt()
              val read = raf.read(buffer, 0, toRead)
              if (read <= 0) break
              out.write(buffer, 0, read)
              remaining -= read
            }
          }
        }
        out.flush()
      } catch (_: Throwable) {}
    }
  }
}
