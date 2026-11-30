pluginManagement {
    repositories {
        gradlePluginPortal(); mavenCentral()
        google { content { includeGroupByRegex("com\\.android.*"); includeGroupByRegex("com\\.google.*"); includeGroupByRegex("androidx.*") } }
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        mavenCentral()
        google { content { includeGroupByRegex("com\\.android.*"); includeGroupByRegex("com\\.google.*"); includeGroupByRegex("androidx.*") } }
    }
}
rootProject.name = "FolioAndroid"
include(":core")                                                       // pure Kotlin: API client, token refresh, models (unit-tested without Android)
if (!providers.gradleProperty("coreOnly").isPresent) include(":app")  // Android UI; `-PcoreOnly` builds just the tested core
