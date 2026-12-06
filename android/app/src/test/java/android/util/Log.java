package android.util;

/** Ignores the platform log in tests that read deliberately damaged audio metadata. */
public final class Log {
    private Log() {}

    public static int w(String tag, String message) {
        return 0;
    }
}
