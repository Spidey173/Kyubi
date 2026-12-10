"""Thread-safe bounded TTL/LRU caches for immutable and rarely-changing backend data."""

from __future__ import annotations

import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Callable
from typing import Any, Generic, TypeVar

K = TypeVar("K")
V = TypeVar("V")


class TTLCache(Generic[K, V]):
    """Thread-safe bounded LRU cache with monotonic TTL expiration and hit/miss metrics."""

    def __init__(self, *, maxsize: int = 256, ttl_seconds: float = 60.0) -> None:
        if maxsize < 1:
            raise ValueError("maxsize must be >= 1")
        if ttl_seconds <= 0:
            raise ValueError("ttl_seconds must be > 0")
        self._maxsize = maxsize
        self._ttl_seconds = ttl_seconds
        self._lock = threading.Lock()
        self._store: OrderedDict[K, tuple[float, V]] = OrderedDict()
        self._hits = 0
        self._misses = 0

    def get(self, key: K) -> V | None:
        now = time.monotonic()
        with self._lock:
            entry = self._store.get(key)
            if entry is None:
                self._misses += 1
                return None
            expires_at, value = entry
            if now >= expires_at:
                self._store.pop(key, None)
                self._misses += 1
                return None
            self._store.move_to_end(key)
            self._hits += 1
            return value

    def set(self, key: K, value: V) -> None:
        expires_at = time.monotonic() + self._ttl_seconds
        with self._lock:
            self._store[key] = (expires_at, value)
            self._store.move_to_end(key)
            while len(self._store) > self._maxsize:
                self._store.popitem(last=False)

    def delete(self, key: K) -> None:
        with self._lock:
            self._store.pop(key, None)

    def invalidate_where(self, predicate: Callable[[K], bool]) -> int:
        with self._lock:
            keys_to_remove = [k for k in self._store if predicate(k)]
            for k in keys_to_remove:
                self._store.pop(k, None)
            return len(keys_to_remove)

    def clear(self) -> None:
        with self._lock:
            self._store.clear()
            self._hits = 0
            self._misses = 0

    def stats(self) -> dict[str, int | float]:
        with self._lock:
            return {
                "size": len(self._store),
                "maxsize": self._maxsize,
                "ttl_seconds": self._ttl_seconds,
                "hits": self._hits,
                "misses": self._misses,
            }


# Rarely-changing user workspace/project role profile (/auth/me); invalidated on mutations.
auth_profile_cache: TTLCache[uuid.UUID, Any] = TTLCache(maxsize=512, ttl_seconds=60.0)

# Immutable Parquet DuckDB DESCRIBE tuples keyed by (resolved_path, size, mtime_ns, ino).
parquet_schema_cache: TTLCache[tuple[str, int, int, int], tuple[tuple[str, str], ...]] = TTLCache(
    maxsize=256,
    ttl_seconds=3600.0,
)

# Local filesystem SHA-256 metadata keyed by (resolved_path, size, mtime_ns, ino).
storage_metadata_cache: TTLCache[tuple[str, int, int, int], Any] = TTLCache(
    maxsize=512,
    ttl_seconds=3600.0,
)


def invalidate_auth_profile(user_id: uuid.UUID) -> None:
    """Evict a single user's cached /auth/me role profile."""
    auth_profile_cache.delete(user_id)


def clear_auth_profile_cache() -> None:
    """Evict all cached /auth/me role profiles (e.g., on workspace/project rename or archive)."""
    auth_profile_cache.clear()


def clear_all_caches() -> None:
    """Clear all process-local TTL/LRU caches (used in tests and shutdown)."""
    auth_profile_cache.clear()
    parquet_schema_cache.clear()
    storage_metadata_cache.clear()
