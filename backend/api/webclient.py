"""Minimal JSON/bytes HTTP GET for external lookups (LRCLIB, MusicBrainz, iTunes).

Uses ``urllib`` so no runtime dependency is added. A ``Transport`` returns
``(status, headers, body)`` and never raises for HTTP error statuses.
"""

from __future__ import annotations

import json
import os
import ssl
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from importlib.metadata import PackageNotFoundError, version
from typing import Any

Transport = Callable[[str, Mapping[str, str], float], tuple[int, Mapping[str, str], bytes]]

MAX_BODY_BYTES = 8 * 1024 * 1024


def _ssl_context() -> ssl.SSLContext:
    """Verify against certifi's CA bundle. The python.org macOS build ships without
    system root certificates, so the default context rejects every HTTPS server."""
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


_SSL = _ssl_context()


class ServiceUnavailable(Exception):
    """The service timed out, rate-limited us, or answered with a server error."""

    def __init__(self, message: str, retry_after_s: int | None = None) -> None:
        super().__init__(message)
        self.retry_after_s = retry_after_s


def user_agent() -> str:
    try:
        v = version("lossless-studio")
    except PackageNotFoundError:
        v = "0.1.0"
    contact = os.environ.get("LOSSLESS_CONTACT", "").strip()
    return f"LosslessStudio/{v}" + (f" ( {contact} )" if contact else "")


def urllib_transport(url: str, headers: Mapping[str, str], timeout_s: float) -> tuple[int, Mapping[str, str], bytes]:
    req = urllib.request.Request(url, headers=dict(headers))
    try:
        with urllib.request.urlopen(req, timeout=timeout_s, context=_SSL) as res:  # noqa: S310 - fixed https hosts
            return res.status, dict(res.headers), res.read(MAX_BODY_BYTES + 1)
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers or {}), exc.read(MAX_BODY_BYTES + 1) if exc.fp else b""
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise ServiceUnavailable(f"could not connect: {getattr(exc, 'reason', exc)}") from exc


def retry_after(headers: Mapping[str, str], default: int = 5) -> int:
    for k, v in headers.items():
        if k.lower() == "retry-after":
            try:
                return max(0, int(float(v)))
            except ValueError:
                break
    return default


def check_status(status: int, headers: Mapping[str, str], service: str) -> None:
    """Raise ``ServiceUnavailable`` for 429, 5xx and other non-404 errors."""
    if status in (429, 503):
        raise ServiceUnavailable(f"{service} is busy", retry_after(headers))
    if status >= 400 and status != 404:
        raise ServiceUnavailable(f"{service} answered {status}")


def parse_json(body: bytes, service: str) -> Any:
    try:
        return json.loads(body)
    except ValueError as exc:
        raise ServiceUnavailable(f"{service} sent an invalid response") from exc
