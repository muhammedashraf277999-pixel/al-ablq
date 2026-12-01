import java.util.Properties
plugins {
    id("com.android.application") version "8.11.1"
    kotlin("android") version "2.0.21"
    id("org.jetbrains.kotlin.plugin.compose") version "2.0.21"
}

android {
    namespace = "app.folio.mobile"
    compileSdk = 36                       // Google Play requires targeting a recent API level: check the current requirement in Play Console before each release
    defaultConfig {
        applicationId = "app.folio.mobile" // CHANGE to your own reverse-domain id before the first upload: it can never change afterwards
        minSdk = 26                        // Android 8.0: Keystore AES-GCM, adaptive icons, notification channels
        targetSdk = 36
        versionCode = 3                    // must increase with every upload
        versionName = "1.2.0"
        // The server address is baked in per build type, never typed by users. Debug may use the emulator's http://10.0.2.2.
        buildConfigField("String", "SERVER_URL", "\"https://folio.example.com\"")  // CHANGE to your https address
        buildConfigField("Boolean", "ALLOW_INSECURE", "false")
    }
    // Release signing: keystore.properties (storeFile, storePassword, keyAlias, keyPassword) sits next to settings.gradle.kts and is never committed. Without it the release build is left unsigned for Play App Signing.
    val ks = rootProject.file("keystore.properties").takeIf { it.exists() }?.let { f -> Properties().apply { f.inputStream().use { load(it) } } }
    if (ks != null) signingConfigs.create("upload") { storeFile = file(ks.getProperty("storeFile")); storePassword = ks.getProperty("storePassword"); keyAlias = ks.getProperty("keyAlias"); keyPassword = ks.getProperty("keyPassword") }
    buildTypes {
        debug { buildConfigField("String", "SERVER_URL", "\"http://10.0.2.2:3000\""); buildConfigField("Boolean", "ALLOW_INSECURE", "true"); applicationIdSuffix = ".debug" }
        // Fast installable test build: not debuggable (so it starts and runs like a real release), signed with the debug key, http allowed for a LAN server.
        create("preview") {
            initWith(getByName("release")); isMinifyEnabled = false; isShrinkResources = false; isDebuggable = false
            signingConfig = signingConfigs.getByName("debug"); matchingFallbacks += "release"; applicationIdSuffix = ".preview"
            buildConfigField("String", "SERVER_URL", "\"http://10.0.2.2:3000\""); buildConfigField("Boolean", "ALLOW_INSECURE", "true")
        }
        release {
            isMinifyEnabled = true; isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (ks != null) signingConfig = signingConfigs.getByName("upload")   // else unsigned: Play App Signing (key kept OUT of the repository, see PLAY-CHECKLIST.md)
        }
    }
    buildFeatures { compose = true; buildConfig = true }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    packaging { resources.excludes += "/META-INF/{AL2.0,LGPL2.1}" }
    lint { abortOnError = true; warningsAsErrors = false }
}

tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach { compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) }

dependencies {
    implementation(project(":core"))
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
    implementation("com.google.mlkit:barcode-scanning:17.3.0")   // reads a QR code from a picked image file, on the phone   // Google's scanner UI: no camera permission needed in this app
    val bom = platform("androidx.compose:compose-bom:2025.06.01")
    implementation(bom)
    implementation("androidx.compose.ui:ui"); implementation("androidx.compose.ui:ui-graphics"); implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3"); implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.1"); implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.1")
    implementation("androidx.biometric:biometric:1.1.0")
    implementation("androidx.fragment:fragment-ktx:1.8.8")
    implementation("com.google.android.gms:play-services-location:21.3.0")
    debugImplementation("androidx.compose.ui:ui-tooling")
}
