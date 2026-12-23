// The protocol half of the agent: plain Kotlin, so its tests need no Android.
plugins {
    id("org.jetbrains.kotlin.jvm")
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions.jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:5.5.1")
    api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:mockwebserver3:5.5.1")
    testImplementation("com.networknt:json-schema-validator:3.0.9")
}

tasks.test {
    val schemas = rootDir.resolve("../packages/protocol/schemas")
    inputs.dir(schemas)
    systemProperty("schemas", schemas.path)
    val brightness = rootDir.resolve("../packages/protocol/test/brightness-examples.json")
    inputs.file(brightness)
    systemProperty("brightnessExamples", brightness.path)
    testLogging { exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}
