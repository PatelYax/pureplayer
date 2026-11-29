package expo.modules.video.player

import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel

internal object PurePlayerMkvFixer {

  private val SEGMENT_ID = byteArrayOf(0x18.toByte(), 0x53.toByte(), 0x80.toByte(), 0x67.toByte())
  private val SEEKHEAD_ID = byteArrayOf(0x11.toByte(), 0x4d.toByte(), 0x9b.toByte(), 0x74.toByte())
  private val CUES_ID = byteArrayOf(0x1c.toByte(), 0x53.toByte(), 0xbb.toByte(), 0x6b.toByte())
  private val SEEK_ENTRY_ID = byteArrayOf(0x4d.toByte(), 0xbb.toByte())
  private val CUES_SEEK_PATTERN = byteArrayOf(0x53.toByte(), 0xab.toByte(), 0x84.toByte(), 0x1c.toByte(), 0x53.toByte(), 0xbb.toByte(), 0x6b.toByte())

  fun checkSeekable(context: Context, uriString: String): Map<String, Any?> {
    return try {
      val parsed = parseMkvStructure(context, uriString) ?: return mapOf(
        "isSupportedFormat" to false,
        "isSeekable" to true,
        "needsRepair" to false
      )

      val format = if (parsed.isWebm) "webm" else "mkv"

      if (parsed.hasDirectCuesSeek) {
        mapOf(
          "isSupportedFormat" to true,
          "format" to format,
          "isSeekable" to true,
          "needsRepair" to false
        )
      } else if (parsed.cuesAbsoluteOffset != null) {
        val canWrite = testWritable(context, uriString)
        mapOf(
          "isSupportedFormat" to true,
          "format" to format,
          "isSeekable" to false,
          "needsRepair" to true,
          "canReplaceInPlace" to canWrite,
          "cuesOffset" to parsed.cuesAbsoluteOffset
        )
      } else {
        mapOf(
          "isSupportedFormat" to true,
          "format" to format,
          "isSeekable" to false,
          "needsRepair" to false,
          "missingCuesEntirely" to true
        )
      }
    } catch (e: Exception) {
      mapOf(
        "isSupportedFormat" to false,
        "isSeekable" to true,
        "needsRepair" to false,
        "error" to (e.message ?: "Unknown error")
      )
    }
  }

  fun repairMkv(context: Context, uriString: String, replaceInPlace: Boolean): Map<String, Any?> {
    return try {
      val parsed = parseMkvStructure(context, uriString)
        ?: return mapOf("success" to false, "error" to "Not a valid MKV/WebM file")

      if (parsed.hasDirectCuesSeek) {
        return mapOf("success" to true, "fixedUri" to uriString, "alreadySeekable" to true)
      }

      val cuesAbsPos = parsed.cuesAbsoluteOffset
        ?: return mapOf("success" to false, "error" to "No Cues seek index found in file")

      val cuesRelPos = cuesAbsPos - parsed.segmentDataStart
      val posBytes = ByteBuffer.allocate(4).putInt(cuesRelPos.toInt()).array()
      val newEntry = byteArrayOf(
        0x53.toByte(), 0xab.toByte(), 0x84.toByte(),
        0x1c.toByte(), 0x53.toByte(), 0xbb.toByte(), 0x6b.toByte(),
        0x53.toByte(), 0xac.toByte(), 0x84.toByte(),
        posBytes[0], posBytes[1], posBytes[2], posBytes[3]
      )

      val canWrite = testWritable(context, uriString)
      val shouldReplaceInPlace = replaceInPlace && canWrite

      if (shouldReplaceInPlace) {
        // In-place repair: overwrite 14 bytes at target position
        writeInPlace(context, uriString, parsed.targetSeekEntryOffset, newEntry)
        mapOf(
          "success" to true,
          "fixedUri" to uriString,
          "replacedInPlace" to true
        )
      } else {
        // Copy beside with _fixed.mkv
        val fixedUri = copyAndPatch(context, uriString, parsed.targetSeekEntryOffset, newEntry)
        mapOf(
          "success" to true,
          "fixedUri" to fixedUri,
          "replacedInPlace" to false
        )
      }
    } catch (e: Exception) {
      mapOf("success" to false, "error" to (e.message ?: "Failed to repair MKV"))
    }
  }

  private data class ParsedMkv(
    val segmentDataStart: Long,
    val targetSeekEntryOffset: Long,
    val hasDirectCuesSeek: Boolean,
    val cuesAbsoluteOffset: Long?,
    val isWebm: Boolean
  )

