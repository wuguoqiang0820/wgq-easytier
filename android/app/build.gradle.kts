plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

import java.io.File

android {
    namespace = "com.wgq.easytier"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.wgq.easytier"
        minSdk = 26
        targetSdk = 35
        versionCode = (project.findProperty("ETDECK_VERSION_CODE") as String?)?.toIntOrNull() ?: 1
        versionName = (project.findProperty("ETDECK_VERSION_NAME") as String?) ?: "0.1.0"

        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    val ksPath = System.getenv("ANDROID_KEYSTORE_PATH") ?: ""
    val ksPass = System.getenv("ANDROID_KEYSTORE_PASS") ?: ""
    val ksAlias = System.getenv("ANDROID_KEY_ALIAS") ?: ""
    val ksKeyPass = System.getenv("ANDROID_KEY_PASS") ?: ""
    val requireReleaseSigning = System.getenv("REQUIRE_RELEASE_SIGNING") == "1"
    val hasReleaseSigning = ksPath.isNotBlank() && File(ksPath).isFile && ksPass.isNotBlank() && ksAlias.isNotBlank()
    if (requireReleaseSigning && !hasReleaseSigning) {
        throw GradleException("REQUIRE_RELEASE_SIGNING=1 is set, but ANDROID_KEYSTORE_PATH / ANDROID_KEYSTORE_PASS / ANDROID_KEY_ALIAS are missing or invalid")
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = File(ksPath)
                storePassword = ksPass
                keyAlias = ksAlias
                keyPassword = ksKeyPass.ifBlank { ksPass }
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
        debug {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.activity:activity-compose:1.9.3")

    val composeBom = platform("androidx.compose:compose-bom:2024.12.01")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")

    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
