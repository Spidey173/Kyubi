"""Unit tests verifying bounded TTL/LRU caching and safe invalidation for rarely-changing data."""

from __future__ import annotations

import io
import time
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import duckdb
from app.core.cache import (
    TTLCache,
    auth_profile_cache,
    clear_all_caches,
    parquet_schema_cache,
    storage_metadata_cache,
)
from app.core.config import Settings
from app.models.enums import ProjectRole, UserStatus, WorkspaceRole
from app.schemas.auth import RegisterRequest
from app.services.analytics_source import inspect_parquet_descriptors
from app.services.auth_service import get_current_user_profile, register_user
from app.services.permission_service import ActorIdentity
from app.services.project_service import ProjectService
from app.services.workspace_service import WorkspaceService
from app.storage.local import LocalFilesystemStorage
from sqlalchemy import event
from sqlalchemy.orm import Session


@contextmanager
def count_sql_statements(db: Session) -> Generator[list[str], None, None]:
    statements: list[str] = []
    engine = db.get_bind()

    def _before_cursor_execute(
        conn, cursor, statement, parameters, context, executemany  # noqa: ANN001
    ) -> None:
        normalized = statement.strip().upper()
        if normalized.startswith(("BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE", "PRAGMA")):
            return
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _before_cursor_execute)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", _before_cursor_execute)


def test_ttl_cache_lru_eviction_ttl_and_predicate_invalidation() -> None:
    cache: TTLCache[str, int] = TTLCache(maxsize=2, ttl_seconds=0.05)

    assert cache.get("a") is None
    cache.set("a", 1)
    cache.set("b", 2)
    # Touch "a" so "b" becomes least-recently-used.
    assert cache.get("a") == 1
    cache.set("c", 3)

    assert cache.get("b") is None
    assert cache.get("a") == 1
    assert cache.get("c") == 3

    removed = cache.invalidate_where(lambda k: k == "a")
    assert removed == 1
    assert cache.get("a") is None

    # Wait for TTL expiration.
    time.sleep(0.06)
    assert cache.get("c") is None

    stats = cache.stats()
    assert stats["size"] == 0
    assert stats["hits"] >= 3
    assert stats["misses"] >= 4


def test_local_storage_metadata_cache_hits_and_detects_on_disk_tampering(tmp_path: Path) -> None:
    clear_all_caches()
    storage = LocalFilesystemStorage(tmp_path)
    saved = storage.save_stream("ws/proj/data.parquet", io.BytesIO(b"immutable-parquet-bytes"))

    # save_stream warms the cache, so get_metadata should hit without re-hashing.
    with patch(
        "app.storage.local.hashlib.sha256",
        side_effect=AssertionError("should not re-hash"),
    ):
        meta1 = storage.get_metadata("ws/proj/data.parquet")
        meta2 = storage.get_metadata("ws/proj/data.parquet")

    assert meta1.sha256 == saved.sha256
    assert meta2.sha256 == saved.sha256
    assert storage_metadata_cache.stats()["hits"] >= 2

    # Tampering with the file on disk changes size/mtime -> cache miss & fresh SHA-256.
    file_path = tmp_path / "ws" / "proj" / "data.parquet"
    file_path.write_bytes(b"tampered-parquet-payload-different-size")

    tampered = storage.get_metadata("ws/proj/data.parquet")
    assert tampered.sha256 != saved.sha256
    assert tampered.size_bytes == len(b"tampered-parquet-payload-different-size")

    # Deleting the key evicts cached entries for that path.
    storage.delete("ws/proj/data.parquet")
    assert storage_metadata_cache.stats()["size"] == 0


def test_parquet_schema_cache_avoids_repeated_duckdb_describe(tmp_path: Path) -> None:
    clear_all_caches()
    parquet_path = tmp_path / "sample.parquet"
    conn = duckdb.connect(":memory:")
    try:
        conn.execute(
            f"COPY (SELECT 1::BIGINT AS order_id, 42.5::DOUBLE AS amount, 'paid' AS status) "
            f"TO '{parquet_path}' (FORMAT PARQUET)"
        )

        # First inspection populates parquet_schema_cache via DuckDB DESCRIBE.
        descriptors1, by_name1 = inspect_parquet_descriptors(conn, parquet_path, [])
        assert [d.name for d in descriptors1] == ["order_id", "amount", "status"]
        assert by_name1["amount"].is_numeric
        assert parquet_schema_cache.stats()["misses"] == 1

        # Second inspection must hit cache without calling conn.execute.
        class _FailIfExecuted:
            def execute(self, *args, **kwargs):  # noqa: ANN002, ANN003
                raise AssertionError("DuckDB DESCRIBE should not run on cache hit")

        descriptors2, _ = inspect_parquet_descriptors(
            _FailIfExecuted(),  # type: ignore[arg-type]
            parquet_path,
            [{"name": "order_id", "inferred_type": "INTEGER", "is_identifier_like": True}],
        )
        assert [d.name for d in descriptors2] == ["order_id", "amount", "status"]
        assert descriptors2[0].is_identifier_like is True
        assert parquet_schema_cache.stats()["hits"] == 1

        # Replacing the Parquet file with a new schema invalidates via (size, mtime_ns, ino).
        conn.execute(
            f"COPY (SELECT 1::BIGINT AS order_id, 42.5::DOUBLE AS amount, "
            f"'paid' AS status, 'US' AS region) TO '{parquet_path}' (FORMAT PARQUET)"
        )
        descriptors3, _ = inspect_parquet_descriptors(conn, parquet_path, [])
        assert [d.name for d in descriptors3] == ["order_id", "amount", "status", "region"]
    finally:
        conn.close()


