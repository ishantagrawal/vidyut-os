import base64
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
from fastapi import HTTPException

os.environ.setdefault("DATABASE_URL", "")
_test_db_dir = tempfile.TemporaryDirectory(prefix="vidyut-mobilefacenet-")
os.environ.setdefault("DB_FILE", os.path.join(_test_db_dir.name, "test.db"))
os.environ.setdefault("AUTH_SECRET", "unit-test-secret-with-at-least-32-characters")

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
import main


class MobileFaceNetModelTests(unittest.TestCase):
    def tearDown(self):
        main._face_embedding_session.cache_clear()

    def test_real_mobilefacenet_model_loads_and_generates_128d_embedding(self):
        main._face_embedding_session.cache_clear()
        model_path = main._resolve_face_embedding_model_path()
        self.assertTrue(model_path.is_file(), f"Missing model file: {model_path}")
        self.assertTrue((model_path.parent / "mobile_facenet.data").is_file())

        session = main._face_embedding_session()
        dummy_rgb = np.full((112, 112, 3), 128, dtype=np.float32) / 255.0
        tensor = np.transpose(dummy_rgb, (2, 0, 1))[None, ...]
        feeds = {meta.name: tensor for meta in session.get_inputs()}
        outputs = session.run([session.get_outputs()[0].name], feeds)
        raw_embeddings = np.asarray(outputs[0], dtype=np.float32)
        self.assertEqual(raw_embeddings.shape, (2, 128))
        self.assertTrue(np.isfinite(raw_embeddings).all())

        # Also exercise full _compute_enrollment_embedding + _verify_embedding pipeline
        dummy_bgr = cv2.cvtColor(np.full((112, 112, 3), 128, dtype=np.uint8), cv2.COLOR_RGB2BGR)
        ok, encoded = cv2.imencode(".jpg", dummy_bgr)
        self.assertTrue(ok)
        image_b64 = "data:image/jpeg;base64," + base64.b64encode(encoded).decode("ascii")

        encrypted = main._compute_enrollment_embedding(image_b64)
        vector = np.frombuffer(
            main._embedding_cipher().decrypt(encrypted.encode("ascii")),
            dtype=np.float32,
        )
        self.assertEqual(vector.shape, (128,))
        self.assertTrue(np.isfinite(vector).all())
        self.assertAlmostEqual(float(np.linalg.norm(vector)), 1.0, places=5)
        self.assertTrue(main._verify_embedding(vector.tolist(), encrypted))

    def test_missing_external_weights_logs_and_raises_503(self):
        main._face_embedding_session.cache_clear()
        src_onnx = main._resolve_face_embedding_model_path()
        with tempfile.TemporaryDirectory(prefix="vidyut-missing-weights-") as tmpdir:
            isolated_onnx = Path(tmpdir) / "mobilefacenet.onnx"
            shutil.copy2(src_onnx, isolated_onnx)
            with patch.dict(os.environ, {"FACE_EMBEDDING_MODEL_PATH": str(isolated_onnx)}):
                with self.assertLogs(main.logger, level="ERROR") as logs:
                    with self.assertRaises(HTTPException) as ctx:
                        main._face_embedding_session()
            self.assertEqual(ctx.exception.status_code, 503)
            self.assertTrue(any("mobile_facenet.data" in msg for msg in logs.output))
