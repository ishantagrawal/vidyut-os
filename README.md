# Vidyut OS

## Sign-in and multi-college setup

All users sign in with a college-issued username (account ID or student roll
number) and password. Student Onboarding Staff creates student accounts and
provides their initial credentials. Passwords are stored as PBKDF2-HMAC-SHA256
hashes. Password access follows the college hierarchy: the Founder manages the
Dean, Student Onboarding Staff, and Beacon Manager; the Dean manages Wardens,
clubs, gate security, and central staff; each Warden manages only staff
accounts created for that Warden's hostel. New accounts receive a unique
10-character temporary password and must change it at first sign-in. Temporary passwords
are shown only when generated or reset; the database never stores recoverable
plaintext passwords. If a password is lost, issue a new temporary password.
Never share one password across accounts.

The current SVNIT tenant is seeded for migration compatibility. Additional
colleges can be configured by the Founder from the Founder portal when the
backend uses PostgreSQL. Tenant-owned rows are scoped by `college_id` and
PostgreSQL row-level security. Use a database role that does not have
`BYPASSRLS` or superuser privileges; otherwise PostgreSQL can bypass those
policies.

Configure these environment variables on the backend host:

- `FACE_ENCRYPTION_KEY`: stable Fernet key used to encrypt face enrollment
  references in the database. Generate one with Python's
  `Fernet.generate_key()` and keep it outside source control. Preserve the same
  key across deployments and backups; losing or rotating it makes stored
  references unreadable and requires re-enrollment.
- `DATABASE_URL`: persistent PostgreSQL connection string in production.
- `JWT_SECRET`: a private random secret of at least 32 characters required in
  production to sign session tokens. The legacy `AUTH_SECRET` name is also
  accepted. Keep the secret stable across backend instances and deployments.
- `CORS_ORIGINS`: comma-separated deployed frontend origins, for example
  `https://portal.example.edu`. Include every approved portal origin.
- `FOUNDER_INITIAL_PASSWORD`, `DEAN_INITIAL_PASSWORD`: unique initial passwords
  for the seeded `FOUNDER` and `DEAN` account IDs. Set both to private values
  with at least 12 characters before deploying this login change to production.
  The backend only applies each value when that account has no password. If a
  value is missing, that account cannot sign in until its environment variable
  is set and the backend restarts. Remove these variables after the initial
  setup and manage future passwords from Staff account access.
- Optional warden overrides: `CW_GAJJAR_EMAIL`, `CW_BHABHA_EMAIL`,
  `CW_MTB_EMAIL`, `CW_SVB_EMAIL`, `CW_NEHRU_EMAIL`, `CW_TAGORE_EMAIL`,
  `CW_SARABHAI_EMAIL`, `CW_RAMAN_EMAIL`, and `CW_ABVB_EMAIL`.
- Optional read-only Razorpay billing: set `RAZORPAY_KEY_ID` and
  `RAZORPAY_KEY_SECRET` as backend deployment secrets for the shared Razorpay
  account. The Founder maps each college to its Razorpay Customer ID in the
  Billing view. Billing requests only read subscription and invoice status;
  they do not create or change payments. Subscription scans are bounded to
  2,000 records and explicitly report when that limit is reached.
- Attendance report email: configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
  `SMTP_PASS`, and `SMTP_FROM` for SMTP (including Gmail App Passwords), or set
  `RESEND_API_KEY` and `SMTP_FROM` for Resend. Verified faculty and Warden
  addresses receive the attendance PDF when a session closes. With no mail
  provider configured, development/local/test environments return a development-only
  verification code and skip outbound email; production requires a configured
  provider.

The Founder signs in with account ID `FOUNDER`; the seeded SVNIT Dean uses
`DEAN`. Creating a college provisions its Dean, Student Onboarding Staff, and
Beacon Manager accounts. The Founder can provision missing onboarding and
beacon accounts for older colleges and reset all three main accounts. Share
each generated temporary password privately; it is displayed only once. Each college
must have its DNS and TLS configured for its exact
approved portal domain; wildcard DNS/TLS is not used.
The Founder can also publish and remove college-specific sponsored banners
from each college's settings. Active banners appear on that college's student
home page, require HTTPS destination and image URLs, and expire automatically
after the configured duration (up to 365 days).
Backend `CORS_ORIGINS` must include each deployed portal origin and native app
origin. Web tenants are resolved from the approved portal hostname. The shared
native app asks for the college portal hostname on its first sign-in and sends
it as `X-Campus-Domain`; the backend accepts that selection only for a local
or Capacitor origin and only when it matches an enabled tenant. Changing the
selected domain signs out the previous tenant account.

The Dean can create warden, department, and club accounts. Use the account ID
shown in the portal as the username, then set its password under Staff account
access. Wardens set passwords for their own hostel staff in the Warden portal.
Email addresses on staff profiles are contact information; they are not used
for staff sign-in. Legacy plaintext passwords are cleared at startup.

