package top.jinso.tacit.wechat;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.InstrumentationInfo;
import android.content.pm.PackageManager;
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
    private static final String MIME = "application/octet-stream";

    private static Uri fixtureUri(Context context) {
        return Uri.parse("content://" + context.getPackageName() + ".wechat-file/fixture.zip");
    }

    // Never send the test ZIP to a different installation on the same device.
    private String testTarget() {
        try {
            InstrumentationInfo[] runners = getPackageManager()
                .getPackageInfo(getPackageName(), PackageManager.GET_INSTRUMENTATION).instrumentation;
            if (runners != null && runners.length == 1) return runners[0].targetPackage;
            throw new IllegalStateException("Expected one instrumentation target");
        } catch (PackageManager.NameNotFoundException error) {
            throw new IllegalStateException("Missing instrumentation package", error);
        }
    }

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
        Uri fixture = fixtureUri(this);
        Intent share = new Intent(multiple ? Intent.ACTION_SEND_MULTIPLE : Intent.ACTION_SEND)
            .setClassName(testTarget(), "top.jinso.tacit.wechat.WeChatShareActivity")
            .setType(multiple ? "application/zip" : MIME)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (multiple) {
            share.putParcelableArrayListExtra(Intent.EXTRA_STREAM, new ArrayList<>(Collections.singletonList(fixture)));
        } else {
            share.putExtra(Intent.EXTRA_STREAM, fixture);
        }
        share.setClipData(ClipData.newRawUri("fixture", fixture));
        startActivity(share);
        finish();
    }

    /** The instrumentation APK excludes the target's AndroidX classes in a standalone process. */
    public static final class FileProvider extends ContentProvider {
        @Override public boolean onCreate() { return true; }
        @Override public String getType(Uri uri) { return fixtureUri(getContext()).equals(uri) ? MIME : null; }

        @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
            if (!fixtureUri(getContext()).equals(uri) || !"r".equals(mode)) throw new FileNotFoundException("Read-only test ZIP");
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
