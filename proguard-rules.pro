# Keep Firestore models and WebRTC JNI classes in release builds
-keepclassmembers class com.example.core.model.** { *; }
-keep class org.webrtc.** { *; }
-dontwarn org.webrtc.**
-keepattributes *Annotation*
