"""Standalone CLI & lightweight background worker for UTC task deadline reminders."""

from __future__ import annotations

import argparse
import logging
import signal
import threading
from typing import Any

from app.core.config import Settings, get_settings
from app.core.logging import configure_logging
from app.db.session import create_db_engine, get_session_factory
from app.services.task_reminder_service import TaskReminderService

logger = logging.getLogger("app.workers.task_reminders")


def run_once(
    *,
    settings: Settings | None = None,
    upcoming_windows_hours: list[int] | None = None,
    overdue_enabled: bool | None = None,
) -> dict[str, Any]:
    """Execute a single idempotent task reminder pass and return summary metrics."""
    resolved = settings or get_settings()
    engine = create_db_engine(resolved)
    session_factory = get_session_factory(engine)
    try:
        with session_factory() as db:
            summary = TaskReminderService.run_reminder_cycle(
                db,
                upcoming_windows_hours=upcoming_windows_hours,
                overdue_enabled=overdue_enabled,
                batch_size=resolved.TASK_REMINDER_BATCH_SIZE,
            )
            logger.info("Task reminder cycle completed: %s", summary)
            return summary
    finally:
        engine.dispose()


def run_loop(
    stop_event: threading.Event,
    *,
    session_factory,
    settings: Settings,
    upcoming_windows_hours: list[int] | None = None,
    overdue_enabled: bool | None = None,
    interval_seconds: int | None = None,
) -> None:
    """Continuously run reminder passes until `stop_event` is set."""
    interval = interval_seconds or settings.TASK_REMINDER_INTERVAL_SECONDS
    while not stop_event.is_set():
        try:
            with session_factory() as db:
                summary = TaskReminderService.run_reminder_cycle(
                    db,
                    upcoming_windows_hours=upcoming_windows_hours,
                    overdue_enabled=overdue_enabled,
                    batch_size=settings.TASK_REMINDER_BATCH_SIZE,
                )
                logger.info("Scheduled reminder cycle: %s", summary)
        except Exception:
            logger.exception("Task reminder cycle failed; retrying after interval")
        stop_event.wait(timeout=interval)


def _parse_windows_arg(raw: str | None) -> list[int] | None:
    if not raw:
        return None
    windows: list[int] = []
    for part in raw.split(","):
        cleaned = part.strip()
        if cleaned:
            val = int(cleaned)
            if val < 1 or val > 720:
                raise argparse.ArgumentTypeError("Window hours must be between 1 and 720.")
            windows.append(val)
    return sorted(set(windows)) or None


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint (`python -m app.workers.task_reminders`)."""
    parser = argparse.ArgumentParser(description="Run UTC task deadline & overdue reminder worker.")
    parser.add_argument(
        "--once",
        action="store_true",
        help="Execute one reminder cycle cleanly and exit (ideal for cron/CronJob).",
    )
    parser.add_argument(
        "--interval-seconds",
        type=int,
        default=None,
        help="Polling interval in seconds when running continuously.",
    )
    parser.add_argument(
        "--upcoming-hours",
        type=str,
        default=None,
        help="Comma-separated reminder hours before deadline (e.g. '24,2').",
    )
    parser.add_argument(
        "--no-overdue",
        action="store_true",
        help="Disable overdue reminders for this run.",
    )
    args = parser.parse_args(argv)

    settings = get_settings()
    configure_logging(level=settings.LOG_LEVEL, log_format=settings.LOG_FORMAT)
    windows = _parse_windows_arg(args.upcoming_hours)
    overdue_flag = False if args.no_overdue else None

    if args.once:
        run_once(
            settings=settings,
            upcoming_windows_hours=windows,
            overdue_enabled=overdue_flag,
        )
        return 0

    stop_event = threading.Event()

    def _handle_stop(_signum, _frame) -> None:
        stop_event.set()

    signal.signal(signal.SIGINT, _handle_stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_stop)

    engine = create_db_engine(settings)
    session_factory = get_session_factory(engine)
    logger.info(
        "Starting continuous task reminder worker (interval=%ss, windows=%s, overdue=%s)",
        args.interval_seconds or settings.TASK_REMINDER_INTERVAL_SECONDS,
        windows or settings.TASK_REMINDER_UPCOMING_WINDOWS_HOURS,
        settings.TASK_REMINDER_OVERDUE_ENABLED if overdue_flag is None else overdue_flag,
    )
    try:
        run_loop(
            stop_event,
            session_factory=session_factory,
            settings=settings,
            upcoming_windows_hours=windows,
            overdue_enabled=overdue_flag,
            interval_seconds=args.interval_seconds,
        )
    finally:
        engine.dispose()
        logger.info("Task reminder worker stopped.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
