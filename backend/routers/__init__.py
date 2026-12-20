"""Shared helpers for modular FastAPI routers."""

from typing import Any, Dict, Optional


def get_backend(request: Any, fallback: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Resolve the shared main globals dict, falling back for bare Request mocks."""
    if request is not None:
        try:
            app = request.app
        except (AttributeError, KeyError):
            app = None
        state = getattr(app, "state", None) if app is not None else None
        backend = getattr(state, "router_backend", None) if state is not None else None
        if isinstance(backend, dict):
            return backend
    if fallback is not None:
        return fallback
    raise RuntimeError("Router backend is not installed.")
