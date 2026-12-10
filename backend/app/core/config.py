"""Environment-driven application configuration."""

from __future__ import annotations

import tempfile
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_DEFAULT_DEV_JWT_SECRET = "dev-local-jwt-secret-change-in-production-32bytes!"  # noqa: S105


class Settings(BaseSettings):
    """Application settings loaded from environment variables and optional .env file."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    APP_NAME: str = "Kyubi – Multi-Project CSV & Workflow Platform"
    APP_ENV: Literal["development", "test", "staging", "production"] = "development"
    APP_VERSION: str = "0.1.0"
    DEBUG: bool = False
    API_V1_PREFIX: str = "/api/v1"

    LOG_LEVEL: Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] = "INFO"
    LOG_FORMAT: Literal["json", "console"] = "json"

    # Database connection string; credentials must come from environment/.env, never source code.
    DATABASE_URL: str = "postgresql+psycopg2://localhost:5432/analytics_platform"
    DB_POOL_SIZE: int = Field(default=5, ge=1, le=100)
    DB_MAX_OVERFLOW: int = Field(default=10, ge=0, le=100)
    DB_ECHO: bool = False

    # Storage backend abstraction
    STORAGE_BACKEND: Literal["local", "object"] = "local"
    LOCAL_STORAGE_PATH: Path = Path("./storage")
    STORAGE_CHUNK_SIZE_BYTES: int = Field(default=1024 * 1024, ge=4096, le=16 * 1024 * 1024)

    # CSV Ingestion & Processing Limits
    CSV_MAX_FILE_SIZE_BYTES: int = Field(
        default=50 * 1024 * 1024,
        ge=1024,
        le=1024 * 1024 * 1024,
    )
    CSV_MAX_ROWS: int = Field(default=500_000, ge=1, le=10_000_000)
    CSV_MAX_COLUMNS: int = Field(default=500, ge=1, le=5_000)
    CSV_SAMPLE_ROWS: int = Field(default=20, ge=1, le=100)
    CSV_INFERENCE_SAMPLE_ROWS: int = Field(default=5_000, ge=50, le=50_000)
    CSV_CHUNK_ROWS: int = Field(default=10_000, ge=100, le=100_000)
    CSV_TEMP_DIR: Path = Path(tempfile.gettempdir()) / "universal_analytics_tmp"
    API_MAX_JSON_BODY_BYTES: int = Field(default=2 * 1024 * 1024, ge=65_536, le=32 * 1024 * 1024)

    # Phase 5 Analytical Engine Guardrails
    ANALYTICS_QUERY_TIMEOUT_SECONDS: float = Field(default=15.0, ge=1.0, le=300.0)
    ANALYTICS_MAX_FILTER_DEPTH: int = Field(default=3, ge=1, le=5)
    ANALYTICS_MAX_FILTERS: int = Field(default=25, ge=1, le=100)
    ANALYTICS_MAX_FILTER_IN_VALUES: int = Field(default=100, ge=1, le=1000)
    ANALYTICS_MAX_FILTER_STRING_LENGTH: int = Field(default=500, ge=10, le=5000)
    ANALYTICS_MAX_GROUP_BY_COLUMNS: int = Field(default=5, ge=1, le=10)
    ANALYTICS_MAX_GROUP_RESULT_ROWS: int = Field(default=500, ge=1, le=5000)
    ANALYTICS_MAX_TOP_N_CATEGORIES: int = Field(default=50, ge=1, le=200)
    ANALYTICS_MAX_CORRELATION_COLUMNS: int = Field(default=12, ge=2, le=30)
    ANALYTICS_MAX_HISTOGRAM_BINS: int = Field(default=50, ge=2, le=200)
    ANALYTICS_MAX_ANOMALY_EXAMPLES: int = Field(default=20, ge=1, le=100)
    ANALYTICS_INLINE_RESULT_MAX_BYTES: int = Field(default=262_144, ge=4096, le=4_194_304)

    # Phase 6 & 7 Dashboard Generation, Customization & Management Guardrails
    DASHBOARD_CONFIG_SCHEMA_VERSION: int = Field(default=2, ge=1, le=10)
    DASHBOARD_GRID_COLUMNS: int = Field(default=12, ge=4, le=24)
    DASHBOARD_MAX_WIDGETS: int = Field(default=24, ge=1, le=60)
    DASHBOARD_MAX_RECOMMENDATIONS: int = Field(default=12, ge=1, le=30)
    DASHBOARD_MAX_TABLE_ROWS: int = Field(default=100, ge=5, le=500)
    DASHBOARD_MAX_RUNTIME_FILTERS: int = Field(default=15, ge=1, le=50)
    DASHBOARD_MAX_FILTER_DISCOVERY_VALUES: int = Field(default=50, ge=5, le=200)
    DASHBOARD_MAX_SCATTER_POINTS: int = Field(default=500, ge=10, le=2000)
    DASHBOARD_MAX_CONFIG_DEPTH: int = Field(default=6, ge=3, le=12)
    DASHBOARD_MAX_CONFIG_BYTES: int = Field(default=65_536, ge=4096, le=524_288)
    DASHBOARD_MAX_INTERACTIONS: int = Field(default=20, ge=1, le=50)
    DASHBOARD_MAX_INTERACTION_TARGETS: int = Field(default=8, ge=1, le=20)
    DASHBOARD_MAX_INTERACTION_DEPTH: int = Field(default=3, ge=1, le=5)
    DASHBOARD_MAX_WIDGET_COLUMNS: int = Field(default=25, ge=5, le=50)
    DASHBOARD_MAX_CONDITIONAL_RULES: int = Field(default=5, ge=1, le=15)

    # Phase 8 Dataset Versioning & Lifecycle Guardrails
    DATASET_ALLOW_DESTRUCTIVE_DELETE: bool = False
    DATASET_PROMOTION_REQUIRE_PROFILE: bool = False
    VERSION_COMPARE_MAX_COLUMNS: int = Field(default=200, ge=20, le=1000)

    # Phase 9 Reports, Exports & Controlled Dashboard Sharing Guardrails
    EXPORT_MAX_SYNC_ROWS: int = Field(default=5_000, ge=100, le=50_000)
    EXPORT_MAX_ROWS: int = Field(default=100_000, ge=1_000, le=1_000_000)
    EXPORT_MAX_XLSX_ROWS: int = Field(default=50_000, ge=1_000, le=200_000)
    EXPORT_MAX_PDF_ROWS: int = Field(default=250, ge=10, le=2_000)
    EXPORT_MAX_BYTES: int = Field(
        default=50 * 1024 * 1024,
        ge=1024 * 1024,
        le=250 * 1024 * 1024,
    )
    EXPORT_MAX_XLSX_SHEETS: int = Field(default=25, ge=2, le=50)
    EXPORT_MAX_PDF_PAGES: int = Field(default=25, ge=2, le=100)
    EXPORT_MAX_DASHBOARD_WIDGETS: int = Field(default=24, ge=1, le=50)
    EXPORT_MAX_CHART_POINTS: int = Field(default=500, ge=20, le=5_000)
    EXPORT_JOB_CONCURRENCY_PER_PROJECT: int = Field(default=3, ge=1, le=20)
    EXPORT_EXECUTION_TIMEOUT_SECONDS: float = Field(default=30.0, ge=1.0, le=300.0)
    EXPORT_ARTIFACT_TTL_HOURS: int = Field(default=24, ge=1, le=720)
    SHARE_PUBLIC_RATE_LIMIT_PER_MINUTE: int = Field(default=60, ge=5, le=1_000)
    SHARE_MAX_ACCESS_COUNT_CAP: int = Field(default=100_000, ge=1, le=10_000_000)
    SHARE_MAX_EXPIRY_DAYS: int = Field(default=365, ge=1, le=3_650)

    # Team & Task Notification / Deadline Reminder Scheduler Guardrails
    TASK_REMINDER_ENABLED: bool = False
    TASK_REMINDER_INTERVAL_SECONDS: int = Field(default=300, ge=10, le=86_400)
    TASK_REMINDER_UPCOMING_WINDOWS_HOURS: str | list[int] = [24]
    TASK_REMINDER_OVERDUE_ENABLED: bool = True
    TASK_REMINDER_BATCH_SIZE: int = Field(default=200, ge=10, le=2_000)

    # CORS configuration
    ALLOWED_ORIGINS: str | list[str] = ["http://localhost:5173", "http://localhost:3000"]

    # JWT Authentication & Auth Rate-Limiting settings
    JWT_SECRET_KEY: str = _DEFAULT_DEV_JWT_SECRET
    JWT_ACCESS_TOKEN_EXPIRE_MINUTES: int = Field(default=480, ge=5, le=10_080)
    AUTH_LOGIN_RATE_LIMIT_PER_MINUTE: int = Field(default=10, ge=3, le=1_000)
    AUTH_REGISTER_RATE_LIMIT_PER_MINUTE: int = Field(default=5, ge=2, le=1_000)

    # Temporary fixed development identity fallback (strictly restricted to development/test).
    DEV_IDENTITY_ENABLED: bool = False
    DEV_IDENTITY_EMAIL: str = "dev.owner@local.analytics.internal"
    DEV_IDENTITY_FULL_NAME: str = "Development Workspace Owner"

    @field_validator("DATABASE_URL", mode="before")
    @classmethod
    def normalize_database_url(cls, value: str) -> str:
        """Normalize postgres:// and postgresql:// to postgresql+psycopg2:// for SQLAlchemy."""
        if not isinstance(value, str):
            return value
        if value.startswith("postgres://"):
            return "postgresql+psycopg2://" + value[len("postgres://") :]
        if value.startswith("postgresql://"):
            return "postgresql+psycopg2://" + value[len("postgresql://") :]
        return value

    @field_validator("API_V1_PREFIX")
    @classmethod
    def validate_api_prefix(cls, value: str) -> str:
        """Ensure the API prefix starts with '/' and has no trailing slash."""
        cleaned = value.strip()
        if not cleaned.startswith("/"):
            raise ValueError("API_V1_PREFIX must start with '/'")
        return cleaned.rstrip("/") or "/api/v1"

    @field_validator("DEV_IDENTITY_EMAIL")
    @classmethod
    def normalize_dev_email(cls, value: str) -> str:
        """Normalize the configured development identity email."""
        normalized = value.strip().lower()
        if "@" not in normalized:
            raise ValueError("DEV_IDENTITY_EMAIL must be a valid email address")
        return normalized

    @field_validator("ALLOWED_ORIGINS", mode="after")
    @classmethod
    def parse_allowed_origins(cls, value: str | list[str]) -> list[str]:
        """Normalize comma-separated strings or lists into a clean list of origin strings."""
        if isinstance(value, str):
            origins = [item.strip() for item in value.split(",") if item.strip()]
        else:
            origins = [str(item).strip() for item in value if str(item).strip()]
        return origins

    @field_validator("TASK_REMINDER_UPCOMING_WINDOWS_HOURS", mode="after")
    @classmethod
    def parse_reminder_windows(cls, value: str | list[int]) -> list[int]:
        """Normalize comma-separated or list reminder windows into unique sorted ints."""
        raw_items = value.split(",") if isinstance(value, str) else list(value)
        windows: set[int] = set()
        for item in raw_items:
            text_val = str(item).strip()
            if not text_val:
                continue
            hours = int(text_val)
            if hours < 1 or hours > 720:
                raise ValueError("Reminder window hours must be between 1 and 720.")
            windows.add(hours)
        return sorted(windows, reverse=True) or [24]

    @model_validator(mode="after")
    def validate_production_guardrails(self) -> Settings:
        """Enforce safe production and staging configuration invariants."""
        if self.APP_ENV in ("production", "staging") and self.DEV_IDENTITY_ENABLED:
            raise ValueError(
                "DEV_IDENTITY_ENABLED cannot be enabled in production or staging environments"
            )
        if self.APP_ENV == "production":
            if self.DEBUG:
                raise ValueError("DEBUG must be false when APP_ENV is 'production'")
            if self.DATABASE_URL.startswith("sqlite"):
                raise ValueError("SQLite is not permitted when APP_ENV is 'production'")
            if "*" in self.ALLOWED_ORIGINS:
                raise ValueError("Wildcard CORS origins are not permitted in production")
        if self.APP_ENV in ("production", "staging"):
            secret = self.JWT_SECRET_KEY.strip()
            if secret == _DEFAULT_DEV_JWT_SECRET or len(secret) < 32:
                raise ValueError(
                    "JWT_SECRET_KEY must be set to a strong secret (>= 32 chars) "
                    "in staging and production environments"
                )
        return self


@lru_cache
def get_settings() -> Settings:
    """Return a cached Settings instance."""
    return Settings()


def clear_settings_cache() -> None:
    """Clear the cached Settings instance (primarily for isolated tests)."""
    get_settings.cache_clear()
