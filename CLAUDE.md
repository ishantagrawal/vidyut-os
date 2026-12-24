@AGENTS.md

## Android APK Auto-Sync & Website Hosting
- The public Android APK is hosted from `frontend/public/vidyut-os.apk` (served at `/vidyut-os.apk` on Vercel).
- Running `gradlew.bat assembleDebug` in `frontend/android` automatically copies `app-debug.apk` to `frontend/public/vidyut-os.apk`.
- Whenever you modify frontend, Capacitor, or Android code and rebuild the APK (or when asked to publish/update the app), always stage, commit, and push `frontend/public/vidyut-os.apk` (or run `npm run apk:publish`):
  `cd C:\Users\ISHANT\Desktop\hms-enterprise; Copy-Item frontend\android\app\build\outputs\apk\debug\app-debug.apk frontend\public\vidyut-os.apk -Force; git add frontend\public\vidyut-os.apk; git commit -m "Update Vidyut OS Android APK"; git push`
