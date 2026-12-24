# Vidyut OS (hms-enterprise) — Engineering & UI Rules

## 1. Replace, Never Stack (Strict Deletion Rule)
- Whenever redesigning or replacing a screen, card, modal, button, or API flow, **delete** the old JSX, CSS, handlers, and unused imports in the same pass.
- Never mount legacy and V2 components together on the same screen (keep strictly ONE live-class card, ONE face-check flow, and ONE primary submit/end button per view).
- Never hide superseded UI elements with display: none or isibility: hidden—remove them from the component tree.
- If a Playwright test fails because an old button or card was intentionally removed, update the selector in rontend/tests/ to match the unified UI instead of re-adding the old element.

## 2. Single Source of Truth & Non-Freezing UI
- Student Home and Student Attendance must read from the same shared reactive state and auto-refresh on tab switch, isibilitychange, online, and Capacitor ppStateChange.
- Every async button handler (check-in, session end, PDF download, beacon activation) must reset loading flags inside 	ry { ... } finally { setLoading(false); } with an explicit request timeout so spinners never freeze.
- All mobile and tablet lists/grids must prevent vertical character wrapping (white-space: nowrap on roll IDs and badges) and keep bottom safe-area padding (padding-bottom: calc(96px + env(safe-area-inset-bottom, 0px))) above fixed navigation bars.

## 3. Verification Before Finishing
- Run ackend\.venv\Scripts\pytest.exe -q after backend edits.
- Run 
pm run lint and 
pm run build inside rontend/ after frontend edits.

## Android APK Auto-Sync & Website Hosting
- The public Android APK is hosted from `frontend/public/vidyut-os.apk` (served at `/vidyut-os.apk` on Vercel).
- Running `gradlew.bat assembleDebug` in `frontend/android` automatically copies `app-debug.apk` to `frontend/public/vidyut-os.apk`.
- Whenever you modify frontend, Capacitor, or Android code and rebuild the APK (or when asked to publish/update the app), always stage, commit, and push `frontend/public/vidyut-os.apk` (or run `npm run apk:publish`):
  `cd C:\Users\ISHANT\Desktop\hms-enterprise; Copy-Item frontend\android\app\build\outputs\apk\debug\app-debug.apk frontend\public\vidyut-os.apk -Force; git add frontend\public\vidyut-os.apk; git commit -m "Update Vidyut OS Android APK"; git push`