Students can submit a password-reset request from the sign-in page. The request
appears in Student Onboarding; staff can issue a new one-time password, which
the student must change at sign-in. Remember Me stores the signed-in session on
the current device; without it, the session is limited to the browser tab
session. Passwords are never retrievable after they are changed.

Set these variables for the frontend deployment:

- `VITE_API_URL`: deployed backend URL.

### Native Android and iOS test builds

The frontend is wrapped with Capacitor for installing private test builds; no
Play Store or App Store release is required. Install frontend dependencies,
build the web app, and sync it into the native projects with:

```powershell
npm install --prefix frontend
npm run mobile:sync
```

For Android on Windows, install Android Studio and its Android SDK, then open
`frontend/android` in Android Studio. Select **Build > Build Bundle(s) / APK(s)
> Build APK(s)**. Android Studio reports the generated debug APK path; copy it
to the test phone and allow installation from that source. To use the native
BLE scanner, enable Bluetooth and grant the app's requested nearby-device
permissions. Re-run `npm run mobile:sync` after changing web assets or plugins.
Android passkeys also require the portal domain to publish
`/.well-known/assetlinks.json` and the backend to set
`ANDROID_WEBAUTHN_CERT_SHA256` to the APK signing certificate's SHA-256
fingerprint. The checked-in association and fingerprint are for the local debug
APK only; add the release signing fingerprint before distributing a release
build. The native app currently declares `svnitcampus.in` as its associated
portal domain, so additional tenant domains need their own website association
and an updated app asset statement.
Vidyut OS uses the native application ID `com.vidyutos.portal`; existing
Campus OS package installs are a separate app identity and must be replaced
with a new installation. Update any store, signing, or notification-provider
registrations for this ID before distributing production builds. Browser
sessions and device-binding keys intentionally use new Vidyut OS identifiers;
users must sign in again, and students with an existing device lock may need
Student Onboarding Staff to reset enrollment before attendance.

iOS projects are scaffolded under `frontend/ios`, but building or signing an
iOS app requires macOS and Xcode. On a Mac, run `npm run mobile:ios` from the
repository root to sync and open the project, then run it on a registered test
device from Xcode. The iOS project includes the Bluetooth usage description
required before requesting access.

If `CORS_ORIGINS` is restricted instead of `*`, allow the Capacitor app origins
used by the generated projects (`https://localhost` on Android and
`capacitor://localhost` on iOS), in addition to the deployed web portal origin.

The frontend stores the signed session token in browser local storage and sends
it to the backend for each API request; logging out removes it. Native camera
and BLE use the Capacitor runtime permission prompts; the app does not grant
those permissions silently.

On first sign-in, students complete the profile fields required by their
college. Hostel and wing choices are loaded from that college's configuration.

### Complaint routing and registers

Students only see categories configured as Central or for their own hostel.
Central departments (currently Electricity and CCC/LAN) receive cross-hostel
requests. Hostel-specific departments are isolated by hostel: a Gajjar Bhawan
department only receives Gajjar Bhawan complaints. Wardens see every complaint
for their hostel, and can filter their register by Wing A-H and category. The
Dean can configure a warden's work email and each warden can create
hostel-specific maintenance departments with the assigned staff member's
work email. Set passwords for the created staff accounts in Staff account
access. Hostel department IDs are prefixed with the warden
account ID to prevent collisions between hostels.

Warden and Staff portals can export the currently filtered complaint list as a
landscape physical-register PDF. The database startup migration adds the wing
fields to existing user and complaint tables.

## Night attendance and gate outpasses

The Founder enables `attendance` and `gate_outpass` per college. Before taking
attendance, each Warden configures the hostel's attendance start/end times and
the advertised BLE beacon name for each wing. Wardens can start a new roll call
as often as needed during that window; each start creates a distinct session.
Students collect at least three advertisements from the assigned beacon for
1.5 seconds, complete a short-lived flash/blink/head-gesture challenge, and
send only a normalized 128-float on-device embedding to
`/api/attendance/verify-identity`. The backend performs a cosine comparison
against the encrypted 128D enrollment vector. The older client-only
`/api/attendance/mark` path is disabled. Android and iOS builds use passive BLE
scanning and request camera/Bluetooth access through the operating system.
Attendance requires an active Warden roll call. Wardens can add reasoned
manual exceptions for students who cannot use their camera or device.

Class attendance and live hostel wing roll calls use the separate
`class_attendance` and `hostel_attendance` modules. Faculty manage class
sessions by selecting a department, year, division, and registered room beacon.
The roster is snapshotted from tenant-local student profiles when the session
starts; Student Onboarding accepts the `division` field in forms and CSV imports.
Students check in through the room beacon, passkey, and face checks. At close or
expiry, remaining students are recorded absent. The roll-number-sorted PDF is
available in portal reports and emailed to the verified faculty member who ran
the session. Students see attendance updates in the portal; no push notification
is sent.

The Warden portal provides one workspace with Nightly and Live Wing modes. These
remain distinct attendance workflows under the hood; existing history stays
available in its legacy pages and is not automatically migrated.

