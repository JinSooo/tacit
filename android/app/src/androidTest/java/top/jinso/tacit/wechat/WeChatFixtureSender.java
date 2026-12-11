package top.jinso.tacit.wechat;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/** Both components run in the test APK's UID and use only platform classes. */
public final class WeChatFixtureSender extends Activity {
    private static final Uri URI = Uri.parse("content://top.jinso.tacit.test.wechat-file/fixture.zip");
    private static final String MIME = "application/octet-stream";

    private static File archive(Context context) {
        return new File(context.getCacheDir(), "wechat-fixture.zip");
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String text = getIntent().getStringExtra("fixture");
        if (text == null) throw new IllegalArgumentException("Missing synthetic fixture");
        try (ZipOutputStream zip = new ZipOutputStream(new FileOutputStream(archive(this)))) {
            zip.putNextEntry(new ZipEntry("聊天记录.txt"));
            zip.write(text.getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
        } catch (IOException error) {
            throw new IllegalStateException("Could not prepare the synthetic ZIP", error);
        }

        boolean multiple = getIntent().getBooleanExtra("multiple", false);
        Intent share = new Intent(multiple ? Intent.ACTION_SEND_MULTIPLE : Intent.ACTION_SEND)
            .setClassName("top.jinso.tacit", "top.jinso.tacit.wechat.WeChatShareActivity")
            .setType(multiple ? "application/zip" : MIME)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (multiple) {
            share.putParcelableArrayListExtra(Intent.EXTRA_STREAM, new ArrayList<>(Collections.singletonList(URI)));
        } else {
            share.putExtra(Intent.EXTRA_STREAM, URI);
        }
        share.setClipData(ClipData.newRawUri("fixture", URI));
        startActivity(share);
        finish();
    }

    /** The instrumentation APK excludes the target's AndroidX classes in a standalone process. */
    public static final class FileProvider extends ContentProvider {
        @Override public boolean onCreate() { return true; }
        @Override public String getType(Uri uri) { return URI.equals(uri) ? MIME : null; }

        @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
            if (!URI.equals(uri) || !"r".equals(mode)) throw new FileNotFoundException("Read-only test ZIP");
            File file = archive(getContext());
            ParcelFileDescriptor descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
            // The reader keeps the already-open file descriptor.
            file.delete();
            return descriptor;
        }

        @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
            return null;
        }

        @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
        @Override public int delete(Uri uri, String selection, String[] args) { throw new UnsupportedOperationException(); }
        @Override public int update(Uri uri, ContentValues values, String selection, String[] args) {
            throw new UnsupportedOperationException();
        }
    }
}
