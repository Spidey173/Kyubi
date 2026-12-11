"""Integration tests for JWT auth, demo seeding, and project-scoped Admin/Editor/Viewer RBAC."""

from __future__ import annotations

from app.services.auth_service import ensure_demo_accounts
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session


def test_register_login_me_and_invalid_credentials(client: TestClient) -> None:
    reg = client.post(
        "/api/v1/auth/register",
        json={
            "email": "alice@example.com",
            "full_name": "Alice Analyst",
            "password": "Password123!",
        },
    )
    assert reg.status_code == 201, reg.text
    body = reg.json()
    assert body["token_type"] == "bearer"
    assert body["access_token"]
    assert body["user"]["email"] == "alice@example.com"

    # Duplicate email returns 409
    dup = client.post(
        "/api/v1/auth/register",
        json={
            "email": "alice@example.com",
            "full_name": "Alice Again",
            "password": "Password123!",
        },
    )
    assert dup.status_code == 409

    # Wrong password returns 401
    bad_login = client.post(
        "/api/v1/auth/login",
        json={"email": "alice@example.com", "password": "WrongPassword!"},
    )
    assert bad_login.status_code == 401

    # Valid login + /auth/me
    ok_login = client.post(
        "/api/v1/auth/login",
        json={"email": "alice@example.com", "password": "Password123!"},
    )
    assert ok_login.status_code == 200
    token = ok_login.json()["access_token"]

    me = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me.status_code == 200
    assert me.json()["email"] == "alice@example.com"


def test_demo_accounts_and_project_scoped_rbac_enforcement(
    client: TestClient,
    db_session: Session,
) -> None:
    ensure_demo_accounts(db_session)

    admin_login = client.post(
        "/api/v1/auth/login",
        json={"email": "admin@analytics.dev", "password": "Admin@1234"},
    )
    editor_login = client.post(
        "/api/v1/auth/login",
        json={"email": "editor@analytics.dev", "password": "Editor@1234"},
    )
    viewer_login = client.post(
        "/api/v1/auth/login",
        json={"email": "viewer@analytics.dev", "password": "Viewer@1234"},
    )
    assert admin_login.status_code == 200
    assert editor_login.status_code == 200
    assert viewer_login.status_code == 200

    admin_hdr = {"Authorization": f"Bearer {admin_login.json()['access_token']}"}
    editor_hdr = {"Authorization": f"Bearer {editor_login.json()['access_token']}"}
    viewer_hdr = {"Authorization": f"Bearer {viewer_login.json()['access_token']}"}

    admin_me = client.get("/api/v1/auth/me", headers=admin_hdr).json()
    assert len(admin_me["workspaces"]) == 1
    assert len(admin_me["projects"]) == 1
    ws_id = admin_me["workspaces"][0]["workspace_id"]
    proj_id = admin_me["projects"][0]["project_id"]

    # Viewer can read the assigned project
    v_proj = client.get(f"/api/v1/projects/{proj_id}", headers=viewer_hdr)
    assert v_proj.status_code == 200

    # Viewer CANNOT upload datasets (403)
    csv_bytes = b"region,revenue\nNorth,1200\nSouth,850\n"
    v_upload = client.post(
        f"/api/v1/projects/{proj_id}/datasets/upload",
        headers=viewer_hdr,
        files={"file": ("sales.csv", csv_bytes, "text/csv")},
        data={"name": "Viewer Attempt"},
    )
    assert v_upload.status_code == 403

    # Editor CAN upload datasets (201)
    e_upload = client.post(
        f"/api/v1/projects/{proj_id}/datasets/upload",
        headers=editor_hdr,
        files={"file": ("sales.csv", csv_bytes, "text/csv")},
        data={"name": "Q1 Sales"},
    )
    assert e_upload.status_code == 201, e_upload.text

    # Unassigned newly registered user gets 403/404 on the project (IDOR defense)
    outsider = client.post(
        "/api/v1/auth/register",
        json={
            "email": "outsider@example.com",
            "full_name": "Outsider User",
            "password": "Password123!",
        },
    )
    assert outsider.status_code == 201
    outsider_hdr = {"Authorization": f"Bearer {outsider.json()['access_token']}"}
    o_proj = client.get(f"/api/v1/projects/{proj_id}", headers=outsider_hdr)
    assert o_proj.status_code in (403, 404)

    # Admin can create a second project and assign only Viewer to it
    p2 = client.post(
        f"/api/v1/workspaces/{ws_id}/projects",
        headers=admin_hdr,
        json={"name": "Finance Audit", "description": "Restricted project"},
    )
    assert p2.status_code == 201, p2.text
    p2_id = p2.json()["id"]

    # Editor is not assigned to Project 2 -> blocked
    e_p2 = client.get(f"/api/v1/projects/{p2_id}", headers=editor_hdr)
    assert e_p2.status_code in (403, 404)


def test_login_rate_limiting_blocks_brute_force(client: TestClient) -> None:
    limit = client.app.state.settings.AUTH_LOGIN_RATE_LIMIT_PER_MINUTE
    for _ in range(limit):
        res = client.post(
            "/api/v1/auth/login",
            json={"email": "bruteforce@example.com", "password": "WrongPassword!"},
        )
        assert res.status_code == 401

    throttled = client.post(
        "/api/v1/auth/login",
        json={"email": "bruteforce@example.com", "password": "WrongPassword!"},
    )
    assert throttled.status_code == 429
    assert throttled.json()["error"]["code"] == "RATE_LIMIT_EXCEEDED"
