pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        exclusiveContent {
            forRepository { maven("https://jitpack.io") }
            filter {
                includeVersion("com.github.osservatorionessuno", "libadb-android-bc", "3.2.0")
                includeVersion("cz.adaptech.tesseract4android", "tesseract4android", "4.9.0")
            }
        }
        // Pinned build-time assets. An installed app never requests OCR models or contacts this host.
        exclusiveContent {
            forRepository {
                ivy("https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast") {
                    patternLayout { artifact("[revision]/[artifact].[ext]") }
                    metadataSources { artifact() }
                }
            }
            filter { includeGroup("org.tesseract-ocr.tessdata-fast") }
        }
    }
}
rootProject.name = "Tacit"
include(":app")