def test_auth_profile_cache_zero_sql_hit_and_mutation_invalidation(
    db_session: Session, test_settings: Settings
) -> None:
    clear_all_caches()
    owner_auth = register_user(
        db_session,
        test_settings,
        RegisterRequest(
            email="cache-owner@example.com",
            full_name="Cache Owner",
            password="StrongPassword123!",
        ),
    )
    teammate_auth = register_user(
        db_session,
        test_settings,
        RegisterRequest(
            email="cache-teammate@example.com",
            full_name="Cache Teammate",
            password="StrongPassword123!",
        ),
    )
    owner = owner_auth.user
    teammate = teammate_auth.user
    owner_actor = ActorIdentity(
        user_id=owner.id,
        email=owner.email,
        full_name=owner.full_name,
        status=UserStatus.ACTIVE,
        auth_mode="jwt",
    )

    # First call hits the database and populates auth_profile_cache.
    with count_sql_statements(db_session) as first_queries:
        profile1 = get_current_user_profile(db_session, owner.id)
    assert len(first_queries) >= 1
    assert profile1.workspaces == []
    assert auth_profile_cache.stats()["misses"] >= 1

    # Mutating the returned copy must not poison the cached object.
    profile1.full_name = "Tampered In Memory"

    # Second call is served from cache with 0 SQL statements.
    with count_sql_statements(db_session) as cached_queries:
        profile2 = get_current_user_profile(db_session, owner.id)
    assert cached_queries == []
    assert profile2.full_name == "Cache Owner"
    assert auth_profile_cache.stats()["hits"] >= 1

    # Creating a workspace invalidates the owner's cached profile.
    ws = WorkspaceService.create_workspace(db_session, owner_actor, name="Cached Ops")
    profile3 = get_current_user_profile(db_session, owner.id)
    assert len(profile3.workspaces) == 1
    assert profile3.workspaces[0].workspace_name == "Cached Ops"

    # Renaming the workspace invalidates cached profiles across members.
    WorkspaceService.update_workspace(db_session, owner_actor, ws.id, name="Renamed Ops")
    profile4 = get_current_user_profile(db_session, owner.id)
    assert profile4.workspaces[0].workspace_name == "Renamed Ops"

    # Warm teammate's profile cache, then add teammate to workspace & project.
    teammate_before = get_current_user_profile(db_session, teammate.id)
    assert teammate_before.workspaces == []

    WorkspaceService.add_member(
        db_session,
        owner_actor,
        ws.id,
        email=teammate.email,
        workspace_role=WorkspaceRole.MEMBER,
    )
    teammate_after_ws = get_current_user_profile(db_session, teammate.id)
    assert len(teammate_after_ws.workspaces) == 1
    assert teammate_after_ws.workspaces[0].role == WorkspaceRole.MEMBER.value

    project = ProjectService.create_project(db_session, owner_actor, ws.id, name="Revenue Core")
    ProjectService.add_member(
        db_session,
        owner_actor,
        project.id,
        user_id=teammate.id,
        role=ProjectRole.VIEWER,
    )
    teammate_after_proj = get_current_user_profile(db_session, teammate.id)
    assert len(teammate_after_proj.projects) == 1
    assert teammate_after_proj.projects[0].role == ProjectRole.VIEWER.value

    # Promoting teammate invalidates their cached profile immediately.
    ProjectService.update_member(
        db_session,
        owner_actor,
        project.id,
        teammate.id,
        role=ProjectRole.EDITOR,
    )
    teammate_promoted = get_current_user_profile(db_session, teammate.id)
    assert teammate_promoted.projects[0].role == ProjectRole.EDITOR.value

    # Renaming the project invalidates cached profiles across members.
    ProjectService.update_project(db_session, owner_actor, project.id, name="Revenue v2")
    teammate_renamed = get_current_user_profile(db_session, teammate.id)
    assert teammate_renamed.projects[0].project_name == "Revenue v2"
