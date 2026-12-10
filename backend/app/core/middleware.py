"""HTTP middleware for request ID propagation, body bounds, access logging, & security headers."""

from __future__ import annotations

import logging
import re
import time
import uuid
from collections.abc import Awaitable, Callable

from fastapi import Request, Response, status
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

from app.core.config import get_settings
from app.core.logging import request_id_ctx, scrub_sensitive_text
from app.schemas.common import ErrorDetail, ErrorResponse

logger = logging.getLogger("app.access")

_SAFE_REQUEST_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_MUTATION_METHODS = frozenset({"POST", "PUT", "PATCH"})


def _extract_or_generate_request_id(header_value: str | None) -> str:
    """Validate inbound X-Request-ID to prevent log injection, or issue a new UUID4."""
    if header_value and _SAFE_REQUEST_ID_PATTERN.match(header_value.strip()):
        return header_value.strip()
    return str(uuid.uuid4())


def _apply_security_headers(
    response: Response,
    *,
    request_id: str,
    path: str,
    is_production: bool = False,
) -> None:
    response.headers["X-Request-ID"] = request_id
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Permissions-Policy"] = "geolocation=(), microphone=(), camera=()"
    if is_production:
        response.headers.setdefault(
            "Strict-Transport-Security",
            "max-age=31536000; includeSubDomains",
        )
    if path.startswith("/api/"):
        response.headers.setdefault(
            "Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'"
        )
        response.headers.setdefault("Cache-Control", "no-store")
        response.headers.setdefault("Pragma", "no-cache")


def _payload_too_large_response(
    *,
    max_bytes: int,
    request_id: str,
    path: str,
    is_production: bool = False,
) -> JSONResponse:
    envelope = ErrorResponse(
        error=ErrorDetail(
            code="PAYLOAD_TOO_LARGE",
            message=f"Request body exceeds maximum allowed size of {max_bytes} bytes.",
            details={"max_bytes": max_bytes},
            request_id=request_id,
        )
    )
    res = JSONResponse(
        status_code=status.HTTP_413_CONTENT_TOO_LARGE,
        content=envelope.model_dump(mode="json"),
    )
    _apply_security_headers(res, request_id=request_id, path=path, is_production=is_production)
    return res


class RequestContextMiddleware(BaseHTTPMiddleware):
    """Attach correlation IDs, enforce body size bounds, emit logs & apply security headers."""

    async def dispatch(
        self,
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        request_id = _extract_or_generate_request_id(request.headers.get("X-Request-ID"))
        token = request_id_ctx.set(request_id)
        request.state.request_id = request_id
        safe_path = scrub_sensitive_text(request.url.path)

        settings = getattr(request.app.state, "settings", None) or get_settings()
        is_production = settings.APP_ENV == "production"
        start = time.perf_counter()
        status_code = 500
        try:
            if request.method in _MUTATION_METHODS:
                content_type = (request.headers.get("content-type") or "").lower()
                is_multipart = content_type.startswith("multipart/form-data")
                max_bytes = (
                    int(settings.CSV_MAX_FILE_SIZE_BYTES) + 1_048_576
                    if is_multipart
                    else int(settings.API_MAX_JSON_BODY_BYTES)
                )
                content_length_raw = request.headers.get("content-length")
                if content_length_raw:
                    try:
                        content_length = int(content_length_raw)
                    except ValueError:
                        content_length = -1
                    if content_length > max_bytes:
                        res = _payload_too_large_response(
                            max_bytes=max_bytes,
                            request_id=request_id,
                            path=request.url.path,
                            is_production=is_production,
                        )
                        status_code = res.status_code
                        return res

                if not is_multipart:
                    chunks: list[bytes] = []
                    total_read = 0
                    async for chunk in request.stream():
                        total_read += len(chunk)
                        if total_read > max_bytes:
                            res = _payload_too_large_response(
                                max_bytes=max_bytes,
                                request_id=request_id,
                                path=request.url.path,
                                is_production=is_production,
                            )
                            status_code = res.status_code
                            return res
                        chunks.append(chunk)
                    request._body = b"".join(chunks)

            response = await call_next(request)
            status_code = response.status_code
        finally:
            duration_ms = round((time.perf_counter() - start) * 1000, 2)
            logger.info(
                "HTTP %s %s -> %s (%.2fms)",
                request.method,
                safe_path,
                status_code,
                duration_ms,
                extra={
                    "http_method": request.method,
                    "path": safe_path,
                    "status_code": status_code,
                    "duration_ms": duration_ms,
                    "client_host": request.client.host if request.client else None,
                },
            )
            request_id_ctx.reset(token)

        _apply_security_headers(
            response,
            request_id=request_id,
            path=request.url.path,
            is_production=is_production,
        )
        return response
