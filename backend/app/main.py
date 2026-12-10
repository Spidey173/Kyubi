"""FastAPI application factory and entry point."""

from __future__ import annotations

import logging
import threading
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.v1.health import router as health_router
from app.api.v1.router import api_v1_router
from app.core.config import Settings, get_settings
from app.core.exceptions import register_exception_handlers
from app.core.logging import configure_logging
from app.core.middleware import RequestContextMiddleware
from app.db.session import clear_db_engine_cache, create_db_engine, get_session_factory
from app.services.auth_service import ensure_demo_accounts
from app.workers.task_reminders import run_loop

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Manage startup and graceful shutdown lifecycle."""
    settings: Settings = app.state.settings
    logger.info(
        "Starting %s (env=%s, version=%s)",
        settings.APP_NAME,
        settings.APP_ENV,
        settings.APP_VERSION,
    )
    if settings.APP_ENV == "development":
        with app.state.session_factory() as demo_db:
            ensure_demo_accounts(demo_db)
    stop_event: threading.Event | None = None
    reminder_thread: threading.Thread | None = None
    if settings.TASK_REMINDER_ENABLED:
        stop_event = threading.Event()
        reminder_thread = threading.Thread(
            target=run_loop,
            args=(stop_event,),
            kwargs={
                "session_factory": app.state.session_factory,
                "settings": settings,
            },
            name="task-reminder-worker",
            daemon=True,
        )
        reminder_thread.start()
        logger.info(
            "In-process task reminder worker started (interval=%ss)",
            settings.TASK_REMINDER_INTERVAL_SECONDS,
        )
    try:
        yield
    finally:
        if stop_event is not None:
            stop_event.set()
        if reminder_thread is not None:
            reminder_thread.join(timeout=5.0)
        engine = getattr(app.state, "engine", None)
        if engine is not None:
            engine.dispose()
        clear_db_engine_cache()
        logger.info("Shutting down %s", settings.APP_NAME)


def create_app(settings_override: Settings | None = None) -> FastAPI:
    """Create and configure the FastAPI application instance."""
    settings = settings_override or get_settings()
    configure_logging(level=settings.LOG_LEVEL, log_format=settings.LOG_FORMAT)

    engine = create_db_engine(settings)
    session_factory = get_session_factory(engine)

    app = FastAPI(
        title=settings.APP_NAME,
        version=settings.APP_VERSION,
        debug=settings.DEBUG,
        docs_url="/docs",
        redoc_url="/redoc",
        openapi_url=f"{settings.API_V1_PREFIX}/openapi.json",
        lifespan=lifespan,
    )
    app.state.settings = settings
    app.state.engine = engine
    app.state.session_factory = session_factory

    allow_credentials = "*" not in settings.ALLOWED_ORIGINS
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.ALLOWED_ORIGINS,
        allow_credentials=allow_credentials,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "X-Request-ID"],
        expose_headers=["X-Request-ID"],
    )
    app.add_middleware(RequestContextMiddleware)

    register_exception_handlers(app)

    app.include_router(health_router)
    app.include_router(api_v1_router, prefix=settings.API_V1_PREFIX)

    return app


app = create_app()
