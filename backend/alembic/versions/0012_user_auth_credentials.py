"""Add password_hash column to users table for JWT authentication."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0012_user_auth_credentials"
down_revision = "0011_notifications"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("users", sa.Column("password_hash", sa.String(length=255), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "password_hash")
