plugins { id("com.android.application") }

android {
    namespace = "com.pimote.wear"
    compileSdk = 36
    defaultConfig {
        minSdk = 30
        targetSdk = 36
        resValue("string", "host", providers.gradleProperty("wearHost").orElse("").get())
    }
    buildFeatures { resValues = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.wear:wear-phone-interactions:1.1.1")
    implementation("com.squareup.okhttp3:okhttp:5.3.2")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
}
