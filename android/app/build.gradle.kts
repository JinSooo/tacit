import java.security.MessageDigest

plugins { id("com.android.application"); id("org.jetbrains.kotlin.android"); id("org.jetbrains.kotlin.plugin.compose") }

val ocrFiles by configurations.creating { isCanBeConsumed = false; isTransitive = false }
val ocrDigests = mapOf(
    "chi_sim" to "a5fcb6f0db1e1d6d8522f39db4e848f05984669172e584e8d76b6b3141e1f730",
    "chi_tra" to "529c5b5797d64b126065cd55f2bb4c7fd7b15790798091b1ff259941a829330b",
    "eng" to "7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2",
)
val ocrAssets = layout.buildDirectory.dir("generated/importedMediaAssets")
val prepareMediaOcr by tasks.registering(Sync::class) {
    into(ocrAssets)
    from(ocrFiles) {
        into("tessdata")
        eachFile {
            val language = name.substringBefore('.').substringBefore('-')
            val digest = MessageDigest.getInstance("SHA-256").digest(file.readBytes()).joinToString("") { "%02x".format(it) }
            check(digest == ocrDigests[language]) { "Unexpected OCR asset for $language" }
            name = "$language.traineddata"
        }
    }
}
// Every installed copy only accepts updates signed with this key; losing it means every user uninstalls and loses phone data.
// The password lives in the login keychain (see docs/installation.md). Debug builds use it too so dev installs update the phone in place.
val releaseKeystore = file("${System.getProperty("user.home")}/.config/tacit/android-release.p12")
val releasePassword: String? = if (releaseKeystore.isFile) providers.exec {
    commandLine("/usr/bin/security", "find-generic-password", "-a", "tacit", "-s", "tacit-android-release", "-w")
}.standardOutput.asText.get().trim() else null
android {
    namespace = "top.jinso.tacit"
    compileSdk = 35
    ndkVersion = "28.2.13676358"
    externalNativeBuild.cmake {
        path = file("src/main/cpp/CMakeLists.txt")
        version = "3.22.1"
    }
    sourceSets.getByName("main").assets.srcDir("../../native/qwen/licenses")
    sourceSets.getByName("main").assets.srcDir(ocrAssets)
    defaultConfig {
        applicationId = "top.jinso.tacit"
        minSdk = 28
        targetSdk = 35
        versionCode = 66
        versionName = "1.1.0"
        ndk { abiFilters += "arm64-v8a" }
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    signingConfigs {
        if (releasePassword != null) create("release") {
            storeFile = releaseKeystore; storePassword = releasePassword; keyAlias = "tacit"; keyPassword = releasePassword
        }
    }
    buildTypes {
        getByName("release") {
            signingConfig = signingConfigs.findByName("release")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        getByName("debug") {
            signingConfigs.findByName("release")?.let { signingConfig = it }
        }
    }
    // Both locales must be present for the existing-install pin, even on English devices.
    bundle { language { enableSplit = false } }
    buildFeatures { compose = true; buildConfig = true }
    sourceSets.getByName("testDebug").java.srcDir("src/debug/unitTest")
    // Instrumented tests read the shared samples as assets/fixtures/<name>, the same files unit tests read from disk.
    sourceSets.getByName("androidTest").assets.srcDir("../../schema")
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
    packaging {
        resources.excludes += setOf("/META-INF/{AL2.0,LGPL2.1}", "/META-INF/versions/*/OSGI-INF/MANIFEST.MF")
        // FastRPC needs the Hexagon skeleton as a real file in nativeLibraryDir.
        jniLibs.useLegacyPackaging = true
        jniLibs.keepDebugSymbols += "**/libQnn*.so"
    }
}

// These are read directly from disk by JVM tests, outside the Android source sets.
// A changed shared example must invalidate a previously successful test run.
tasks.withType<Test>().configureEach {
    inputs.dir("../../schema/fixtures").withPathSensitivity(PathSensitivity.RELATIVE)
    inputs.files("../../hub/src/data/mandarin-readings.tsv", "../../packages/diagnostics/button-ids.json",
        "../../packages/model-settings/openai-presets.json").withPathSensitivity(PathSensitivity.RELATIVE)
}

tasks.named("preBuild").configure { dependsOn(prepareMediaOcr) }

dependencies {
    implementation("cz.adaptech.tesseract4android:tesseract4android:4.9.0")
    ocrDigests.keys.forEach { language ->
        ocrFiles("org.tesseract-ocr.tessdata-fast:$language:88169441a5a6de8aa40939d709b3db1ab4270774@traineddata")
    }
    implementation(files("libs/sherpa-onnx-2.0.1-qnn-arm64.aar"))
    implementation("org.apache.commons:commons-compress:1.28.0")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.exifinterface:exifinterface:1.3.6")
    implementation("androidx.activity:activity-compose:1.10.1")
    val composeBom = platform("androidx.compose:compose-bom:2025.04.01")
    implementation(composeBom)
    androidTestImplementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("org.bouncycastle:bcprov-jdk18on:1.84")
    // Pairing and local encryption share one BC family. The AAR's jdk15to18
    // artifacts would duplicate the provider already shipped by Tacit.
    implementation("com.github.osservatorionessuno:libadb-android-bc:3.2.0") {
        exclude(group = "org.bouncycastle")
    }
    implementation("org.bouncycastle:bctls-jdk18on:1.84")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    implementation("com.google.zxing:core:3.5.3")
    implementation("androidx.work:work-runtime-ktx:2.10.1")
    implementation("net.zetetic:sqlcipher-android:4.10.0")
    implementation("androidx.sqlite:sqlite:2.4.0")
    testImplementation("org.json:json:20240303")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    debugImplementation("androidx.compose.ui:ui-test-manifest")
    debugImplementation("androidx.compose.ui:ui-tooling")
}
