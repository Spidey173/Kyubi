"""Unit tests for environment-driven application configuration."""

from __future__ import annotations

import pytest
from app.core.config import Settings
from pydantic import ValidationError


def test_default_settings_do_not_expose_production_debug(monkeypatch: pytest.MonkeyPatch) -> None:
    for var in ("APP_ENV", "DEBUG", "API_V1_PREFIX", "STORAGE_BACKEND"):
        monkeypatch.delenv(var, raising=False)
    settings = Settings(_env_file=None)
    assert settings.APP_ENV == "development"
    assert settings.DEBUG is False
    assert settings.API_V1_PREFIX == "/api/v1"
    assert settings.STORAGE_BACKEND == "local"


def test_allowed_origins_parses_comma_separated_string() -> None:
    settings = Settings(
        _env_file=None,
        ALLOWED_ORIGINS="http://localhost:3000, https://analytics.example.com ",
    )
    assert settings.ALLOWED_ORIGINS == [
        "http://localhost:3000",
        "https://analytics.example.com",
    ]


def test_api_prefix_requires_leading_slash_and_strips_trailing_slash() -> None:
    settings = Settings(_env_file=None, API_V1_PREFIX="/api/v1/")
    assert settings.API_V1_PREFIX == "/api/v1"

    with pytest.raises(ValidationError):
        Settings(_env_file=None, API_V1_PREFIX="api/v1")


def test_production_guardrails_reject_unsafe_configuration(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("JWT_SECRET_KEY", raising=False)
    monkeypatch.delenv("DEV_IDENTITY_ENABLED", raising=False)
    with pytest.raises(ValidationError, match="DEBUG must be false"):
        Settings(
            _env_file=None,
            APP_ENV="production",
            DEBUG=True,
            DATABASE_URL="postgresql+psycopg2://user@localhost:5432/db",
            ALLOWED_ORIGINS=["https://app.example.com"],
        )

    with pytest.raises(ValidationError, match="SQLite is not permitted"):
        Settings(
            _env_file=None,
            APP_ENV="production",
            DEBUG=False,
            DATABASE_URL="sqlite:///./prod.db",
            ALLOWED_ORIGINS=["https://app.example.com"],
        )

    with pytest.raises(ValidationError, match="Wildcard CORS origins"):
        Settings(
            _env_file=None,
            APP_ENV="production",
            DEBUG=False,
            DATABASE_URL="postgresql+psycopg2://user@localhost:5432/db",
            ALLOWED_ORIGINS=["*"],
        )

    with pytest.raises(ValidationError, match="DEV_IDENTITY_ENABLED cannot be enabled"):
        Settings(
            _env_file=None,
            APP_ENV="production",
            DEBUG=False,
            DATABASE_URL="postgresql+psycopg2://user@localhost:5432/db",
            ALLOWED_ORIGINS=["https://app.example.com"],
            DEV_IDENTITY_ENABLED=True,
        )

    with pytest.raises(ValidationError, match="DEV_IDENTITY_ENABLED cannot be enabled"):
        Settings(
            _env_file=None,
            APP_ENV="staging",
            DEV_IDENTITY_ENABLED=True,
        )

    with pytest.raises(ValidationError, match="JWT_SECRET_KEY must be set to a strong secret"):
        Settings(
            _env_file=None,
            APP_ENV="production",
            DEBUG=False,
            DATABASE_URL="postgresql+psycopg2://user@localhost:5432/db",
            ALLOWED_ORIGINS=["https://app.example.com"],
        )

    with pytest.raises(ValidationError, match="JWT_SECRET_KEY must be set to a strong secret"):
        Settings(
            _env_file=None,
            APP_ENV="staging",
            JWT_SECRET_KEY="too-short",
        )

    valid_prod = Settings(
        _env_file=None,
        APP_ENV="production",
        DEBUG=False,
        DATABASE_URL="postgresql+psycopg2://user@localhost:5432/db",
        ALLOWED_ORIGINS=["https://app.example.com"],
        JWT_SECRET_KEY="a-very-strong-random-production-secret-key-at-least-32-bytes",
    )
    assert valid_prod.APP_ENV == "production"
