# Keep all JNI entry points and callbacks used by libeasytier_android_jni.so
-keep class com.easytier.jni.** { *; }
-keepclassmembers class com.easytier.jni.** { *; }

# Keep OkHttp / Kotlin coroutines reflection safety
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