  private fun parseMkvStructure(context: Context, uriString: String): ParsedMkv? {
    openReadOnlyChannel(context, uriString).use { channel ->
      val size = channel.size()
      if (size < 128) return null

      val headerBuf = ByteBuffer.allocate(65536.coerceAtMost(size.toInt()))
      channel.position(0)
      channel.read(headerBuf)
      val headerBytes = headerBuf.array()

      val segIdx = indexOf(headerBytes, SEGMENT_ID)
      if (segIdx == -1) return null

      val isWebm = uriString.endsWith(".webm", ignoreCase = true) ||
        indexOf(headerBytes, "webm".toByteArray(Charsets.US_ASCII)) != -1

      val first = headerBytes[segIdx + 4].toInt() and 0xFF
      var mask = 0x80
      var length = 1
      while (mask > 0 && (first and mask) == 0) {
        mask = mask shr 1
        length++
      }
      val segmentDataStart = (segIdx + 4 + length).toLong()

      val seekheadIdx = indexOf(headerBytes, SEEKHEAD_ID, segIdx)
      if (seekheadIdx == -1) return null

      // Parse primary SeekHead element length to restrict search strictly to the primary SeekHead
      val shFirst = headerBytes[seekheadIdx + 4].toInt() and 0xFF
      var shMask = 0x80
      var shVintLen = 1
      while (shMask > 0 && (shFirst and shMask) == 0) {
        shMask = shMask shr 1
        shVintLen++
      }
      var shDataSize = (shFirst and (shMask.inv())).toLong()
      for (i in 1 until shVintLen) {
        shDataSize = (shDataSize shl 8) or (headerBytes[seekheadIdx + 4 + i].toLong() and 0xFF)
      }
      val seekHeadEnd = (seekheadIdx + 4 + shVintLen + shDataSize).toInt().coerceAtMost(headerBytes.size)

      // Check if primary SeekHead already points directly to Cues
      val hasDirectCues = indexOf(headerBytes, CUES_SEEK_PATTERN, seekheadIdx, seekHeadEnd) != -1

      // Find first seek entry in primary SeekHead (0x4D 0xBB)
      val seekEntryIdx = indexOf(headerBytes, SEEK_ENTRY_ID, seekheadIdx, seekHeadEnd)
      if (seekEntryIdx == -1) return null

      // Parse Seek entry length (0x4D 0xBB is 2 bytes, followed by VINT length)
      val seFirst = headerBytes[seekEntryIdx + 2].toInt() and 0xFF
      var seMask = 0x80
      var seVintLen = 1
      while (seMask > 0 && (seFirst and seMask) == 0) {
        seMask = seMask shr 1
        seVintLen++
      }
      // Target offset to patch is where child elements start (after 0x4D 0xBB + VINT length)
      val targetSeekEntryOffset = (seekEntryIdx + 2 + seVintLen).toLong()

      // Find real Cues element in trailer / file (ignoring SeekID references in SeekHeads)
      val cuesAbsPos = findCuesOffset(channel, size)

      return ParsedMkv(
        segmentDataStart = segmentDataStart,
        targetSeekEntryOffset = targetSeekEntryOffset,
        hasDirectCuesSeek = hasDirectCues,
        cuesAbsoluteOffset = cuesAbsPos,
        isWebm = isWebm
      )
    }
  }

  private fun findCuesOffset(channel: FileChannel, size: Long): Long? {
    // 1. Scan trailer (last 4MB) first where Cues are placed
    val scanTailSize = (4 * 1024 * 1024L).coerceAtMost(size).toInt()
    val tailBuf = ByteBuffer.allocate(scanTailSize)
    val tailStart = size - scanTailSize
    channel.position(tailStart)
    channel.read(tailBuf)
    val tailBytes = tailBuf.array()

    var pos = scanTailSize - CUES_ID.size
    while (pos >= 0) {
      val idx = lastIndexOf(tailBytes, CUES_ID, pos)
      if (idx == -1) break
      val absPos = tailStart + idx
      if (isRealCuesElement(channel, absPos, size)) {
        return absPos
      }
      pos = idx - 1
    }

    // 2. Fallback: scan whole file in 2MB chunks
    channel.position(0)
    val chunkBuf = ByteBuffer.allocate(2 * 1024 * 1024)
    var offset = 0L
    while (offset < size) {
      chunkBuf.clear()
      val read = channel.read(chunkBuf)
      if (read <= 0) break
      val chunkBytes = chunkBuf.array()
      var chunkIdx = 0
      while (chunkIdx <= read - CUES_ID.size) {
        val found = indexOf(chunkBytes, CUES_ID, chunkIdx, read)
        if (found == -1) break
        val absPos = offset + found
        if (isRealCuesElement(channel, absPos, size)) {
          return absPos
        }
        chunkIdx = found + 1
      }
      offset += read
      if (offset < size) {
        channel.position(offset - 4)
        offset -= 4
      }
    }
    return null
  }

