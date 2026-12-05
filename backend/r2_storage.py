"""Cloudflare R2 object storage helper with safe no-op fallback when unconfigured."""

import os
from typing import Any, Dict, Optional


def _env(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


def r2_config() -> Dict[str, str]:
    return {
        "account_id": _env("R2_ACCOUNT_ID"),
        "access_key_id": _env("R2_ACCESS_KEY_ID"),
        "secret_access_key": _env("R2_SECRET_ACCESS_KEY"),
        "bucket_name": _env("R2_BUCKET_NAME"),
        "public_base_url": _env("R2_PUBLIC_BASE_URL").rstrip("/"),
        "apk_object_key": _env("R2_APK_OBJECT_KEY", "releases/vidyut-latest.apk").lstrip("/"),
        "apk_public_url": _env("R2_APK_PUBLIC_URL"),
    }


def is_r2_configured() -> bool:
    cfg = r2_config()
    return bool(
        cfg["account_id"]
        and cfg["access_key_id"]
        and cfg["secret_access_key"]
        and cfg["bucket_name"]
    )


def get_r2_endpoint_url(account_id: Optional[str] = None) -> str:
    acct = (account_id if account_id is not None else r2_config()["account_id"]).strip()
    return f"https://{acct}.r2.cloudflarestorage.com"


def get_r2_client() -> Any:
    if not is_r2_configured():
        return None
    import boto3
    from botocore.config import Config

    cfg = r2_config()
    return boto3.client(
        "s3",
        endpoint_url=get_r2_endpoint_url(cfg["account_id"]),
        aws_access_key_id=cfg["access_key_id"],
        aws_secret_access_key=cfg["secret_access_key"],
        region_name="auto",
        config=Config(signature_version="s3v4"),
    )


def generate_presigned_get_url(object_key: str, expires_in: int = 3600) -> Optional[str]:
    clean_key = str(object_key or "").strip().lstrip("/")
    if not clean_key or not is_r2_configured():
        return None
    client = get_r2_client()
    cfg = r2_config()
    return client.generate_presigned_url(
        "get_object",
        Params={"Bucket": cfg["bucket_name"], "Key": clean_key},
        ExpiresIn=max(60, int(expires_in)),
    )


def generate_presigned_put_url(
    object_key: str,
    content_type: str = "application/octet-stream",
    expires_in: int = 900,
) -> Optional[Dict[str, Any]]:
    clean_key = str(object_key or "").strip().lstrip("/")
    if not clean_key or not is_r2_configured():
        return None
    client = get_r2_client()
    cfg = r2_config()
    ttl = max(60, int(expires_in))
    upload_url = client.generate_presigned_url(
        "put_object",
        Params={
            "Bucket": cfg["bucket_name"],
            "Key": clean_key,
            "ContentType": content_type or "application/octet-stream",
        },
        ExpiresIn=ttl,
    )
    return {
        "upload_url": upload_url,
        "key": clean_key,
        "bucket": cfg["bucket_name"],
        "expires_in": ttl,
    }


def resolve_object_url(object_key: str, expires_in: int = 3600) -> Optional[str]:
    clean_key = str(object_key or "").strip().lstrip("/")
    if not clean_key or not is_r2_configured():
        return None
    cfg = r2_config()
    if cfg["public_base_url"]:
        return f"{cfg['public_base_url']}/{clean_key}"
    return generate_presigned_get_url(clean_key, expires_in=expires_in)


def upload_object(
    object_key: str,
    data: bytes,
    content_type: str = "application/octet-stream",
    metadata: Optional[Dict[str, str]] = None,
) -> Optional[Dict[str, Any]]:
    clean_key = str(object_key or "").strip().lstrip("/")
    if not clean_key or not is_r2_configured():
        return None
    client = get_r2_client()
    cfg = r2_config()
    put_kwargs: Dict[str, Any] = {
        "Bucket": cfg["bucket_name"],
        "Key": clean_key,
        "Body": data,
        "ContentType": content_type or "application/octet-stream",
    }
    if metadata:
        put_kwargs["Metadata"] = {str(k): str(v) for k, v in metadata.items()}
    client.put_object(**put_kwargs)
    return {
        "key": clean_key,
        "bucket": cfg["bucket_name"],
        "url": resolve_object_url(clean_key),
    }


def get_latest_apk_download_url(expires_in: int = 3600) -> Optional[str]:
    cfg = r2_config()
    if cfg["apk_public_url"]:
        return cfg["apk_public_url"]
    if not is_r2_configured():
        return None
    return resolve_object_url(cfg["apk_object_key"], expires_in=expires_in)
