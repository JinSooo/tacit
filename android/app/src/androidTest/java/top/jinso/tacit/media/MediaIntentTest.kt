package top.jinso.tacit.media

import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MediaIntentTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun pickerOnlyRequestsTheSelectedLocalDocuments() {
        val types = arrayOf("image/*", "audio/*", "video/*")
        val intent = PickLocalMedia.createIntent(context, types)
        assertEquals(Intent.ACTION_OPEN_DOCUMENT, intent.action)
        assertTrue(intent.hasCategory(Intent.CATEGORY_OPENABLE))
        assertTrue(intent.getBooleanExtra(Intent.EXTRA_LOCAL_ONLY, false))
        assertTrue(intent.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false))
        assertArrayEquals(types, intent.getStringArrayExtra(Intent.EXTRA_MIME_TYPES))
    }

    @Test fun onlyOneShareTargetForZipMixedAndSingleMediaTypes() {
        for (type in listOf("image/png", "audio/wav", "video/mp4", "*/*", "application/zip", "application/octet-stream")) {
            for (action in listOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE)) {
                @Suppress("DEPRECATION")
                val targets = context.packageManager.queryIntentActivities(
                    Intent(action).setType(type).setPackage(context.packageName), PackageManager.MATCH_DEFAULT_ONLY,
                )
                assertEquals("$action $type", 1, targets.size)
            }
        }
    }

    @Test fun preserveSelectionOrderAndAvoidAddingClipDataTwice() {
        val a = Uri.parse("content://fixture/a")
        val b = Uri.parse("content://fixture/b")
        val clip = ClipData.newRawUri("sample", a).apply { addItem(ClipData.Item(b)) }
        val single = Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, a)
        assertEquals(listOf(a), single.mediaStreams())
        val multiple = Intent(Intent.ACTION_SEND_MULTIPLE).setType("*/*").apply { clipData = clip }
        assertEquals(listOf(a, b), multiple.mediaStreams())
        multiple.putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(b, a))
        assertEquals(listOf(b, a), multiple.mediaStreams())
        assertTrue(Intent(Intent.ACTION_VIEW).setType("audio/*").putExtra(Intent.EXTRA_STREAM, a).mediaStreams().isEmpty())
    }

    @Test fun refuseOurOwnProvidersAndNonContentUrisBeforeReading() {
        val bad = listOf("file:///sample", "https://invalid.example/sample",
            "content://${context.packageName}.fileprovider/sample", "content://10@${context.packageName}.calltrial/sample")
        for (value in bad) {
            val row = context.inspectMedia(Uri.parse(value), "video/*")
            assertNull(row.uri)
            assertEquals(CopyProblem.UNSUPPORTED, row.problem)
        }
    }
}
