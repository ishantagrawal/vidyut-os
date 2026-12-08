import base64
import json
import os
import sys
from email.message import EmailMessage
from unittest.mock import MagicMock, Mock, patch

import pytest
from fastapi import HTTPException

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
import attendance_v2


def _message():
    message = EmailMessage()
    message["From"] = "Vidyut OS <reports@example.com>"
    message["To"] = "faculty@example.com"
    message["Subject"] = "Attendance report"
    message.set_content("The report is attached.")
    message.add_attachment(b"%PDF-test", maintype="application", subtype="pdf", filename="report.pdf")
    return message


def test_smtp_uses_standard_environment_variable_names():
    smtp = MagicMock()
    smtp_context = smtp.return_value.__enter__.return_value
    with patch.dict(os.environ, {
        "SMTP_HOST": "smtp.example.com",
        "SMTP_PORT": "587",
        "SMTP_USER": "faculty@example.com",
        "SMTP_PASS": "app-password",
        "SMTP_FROM": "reports@example.com",
        "RESEND_API_KEY": "",
    }, clear=False), patch.object(attendance_v2.smtplib, "SMTP", smtp):
        assert attendance_v2._send_email(_message())

    smtp.assert_called_once_with("smtp.example.com", 587, timeout=20)
    smtp_context.starttls.assert_called_once_with()
    smtp_context.login.assert_called_once_with("faculty@example.com", "app-password")
    smtp_context.send_message.assert_called_once()


def test_resend_includes_pdf_attachment_as_base64():
    response = Mock()
    response.status = 200
    response_context = Mock()
    response_context.__enter__ = Mock(return_value=response)
    response_context.__exit__ = Mock(return_value=False)
    with patch.dict(os.environ, {
        "RESEND_API_KEY": "test-key",
        "SMTP_FROM": "reports@example.com",
        "SMTP_HOST": "",
    }, clear=False), patch.object(attendance_v2, "urlopen", return_value=response_context) as urlopen:
        assert attendance_v2._send_email(_message())

    request = urlopen.call_args.args[0]
    payload = json.loads(request.data)
    assert payload["to"] == ["faculty@example.com"]
    assert payload["attachments"] == [{
        "filename": "report.pdf",
        "content": base64.b64encode(b"%PDF-test").decode("ascii"),
        "content_type": "application/pdf",
    }]
    assert request.headers["Authorization"] == "Bearer test-key"


def test_development_verification_without_provider_does_not_send_email():
    with patch.dict(os.environ, {
        "ENV": "development",
        "SMTP_HOST": "",
        "SMTP_FROM": "",
        "SMTP_FROM_EMAIL": "",
        "RESEND_API_KEY": "",
    }, clear=False):
        assert attendance_v2._send_report_email_verification("faculty@example.com", "123456") is False


def test_non_development_verification_requires_a_provider():
    with patch.dict(os.environ, {
        "ENV": "production",
        "SMTP_HOST": "",
        "SMTP_FROM": "",
        "SMTP_FROM_EMAIL": "",
        "RESEND_API_KEY": "",
    }, clear=False), pytest.raises(HTTPException) as error:
        attendance_v2._send_report_email_verification("faculty@example.com", "123456")

    assert error.value.status_code == 503
