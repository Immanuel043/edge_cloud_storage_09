"""
Per-route rate limiting backed by Redis.

Each limiter is a FastAPI dependency (``Depends(create_rate_limiter(...))``)
that counts requests in a fixed window with one atomic Lua script on the
rate-limit Redis DB. Buckets are keyed by caller identity, HTTP method and
the matched endpoint, so they hold across workers and do not depend
on how FastAPI lays out included routers.

This replaces fastapi-limiter, which located the route by scanning the flat
``app.routes`` list; newer FastAPI nests included routers and that lookup
fails on every request.
"""

import logging
from typing import Any, Awaitable, Callable, Optional

import jwt
from fastapi import Request, Response
from jwt import PyJWTError as JWTError
from slowapi.util import get_remote_address

from ..config import settings

logger = logging.getLogger(__name__)


class RateLimitConfig:
    """Rate limit configurations for different endpoint types"""

    # Public endpoints (stricter limits)
    PUBLIC = {"times": 20, "minutes": 1}

    # Authentication endpoints
    AUTH_LOGIN = {"times": 5, "minutes": 1}  # 5/minute
    AUTH_REGISTER = {"times": 3, "hours": 1}  # 3/hour
    AUTH_PASSWORD_RESET = {"times": 3, "hours": 1}
    AUTH_REFRESH_TOKEN = {"times": 10, "minutes": 1}

    # File operations (user-based)
    FILE_UPLOAD = {"times": 100, "hours": 1}  # For upload init
    CHUNK_UPLOAD = {"times": 5000, "hours": 1}  # For chunk uploads (large files need many chunks)
    FILE_DOWNLOAD = {"times": 200, "hours": 1}
    FILE_DELETE = {"times": 100, "hours": 1}
    FILE_LIST = {"times": 500, "hours": 1}
    FILE_UPDATE = {"times": 100, "hours": 1}

    # Search operations
    SEARCH = {"times": 100, "hours": 1}
    ADVANCED_SEARCH = {"times": 50, "hours": 1}

    # API endpoints (read operations)
    API_READ = {"times": 500, "hours": 1}
    API_WRITE = {"times": 100, "hours": 1}
    API_HEAVY = {"times": 50, "hours": 1}

    # Sharing operations
    SHARE_CREATE = {"times": 50, "hours": 1}
    SHARE_ACCESS = {"times": 1000, "hours": 1}

    # ML operations (resource-intensive)
    ML_PREDICTION = {"times": 100, "hours": 1}
    ML_ANALYSIS = {"times": 50, "hours": 1}

    # Admin endpoints
    ADMIN = {"times": 1000, "hours": 1}

    # WebSocket connections
    WEBSOCKET_CONNECT = {"times": 10, "minutes": 1}

    # OAuth endpoints
    OAUTH_LOGIN = {"times": 10, "minutes": 1}
    OAUTH_CALLBACK = {"times": 20, "minutes": 1}


def _real_client_ip(request: Request) -> str:
    """
    Resolve the real client IP behind the nginx proxy.

    nginx sets X-Real-IP to $remote_addr (overwriting any client-sent value),
    so it is NOT spoofable through this proxy. X-Forwarded-For is
    $proxy_add_x_forwarded_for (appends to client-sent value) and MUST NOT
    be trusted as the first hop.
    """
    xri = request.headers.get("x-real-ip")
    if xri:
        xri = xri.strip()
        if xri:
            return xri
    return get_remote_address(request)


def _bearer_from_header(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    parts = value.split(None, 1)
    if len(parts) == 2 and parts[0].lower() == "bearer":
        return parts[1].strip()
    return None


async def get_ip_identifier(request: Request) -> str:
    """IP-only identifier. Use for unauthenticated endpoints (login/register/reset)."""
    return f"ip:{_real_client_ip(request)}"


async def get_user_or_ip_identifier(request: Request) -> str:
    """
    User-aware identifier for authenticated endpoints.

    Decodes the JWT signature-only (no DB lookups, no blocklist checks —
    the limiter fires on every request and must stay cheap). A forged token
    cannot pass signature verification without SECRET_KEY, so isolating by
    `sub` is safe for bucketing. Typed tokens (download/password_reset/
    registration) are rejected so they fall through to IP scoping.
    """
    token = (
        request.cookies.get("access_token")
        or _bearer_from_header(request.headers.get("authorization"))
        or request.query_params.get("token")
    )
    if token:
        try:
            payload = jwt.decode(token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM])
            if payload.get("type") is None:
                sub = payload.get("sub")
                if sub:
                    return f"user:{sub}"
        except JWTError:
            pass
    return f"ip:{_real_client_ip(request)}"


# Back-compat alias (no external consumers currently).
get_user_identifier = get_user_or_ip_identifier


async def rate_limit_callback(request: Request, response: Response, pexpire: int):
    """
    Custom callback for rate limit exceeded responses.

    This callback is called when rate limits are exceeded and provides
    proper error responses with rate limit information.

    Args:
        request: FastAPI request object
        response: FastAPI response object
        pexpire: Milliseconds until rate limit resets
    """
    from fastapi import HTTPException

    # Calculate retry_after in seconds
    retry_after = int(pexpire / 1000) if pexpire else 60

    # Log rate limit hit
    client_ip = request.client.host if request.client else "unknown"
    logger.warning(
        f"Rate limit exceeded for {request.url.path} "
        f"from {client_ip} "
        f"(retry after {retry_after}s)"
    )

    # Set rate limit headers
    response.headers["Retry-After"] = str(retry_after)
    response.headers["X-RateLimit-Reset"] = str(int(pexpire / 1000))

    raise HTTPException(
        status_code=429,
        detail={
            "error": "rate_limit_exceeded",
            "message": "Too many requests. Please try again later.",
            "retry_after": retry_after,
        },
    )


