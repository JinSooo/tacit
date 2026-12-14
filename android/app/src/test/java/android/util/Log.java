package android.util;

/** Ignores the platform log in tests that read deliberately damaged audio metadata or migrate the audio index. */
public final class Log {
    private Log() {}

    public static int w(String tag, String message) {
        return 0;
    }

    public static int i(String tag, String message) {
        return 0;
    }
}
