pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        exclusiveContent {
            forRepository { maven("https://jitpack.io") }
            filter { includeVersion("com.github.osservatorionessuno", "libadb-android-bc", "3.2.0") }
        }
    }
}
rootProject.name = "Tacit"
include(":app")
