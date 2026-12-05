import os
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

if "main" not in sys.modules:
    os.environ["DATABASE_URL"] = ""
    _test_db_dir = tempfile.TemporaryDirectory(prefix="vidyut-push-r2-")
    os.environ["DB_FILE"] = os.path.join(_test_db_dir.name, "test.db")
    os.environ["AUTH_SECRET"] = "unit-test-secret-with-at-least-32-characters"

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

from starlette.requests import Request

import main
import r2_storage

main.init_db()


def _make_request(path="/api/devices/push-token", method="POST", user=None):
    req = Request(
        {
            "type": "http",
            "method": method,
            "scheme": "https",
            "path": path,
            "query_string": b"",
            "server": ("api.svnitcampus.in", 443),
            "client": ("127.0.0.1", 12345),
            "headers": [(b"host", b"api.svnitcampus.in")],
        }
    )
    if user is not None:
        req.state.user = user
    return req


class PushAndR2StorageTests(unittest.TestCase):
    def setUp(self):
        self._ctx = main.ACTIVE_COLLEGE_ID.set("SVNIT")

    def tearDown(self):
        main.ACTIVE_COLLEGE_ID.reset(self._ctx)

    def test_register_device_push_token_and_noop_send(self):
        user_id = "PUSHSTUDENT01"

        def cleanup():
            conn = main.get_conn()
            main.db_exec(
                conn,
                "DELETE FROM device_push_tokens WHERE college_id = ? AND UPPER(user_id) = ?",
                ("SVNIT", user_id),
            )
            conn.commit()
            conn.close()

        self.addCleanup(cleanup)
        req = _make_request(user={"user_id": user_id, "role": "Student"})
        fcm_token = "fcm_token_example_value_1234567890"
        res1 = main.register_device_push_token(
            main.DevicePushTokenReq(token=fcm_token, platform="android"),
            req,
        )
        self.assertTrue(res1["success"])
        self.assertEqual(res1["platform"], "android")

        # Re-registering the same token is idempotent
        res2 = main.register_device_push_token(
            main.DevicePushTokenReq(token=fcm_token, platform="android"),
            req,
        )
        self.assertEqual(res1["token_id"], res2["token_id"])

        conn = main.get_conn()
        try:
            rows = main.db_exec(
                conn,
                "SELECT token_id, fcm_token, platform FROM device_push_tokens WHERE college_id = ? AND UPPER(user_id) = ?",
                ("SVNIT", user_id),
            ).fetchall()
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["fcm_token"], fcm_token)
        finally:
            conn.close()

        # Without FIREBASE_SERVICE_ACCOUNT_JSON, send_push_notification safely no-ops
        with patch.dict(os.environ, {"FIREBASE_SERVICE_ACCOUNT_JSON": ""}):
            sent = main.send_push_notification(
                user_id,
                "Outpass Approved",
                "Your gate pass is ready.",
                data={"pass_id": "PASS-1"},
            )
            self.assertFalse(sent)

    def test_r2_storage_fallback_when_unconfigured(self):
        clean_env = {
            "R2_ACCOUNT_ID": "",
            "R2_ACCESS_KEY_ID": "",
            "R2_SECRET_ACCESS_KEY": "",
            "R2_BUCKET_NAME": "",
            "R2_PUBLIC_BASE_URL": "",
            "R2_APK_PUBLIC_URL": "",
        }
        with patch.dict(os.environ, clean_env):
            self.assertFalse(r2_storage.is_r2_configured())
            self.assertIsNone(r2_storage.get_r2_client())
            self.assertIsNone(r2_storage.generate_presigned_get_url("releases/app.apk"))
            self.assertIsNone(r2_storage.generate_presigned_put_url("uploads/doc.pdf"))
            self.assertIsNone(r2_storage.upload_object("uploads/doc.pdf", b"data"))
            self.assertIsNone(r2_storage.get_latest_apk_download_url())

            apk_resp = main.get_latest_apk_endpoint()
            self.assertFalse(apk_resp["configured"])
            self.assertIsNone(apk_resp["download_url"])

            presign_resp = main.presign_r2_upload(
                main.PresignUploadReq(scope="student_photo", filename="id.jpg", content_type="image/jpeg"),
                _make_request("/api/storage/presign-upload", user={"user_id": "U24CS001", "role": "Student"}),
            )
            self.assertFalse(presign_resp["configured"])
            self.assertIsNone(presign_resp["upload_url"])

    def test_r2_storage_presigned_urls_and_latest_apk_when_configured(self):
        fake_s3 = MagicMock()
        fake_s3.generate_presigned_url.side_effect = lambda op, Params, ExpiresIn: (
            f"https://acct123.r2.cloudflarestorage.com/{Params['Bucket']}/{Params['Key']}?op={op}&exp={ExpiresIn}"
        )

        configured_env = {
            "R2_ACCOUNT_ID": "acct123",
            "R2_ACCESS_KEY_ID": "key123",
            "R2_SECRET_ACCESS_KEY": "secret123",
            "R2_BUCKET_NAME": "vidyut-assets",
            "R2_PUBLIC_BASE_URL": "",
            "R2_APK_OBJECT_KEY": "releases/vidyut-latest.apk",
            "R2_APK_PUBLIC_URL": "",
        }
        with patch.dict(os.environ, configured_env), patch("boto3.client", return_value=fake_s3) as mock_client:
            self.assertTrue(r2_storage.is_r2_configured())
            self.assertEqual(
                r2_storage.get_r2_endpoint_url(),
                "https://acct123.r2.cloudflarestorage.com",
            )

            apk_resp = main.get_latest_apk_endpoint()
            self.assertTrue(apk_resp["configured"])
            self.assertIn("releases/vidyut-latest.apk", apk_resp["download_url"])
            self.assertIn("op=get_object", apk_resp["download_url"])

            presign_resp = main.presign_r2_upload(
                main.PresignUploadReq(
                    scope="notice_attachment",
                    filename="notice flyer.pdf",
                    content_type="application/pdf",
                ),
                _make_request("/api/storage/presign-upload", user={"user_id": "ACM", "role": "ClubOrganizer"}),
            )
            self.assertTrue(presign_resp["configured"])
            self.assertIn("op=put_object", presign_resp["upload_url"])
            self.assertIn("op=get_object", presign_resp["download_url"])
            self.assertIn("SVNIT/notice_attachment/ACM/", presign_resp["key"])

            mock_client.assert_called()
            _, kwargs = mock_client.call_args
            self.assertEqual(kwargs["endpoint_url"], "https://acct123.r2.cloudflarestorage.com")
            self.assertEqual(kwargs["region_name"], "auto")


if __name__ == "__main__":
    unittest.main()
