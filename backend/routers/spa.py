"""Health, root, and SPA static serving routes."""

import os
import time
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import APIRouter, FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


def _resolve_frontend_dist_dir() -> Optional[Path]:
    backend_dir = Path(__file__).resolve().parent.parent
    for candidate in (
        backend_dir / "frontend" / "dist",
        backend_dir.parent / "frontend" / "dist",
        Path("/home/site/wwwroot/frontend/dist"),
    ):
        if (candidate / "index.html").is_file():
            return candidate.resolve()
    return None


_FRONTEND_DIST_DIR = _resolve_frontend_dist_dir()
_NO_CACHE_HEADERS = {
    "Cache-Control": "no-cache, no-store, must-revalidate",
    "Pragma": "no-cache",
    "Expires": "0",
}


def _serve_dist_file_or_index(rel_path: str = "") -> FileResponse:
    if not _FRONTEND_DIST_DIR:
        raise HTTPException(status_code=404, detail="Frontend bundle not available.")
    cleaned = rel_path.lstrip("/")
    if cleaned:
        target = (_FRONTEND_DIST_DIR / cleaned).resolve()
        if str(target).startswith(str(_FRONTEND_DIST_DIR) + os.sep) and target.is_file():
            is_hashed_asset = cleaned.startswith("assets/")
            headers = (
                {"Cache-Control": "public, max-age=31536000, immutable"}
                if is_hashed_asset
                else _NO_CACHE_HEADERS
            )
            return FileResponse(path=str(target), headers=headers)
    return FileResponse(path=str(_FRONTEND_DIST_DIR / "index.html"), headers=_NO_CACHE_HEADERS)


@router.get("/")
def root():
    backend = get_backend(None, _backend)
    return {
        "status": "online",
        "app": "svnitcampus",
        "database_mode": "Cloud PostgreSQL (Pooled)" if backend["USE_POSTGRES"] else "Local SQLite (WAL)",
    }


@router.get("/api/health")
def health_check():
    backend = get_backend(None, _backend)
    backend["_maybe_schedule_db_init"]()
    with backend["_DB_INIT_STATE_LOCK"]:
        db_init_stage = backend["DB_INIT_STAGE"]
        db_init_error = backend["DB_INIT_ERROR"]
        db_init_attempts = backend["DB_INIT_ATTEMPTS"]
    return {
        "ok": True,
        "ts": int(time.time()),
        "status": "ok",
        "app": "svnitcampus",
        "database_mode": "Cloud PostgreSQL (Pooled)" if backend["USE_POSTGRES"] else "Local SQLite (WAL)",
        "db_initialized": backend["_DB_INITIALIZED"],
        "db_init_stage": db_init_stage,
        "db_init_error": db_init_error,
        "db_init_attempts": db_init_attempts,
    }


@router.get("/index.html", include_in_schema=False)
@router.get("/app", include_in_schema=False)
@router.get("/app/{full_path:path}", include_in_schema=False)
def serve_frontend_spa(full_path: str = ""):
    return _serve_dist_file_or_index(full_path)


@router.get("/sw.js", include_in_schema=False)
def serve_frontend_service_worker():
    return _serve_dist_file_or_index("sw.js")


@router.get("/manifest.json", include_in_schema=False)
def serve_frontend_manifest():
    return _serve_dist_file_or_index("manifest.json")


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    if _FRONTEND_DIST_DIR and (_FRONTEND_DIST_DIR / "assets").is_dir():
        app.mount("/assets", StaticFiles(directory=str(_FRONTEND_DIST_DIR / "assets")), name="frontend-assets")
    app.include_router(router)
