# Keep stored class names (including pending WorkManager jobs) and readable diagnostics.
-dontobfuscate

# app_process starts this entry point by name, outside the Android manifest.
-keep class top.jinso.tacit.audio.CallTrialShell {
    public static void main(java.lang.String[]);
}

# JNI looks up constructors and fields that have no managed call sites.
-keep class top.jinso.tacit.audio.Qwen { *; }
-keep class top.jinso.tacit.audio.PackedPcm { *; }
-keep class com.k2fsa.sherpa.onnx.** { *; }
-keep class net.zetetic.database.sqlcipher.** { *; }

# Providers register their implementations by string, including on the local pairing path.
-keep class org.bouncycastle.** { *; }
# The optional JNDI/LDAP store is unavailable on Android.
-dontwarn javax.naming.**

# Commons Compress also supports optional codecs outside Tacit's ZIP and tar.bz2 readers.
-dontwarn com.github.luben.zstd.ZstdInputStream
-dontwarn org.tukaani.xz.MemoryLimitException
-dontwarn org.tukaani.xz.SingleXZInputStream
-dontwarn org.tukaani.xz.XZInputStream

# libnsh resolves the platform binding by Java class and method names.
-keep class com.longbridge.nsh.** { *; }