The enrollment flow requires explicit student confirmation. The bundled
MobileFaceNet ONNX model is shared by the browser and backend so both sides
produce embeddings in the same vector space. Enrollment sends the original
reference frame plus its aligned 112x112 crop; the frame is stored encrypted,
and the backend derives the encrypted 128D reference vector from the crop.
Regular attendance never uploads a camera frame. Android enrollment registers
a StrongBox-first P-256 signing key (TEE fallback); the server stores the
public key and verifies each canonical attendance payload.

The MobileFaceNet ONNX graph and external weights are bundled under
`frontend/public/models/` with their Apache-2.0 attribution and license. The
backend loads the same graph by default; set `FACE_EMBEDDING_MODEL_PATH` only
when the deployment stores that exact model elsewhere, keeping its external
`.data` weights adjacent. DeepFace remains responsible for server-side face
checks on approved leave returns and may download its Facenet weights on first
use. Warm these models and validate memory, CPU, throughput, and match
accuracy with representative devices before relying on live roll call.
Python 3.11 compatibility does not guarantee 1,000 concurrent real-time
verifications. Keep `AUTH_SECRET` stable when using the local encryption-key
fallback; production should configure a separate stable `FACE_ENCRYPTION_KEY`.

## Capacitor OTA updates

The Capacitor updater plugin is configured for native builds and the app calls
`notifyAppReady()` after mounting. From the `frontend` directory, run
`npx capgo login` and `npx capgo init` once to connect the project, then upload
web asset changes with:

```powershell
npm run build
npx capgo upload
```

OTA uploads update web assets only. Changes to native plugins, Android
permissions, or native project code still require a new APK build and release.

Students request a Day or Outstation pass. Day passes must start and end on
the same college-local date; outstation passes are limited to 30 days. Wardens
approve or reject requests and can edit the exact departure and return times;
parent approval is not required. The Warden maintains guardian contact numbers.
An approved pass displays a clear permission card with its exact validity
period and produces a rotating 30-second QR. Gate Security accounts
created by the Dean can scan the OUT and RETURN actions; each action is
single-use, RETURN requires OUT first, and scans outside the approved window
are rejected.

The Warden or Student Onboarding Staff opens a two-minute device-enrollment
window for a resident. During that window, the student registers the app-stored
device token. Production attendance accepts only a signed
`VIDYUT-<WING_ID>-<8_CHAR_HMAC>` beacon within
the current rolling time window and stronger than -80 dBm. Legacy `HMS-...`
beacon IDs are no longer accepted; reconfigure beacon provisioning before
rollout. Student-controlled beacon simulation is not available; supervised
test overrides must be explicitly scoped and time-limited by an authorized
Warden.

The Face Landmarker model, MobileFaceNet ONNX graph and external weights, and
required WebAssembly runtimes are bundled under `frontend/public/models/` for
on-device liveness and face verification. Attendance check-ins still require
an active network connection to the backend.

Digital leave requests support Day Outpass and Home Leave (up to 30 calendar
days). Wardens review requests, can call the listed parent/guardian number, and
can approve or reject without parent approval. An approved pass uses the
existing rotating, signed gate QR. Approval also adds an `On Approved Leave`
attendance log for every leave date.

Guardian WhatsApp notifications are optional; they do not participate in
outpass approval. Existing consent and the college's `parent_alerts` flag are
required before a notification is queued. Approval currently queues a
notification in the database; it does **not** send a WhatsApp message. A
WhatsApp provider account, deployment secrets, and a delivery worker must be
configured before messages can be sent.

## Run the frontend

From the repository root:

```sh
npm install --prefix frontend
npm run dev
```

## Deploy the Vidyut OS frontend to Vercel

The root `vercel.json` builds `frontend/` when the Vercel project root is the
repository. If the Vercel project root is set to `frontend`, its
`frontend/vercel.json` supplies the SPA fallback. Both configurations serve
the app entry point for client-side routes such as `/app` and
`/privacy-and-data-deletion`; deploy the updated configuration for direct
links and refreshes on those routes to work.

## Run the backend locally

Python 3.11.9 is pinned in `.python-version` and `runtime.txt`. On Windows,
create and install the backend environment with:

```powershell
py -3.11 -m venv backend\.venv
backend\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
backend\.venv\Scripts\python.exe -m uvicorn main:app --reload --app-dir backend
```

To use the local backend, set `VITE_API_URL=http://127.0.0.1:8000` in
`frontend/.env.local` before starting the frontend. Otherwise, the frontend
uses its configured hosted API.

## Verify the frontend

```sh
npm run build
npm run lint
```

## Verify the backend

```powershell
backend\.venv\Scripts\python.exe -m unittest discover -s backend\tests -v
```

These tests exercise the local SQLite workflows. They do not replace a
PostgreSQL migration/RLS test; verify tenant isolation against PostgreSQL using
the intended non-superuser application role before production rollout.