# Fixed window: the first hit in a window sets its expiry. Returns 0 when the
# request is allowed, otherwise the milliseconds left in the window.
_LUA_FIXED_WINDOW = """
local current = redis.call('INCR', KEYS[1])
if current == 1 then
    redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
if current > tonumber(ARGV[1]) then
    local ttl = redis.call('PTTL', KEYS[1])
    if ttl < 0 then
        redis.call('PEXPIRE', KEYS[1], ARGV[2])
        ttl = tonumber(ARGV[2])
    end
    return ttl
end
return 0
"""

_KEY_PREFIX = "ratelimit"
_redis: Any = None
_script: Any = None


def init_rate_limiter(redis_client: Any) -> None:
    """Point every route limiter at ``redis_client`` (the rate-limit DB)."""
    global _redis, _script
    _redis = redis_client
    _script = redis_client.register_script(_LUA_FIXED_WINDOW)


def close_rate_limiter() -> None:
    """Detach from Redis. The client itself is closed by ``close_redis``."""
    global _redis, _script
    _redis = None
    _script = None


def _route_key(request: Request) -> str:
    """Stable id of the matched route: endpoint function + route template.

    With nested routers ``scope["route"].path`` is only the innermost
    router's part (``/files/{file_id}``), so the endpoint's import path is
    what makes the key unique; the template keeps keys readable. Both are
    the same in every worker, unlike ``id()`` of the limiter.
    """
    endpoint = request.scope.get("endpoint")
    route = request.scope.get("route")
    template = getattr(route, "path_format", None) or getattr(route, "path", None)
    if endpoint is None:
        return template or request.scope.get("path", "")
    name = f"{endpoint.__module__}.{getattr(endpoint, '__qualname__', endpoint)}"
    return f"{name}:{template}" if template else name


class RateLimiter:
    """FastAPI dependency allowing ``times`` requests per window per caller."""

    def __init__(
        self,
        times: int = 1,
        milliseconds: int = 0,
        seconds: int = 0,
        minutes: int = 0,
        hours: int = 0,
        identifier: Optional[Callable[[Request], Awaitable[str]]] = None,
        callback: Optional[Callable[[Request, Response, int], Awaitable[Any]]] = None,
    ):
        self.times = times
        self.window_ms = milliseconds + 1000 * seconds + 60_000 * minutes + 3_600_000 * hours
        if times < 1 or self.window_ms <= 0:
            raise ValueError("rate limit needs times >= 1 and a positive window")
        self.identifier = identifier or get_user_or_ip_identifier
        self.callback = callback or rate_limit_callback

    async def __call__(self, request: Request, response: Response):
        if _script is None:
            raise RuntimeError("rate limiter not initialised; call init_rate_limiter()")
        caller = await self.identifier(request)
        key = (
            f"{_KEY_PREFIX}:{caller}:{request.method}:{_route_key(request)}"
            f":{self.times}/{self.window_ms}"
        )
        pexpire = int(await _script(keys=[key], args=[self.times, self.window_ms]))
        if pexpire:
            return await self.callback(request, response, pexpire)


def create_rate_limiter(**kwargs) -> RateLimiter:
    """User-scoped limiter for authenticated routes (IP fallback when no token)."""
    return RateLimiter(
        **kwargs,
        identifier=get_user_or_ip_identifier,
        callback=rate_limit_callback,
    )


def create_ip_rate_limiter(**kwargs) -> RateLimiter:
    """IP-only limiter. Use for unauthenticated routes (login/register/reset)
    where an authenticated caller must not share the bucket with themselves
    across sessions or with other users at the same IP."""
    return RateLimiter(
        **kwargs,
        identifier=get_ip_identifier,
        callback=rate_limit_callback,
    )


# Pre-configured rate limiters for common use cases
auth_login_limiter = lambda: create_ip_rate_limiter(**RateLimitConfig.AUTH_LOGIN)
auth_register_limiter = lambda: create_ip_rate_limiter(**RateLimitConfig.AUTH_REGISTER)
auth_password_reset_limiter = lambda: create_ip_rate_limiter(**RateLimitConfig.AUTH_PASSWORD_RESET)
file_upload_limiter = lambda: create_rate_limiter(**RateLimitConfig.FILE_UPLOAD)
file_download_limiter = lambda: create_rate_limiter(**RateLimitConfig.FILE_DOWNLOAD)
api_read_limiter = lambda: create_rate_limiter(**RateLimitConfig.API_READ)
api_write_limiter = lambda: create_rate_limiter(**RateLimitConfig.API_WRITE)


__all__ = [
    "RateLimitConfig",
    "RateLimiter",
    "init_rate_limiter",
    "close_rate_limiter",
    "create_rate_limiter",
    "create_ip_rate_limiter",
    "get_user_identifier",
    "get_user_or_ip_identifier",
    "get_ip_identifier",
    "rate_limit_callback",
    "auth_login_limiter",
    "auth_register_limiter",
    "auth_password_reset_limiter",
    "file_upload_limiter",
    "file_download_limiter",
    "api_read_limiter",
    "api_write_limiter",
]
