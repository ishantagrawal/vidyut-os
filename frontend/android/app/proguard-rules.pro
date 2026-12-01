# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

-keep class com.vidyutos.portal.** { *; }
-keep class com.vidyutos.portal.HardwareAuthPlugin { *; }
-keepclassmembers class com.vidyutos.portal.MainActivity$VidyutDeviceKey {
    @android.webkit.JavascriptInterface <methods>;
    public *;
}
-keepattributes JavascriptInterface,Annotation,*Annotation*

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
