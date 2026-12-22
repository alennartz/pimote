plugins {
    id("com.android.library")
}

android {
    namespace = "com.pimote.android.client"
    compileSdk = 36

    defaultConfig { minSdk = 26 }

    buildFeatures {
        buildConfig = true
        resValues = true
    }

    buildTypes.configureEach {
        val scheme = if (name == "debug") "pimote-android-debug" else "pimote-android"
        resValue("string", "handoff_scheme", scheme)
        buildConfigField("String", "HANDOFF_SCHEME", "\"$scheme\"")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.all { it.useJUnitPlatform() }
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    api(project(":protocol"))
    api("com.squareup.okhttp3:okhttp:5.3.2")
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")

    testImplementation("org.json:json:20250517")
    testImplementation("org.junit.jupiter:junit-jupiter:6.0.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher:6.0.3")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
}
