plugins {
    id("com.android.application") version "9.5.3" apply false
    id("org.jetbrains.kotlin.jvm") version "2.5.0" apply false
    id("org.jlleitschuh.gradle.ktlint") version "15.0.1"
}

subprojects {
    apply(plugin = "org.jlleitschuh.gradle.ktlint")
}
