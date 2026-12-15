"""Task management API router facade (modularized under app/api/v1/tasks_pkg/)."""

from __future__ import annotations

from fastapi import APIRouter

from app.api.v1.tasks_pkg.item_routes import router as item_router
from app.api.v1.tasks_pkg.project_routes import router as project_router
from app.api.v1.tasks_pkg.workspace_routes import router as workspace_router

router = APIRouter(tags=["tasks"])
router.include_router(workspace_router)
router.include_router(project_router)
router.include_router(item_router)

__all__ = ["router"]
