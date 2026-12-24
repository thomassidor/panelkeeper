import java.util.Properties

plugins {
    id("com.android.application")
}

fun git(vararg args: String): String? = runCatching {
    providers.exec { commandLine(listOf("git") + args) }.standardOutput.asText.get().trim()
}.getOrNull()

// Like the Linux agent: 0.5.3-<commit>, plus -dirty with uncommitted changes.
val baseVersion = "0.5.3"
val commit = git("rev-parse", "--short=7", "HEAD")
val dirty = if (git("status", "--porcelain").isNullOrEmpty()) "" else "-dirty"

val keystoreFile = rootProject.file("keystore.properties")
val keystore = Properties().apply { if (keystoreFile.exists()) keystoreFile.inputStream().use(::load) }

android {
    namespace = "com.thomassidor.panelkeeper"
    buildToolsVersion = "37.0.0"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "com.thomassidor.panelkeeper"
        minSdk = 30
        targetSdk = 36 // 37 puts the local network behind a permission (docs/05-agent-android.md, Decisions)
        // The time of the last commit in minutes (Decision 16): it grows with every commit, in any
        // clone. -PversionCode and -PversionName make a newer build to try updates with.
        versionCode = providers.gradleProperty("versionCode").orNull?.toInt()
            ?: git("log", "-1", "--format=%ct")?.toLongOrNull()?.let { (it / 60).toInt() } ?: 1
        versionName = providers.gradleProperty("versionName").orNull
            ?: if (commit == null) baseVersion else "$baseVersion-$commit$dirty"
    }

    signingConfigs {
        if (keystoreFile.exists()) {
            create("release") {
                storeFile = rootProject.file(keystore.getProperty("storeFile"))
                storePassword = keystore.getProperty("storePassword")
                keyAlias = keystore.getProperty("keyAlias")
                keyPassword = keystore.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            manifestPlaceholders["testOnly"] = providers.gradleProperty("testOnly").orNull ?: "true"
        }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
        }
    }

    buildFeatures.buildConfig = true

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation(project(":core"))
    val camerax = "1.7.0"
    implementation("androidx.camera:camera-camera2:$camerax")
    implementation("androidx.camera:camera-lifecycle:$camerax")
    implementation("androidx.lifecycle:lifecycle-runtime:2.11.1") // CameraX's own choice is too old for Kotlin
}