  private fun isRealCuesElement(channel: FileChannel, pos: Long, size: Long): Boolean {
    if (pos + 12 > size) return false
    // If preceded by 0x53 0xAB, this is a SeekID reference inside a SeekHead, not the Cues element!
    if (pos >= 3) {
      val checkPrev = ByteBuffer.allocate(3)
      channel.position(pos - 3)
      channel.read(checkPrev)
      if (checkPrev.get(0) == 0x53.toByte() && checkPrev.get(1) == 0xAB.toByte()) {
        return false
      }
    }
    // Check EBML size descriptor and verify that the first child is CuePoint (0xBB)
    val checkNext = ByteBuffer.allocate(16)
    channel.position(pos + 4)
    val readCount = channel.read(checkNext)
    if (readCount < 2) return false
    val first = checkNext.get(0).toInt() and 0xFF
    if (first == 0) return false
    var mask = 0x80
    var vintLen = 1
    while (mask > 0 && (first and mask) == 0) {
      mask = mask shr 1
      vintLen++
    }
    if (vintLen > 8 || vintLen >= readCount) return false
    val firstChildByte = checkNext.get(vintLen).toInt() and 0xFF
    return firstChildByte == 0xBB // 0xBB is the Matroska CuePoint element ID
  }

  private fun testWritable(context: Context, uriString: String): Boolean {
    return try {
      val uri = Uri.parse(uriString)
      if (uri.scheme == "file" || uri.scheme == null) {
        val path = uri.path ?: uriString
        val file = File(path)
        file.canWrite()
      } else {
        context.contentResolver.openFileDescriptor(uri, "rw")?.use { true } ?: false
      }
    } catch (_: Exception) {
      false
    }
  }

  private fun writeInPlace(context: Context, uriString: String, offset: Long, data: ByteArray) {
    val uri = Uri.parse(uriString)
    if (uri.scheme == "file" || uri.scheme == null) {
      val file = File(uri.path ?: uriString)
      RandomAccessFile(file, "rw").use { raf ->
        raf.seek(offset)
        raf.write(data)
      }
    } else {
      context.contentResolver.openFileDescriptor(uri, "rw")?.use { pfd ->
        FileOutputStream(pfd.fileDescriptor).channel.use { channel ->
          channel.position(offset)
          channel.write(ByteBuffer.wrap(data))
        }
      } ?: throw IllegalStateException("Could not open file descriptor for writing")
    }
  }

  private fun copyAndPatch(context: Context, uriString: String, patchOffset: Long, patchData: ByteArray): String {
    val srcUri = Uri.parse(uriString)
    val destFile: File

    val isWebm = uriString.endsWith(".webm", ignoreCase = true)
    val ext = if (isWebm) "webm" else "mkv"

    if (srcUri.scheme == "file" || srcUri.scheme == null) {
      val srcFile = File(srcUri.path ?: uriString)
      val parent = srcFile.parentFile ?: context.cacheDir
      val nameWithoutExt = srcFile.nameWithoutExtension
      destFile = File(parent, "${nameWithoutExt}_fixed.$ext")
    } else {
      val cacheDir = context.externalCacheDir ?: context.cacheDir
      destFile = File(cacheDir, "video_fixed_${System.currentTimeMillis()}.$ext")
    }

    openReadOnlyChannel(context, uriString).use { inChannel ->
      FileOutputStream(destFile).channel.use { outChannel ->
        val size = inChannel.size()

        // 1. Copy up to patch
        var copied = 0L
        while (copied < patchOffset) {
          val transferred = inChannel.transferTo(copied, patchOffset - copied, outChannel)
          if (transferred <= 0) break
          copied += transferred
        }

        // 2. Write patch
        outChannel.position(patchOffset)
        outChannel.write(ByteBuffer.wrap(patchData))

        // 3. Copy remainder from (patchOffset + patchData.size) to EOF
        val remStart = patchOffset + patchData.size
        var srcPos = remStart
        while (srcPos < size) {
          val transferred = inChannel.transferTo(srcPos, size - srcPos, outChannel)
          if (transferred <= 0) break
          srcPos += transferred
        }
      }
    }

    return Uri.fromFile(destFile).toString()
  }

  private fun openReadOnlyChannel(context: Context, uriString: String): FileChannel {
    val uri = Uri.parse(uriString)
    return if (uri.scheme == "file" || uri.scheme == null) {
      val file = File(uri.path ?: uriString)
      FileInputStream(file).channel
    } else {
      val pfd = context.contentResolver.openFileDescriptor(uri, "r")
        ?: throw IllegalStateException("Could not open file descriptor for $uriString")
      FileInputStream(pfd.fileDescriptor).channel
    }
  }

  private fun indexOf(source: ByteArray, target: ByteArray, start: Int = 0, limit: Int = source.size): Int {
    if (target.isEmpty() || limit - start < target.size) return -1
    for (i in start..limit - target.size) {
      var match = true
      for (j in target.indices) {
        if (source[i + j] != target[j]) {
          match = false
          break
        }
      }
      if (match) return i
    }
    return -1
  }

  private fun lastIndexOf(source: ByteArray, target: ByteArray, maxIndex: Int = source.size - target.size): Int {
    if (target.isEmpty() || maxIndex < 0 || source.size < target.size) return -1
    val start = maxIndex.coerceAtMost(source.size - target.size)
    for (i in start downTo 0) {
      var match = true
      for (j in target.indices) {
        if (source[i + j] != target[j]) {
          match = false
          break
        }
      }
      if (match) return i
    }
    return -1
  }
}
