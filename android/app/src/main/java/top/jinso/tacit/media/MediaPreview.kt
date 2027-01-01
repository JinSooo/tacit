package top.jinso.tacit.media

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.MediaDataSource
import androidx.exifinterface.media.ExifInterface
import java.io.IOException

internal class ImportedDataSource(private val bytes: MediaBytes) : MediaDataSource() {
    override fun getSize() = bytes.size
    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int = try {
        bytes.readAt(position, buffer, offset, size)
    } catch (failure: Exception) { throw IOException(failure) }
    override fun close() = bytes.close()
}

internal fun MediaBytes.decodeImage(longEdge: Int): Bitmap {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeStream(stream(), null, bounds)
    require(bounds.outWidth > 0 && bounds.outHeight > 0)
    val edge = maxOf(bounds.outWidth, bounds.outHeight)
    val options = BitmapFactory.Options().apply {
        inSampleSize = 1
        while (edge > longEdge.toLong() * inSampleSize) inSampleSize *= 2
    }
    val orientation = try {
        ExifInterface(stream()).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
    } catch (_: IOException) { ExifInterface.ORIENTATION_NORMAL }
    val image = BitmapFactory.decodeStream(stream(), null, options) ?: throw IOException()
    val transform = Matrix().apply {
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> setRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> setRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> setRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> setScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> setScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> { setRotate(90f); postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_TRANSVERSE -> { setRotate(-90f); postScale(-1f, 1f) }
            else -> return image
        }
    }
    return Bitmap.createBitmap(image, 0, 0, image.width, image.height, transform, true).also {
        if (it !== image) image.recycle()
    }
}
