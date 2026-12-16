# Kyubi

**A multi-tenant, role-governed CSV analytics and workflow platform** built with **FastAPI**, **PostgreSQL 16**, **SQLAlchemy 2.x**, **Alembic**, **DuckDB/Parquet**, and **React 18**.

- **Live Demo:** [https://csvision-demo.vercel.app/](https://csvision-demo.vercel.app/) *(includes 1-click JWT Demo Login for Admin, Editor, and Viewer roles)*
- **CI Workflow:** `.github/workflows/ci.yml` *(PostgreSQL 16 Alembic migrations, Ruff with `S101`, 175 Pytest tests, ESLint, 73 Vitest tests, Vite production build)*
- **License:** [MIT](LICENSE)
- **Local API Docs:** `http://localhost:8000/docs` (Swagger UI) & `http://localhost:8000/redoc`

---

## Core Pipeline Architecture

Every uploaded CSV flows through a deterministic 4-stage backend pipeline:

```text
  [01] CSV Ingest          [02] Schema Lock           [03] Parquet Engine        [04] Governed API
  ───────────────────      ──────────────────────     ──────────────────────     ─────────────────────────
  Streaming upload         Automated type/null        In-process DuckDB SQL      Multi-tenant JWT RBAC
  Auto-delimiter &         inference persisted        over ZSTD Parquet          (OWNER/MEMBER + project
  UTF-8 validation         as immutable versioned     snapshots for profiling,   ADMIN/EDITOR/VIEWER),
  SHA-256 checksum         PostgreSQL revisions       cleaning & widget queries  task workflow & shares
```

### Multi-Tenant Hierarchy

```text
Platform
  └── Company / Workspace
        ├── Users & JWT Auth Credentials (password hashing + login/register rate limiting)
        ├── Workspace Memberships (OWNER | MEMBER)
        ├── Team Tasks, Comments, Activity Audit Log & In-App Notifications
        └── Projects
              ├── Project Members (per-project role: ADMIN | EDITOR | VIEWER)
              ├── Datasets & Immutable Versions (active-pointer promotion, rollback, lineage, retention)
              ├── Profiles, Data Quality Reports & Non-Destructive Cleaning Runs
              ├── Automatic Statistical Analyses (numeric, categorical, trends, correlations, outliers)
              ├── Dashboards (DRAFT | PUBLISHED | ARCHIVED), 12 Widget Types, Revisions & Capability Shares
              └── Governed Exports (CSV, JSON, HTML/PDF) with Audit Trail
```

---

## Engineering & Quality Highlights

| Area | Details |
| :--- | :--- |
| **Backend Modularity** | Layered `api/v1` → `schemas` → `services` → `repositories` → `models`/`storage`; domain services decomposed into focused packages (`tasks/`, `dashboards/`, `exports/`, `lifecycle/`, `cleaning/`, `api/v1/tasks_pkg/`) with zero Python files over 1,000 lines |
| **Data & Query Performance** | Streaming CSV → ZSTD Parquet ingestion, DuckDB columnar queries, N+1-free SQLAlchemy 2.x repositories, 17 composite search/sort indexes (`0013_search_and_sort_indexes`), and thread-safe TTL/LRU caching |
| **Security & Reliability** | Real JWT authentication (`0012_user_auth_credentials`), workspace/project RBAC dependencies, composite tenant foreign keys, optimistic locking (`409` conflict recovery), sanitized `X-Request-ID` correlation, and HTTP security headers |
| **Frontend Craft** | Swiss Editorial ("Paper & Ink") React 18 UI, `Cmd/Ctrl + K` command palette, sticky sidebar & responsive mobile drawer, Chart.js interactive dashboards, optimistic UI updates with rollback, and 1-click demo role switching |
| **Verified Test & Lint Suite** | **175 backend Pytest tests** (unit + integration), **73 frontend Vitest tests** across 16 test files, **Ruff** (`S101` production assert ban enforced), **ESLint** (`--max-warnings 0`), and **PostgreSQL 16 Alembic migration CI** |

---

## Technology Stack

- **Backend:** Python 3.12 (3.11+ supported), FastAPI, Pydantic v2, SQLAlchemy 2.x, Alembic (13 migrations), PostgreSQL 16, DuckDB, Pandas, PyArrow, Ruff, Pytest, `httpx`
- **Frontend:** React 18, Vite 5, React Router v6 (code-split routes + isolated `/shared/dashboards/:token`), Axios (cancellable requests & normalized errors), Bootstrap 5 + CSS Design Tokens, Chart.js (`react-chartjs-2`), Vitest, React Testing Library, ESLint
- **Infrastructure & CI:** Docker, Docker Compose, GitHub Actions (`.github/workflows/ci.yml`)

---

## Repository Structure

```text
Kyubi/
├── .github/workflows/ci.yml       # PG16 Alembic + Ruff + Pytest + ESLint + Vitest + Vite build
├── .env.example
├── docker-compose.yml
├── LICENSE                        # MIT License
├── README.md
├── docs/
│   ├── architecture.md
│   ├── api.md
│   ├── roadmap.md
│   └── adr/                       # 15 Architecture Decision Records (0001–0015)
├── backend/
│   ├── Dockerfile
│   ├── pyproject.toml
│   ├── requirements.txt
│   ├── requirements-dev.txt
│   ├── alembic.ini
│   ├── alembic/versions/          # 13 PostgreSQL migrations (0001–0013)
│   │   ├── 0001_initial_foundation.py
│   │   ├── ...
│   │   ├── 0011_notifications.py
│   │   ├── 0012_user_auth_credentials.py
│   │   └── 0013_search_and_sort_indexes.py
│   ├── app/
│   │   ├── main.py
│   │   ├── api/v1/                # HTTP transport routers (incl. modular tasks_pkg/)
│   │   ├── core/                  # Config, JWT security, exceptions, logging, middleware, cache
│   │   ├── db/                    # SQLAlchemy 2.x base & session
│   │   ├── models/                # ORM models with composite tenant FKs
│   │   ├── repositories/          # Workspace-scoped data access
│   │   ├── schemas/               # Pydantic v2 DTOs
│   │   ├── services/              # Modular domain packages: tasks/, dashboards/, exports/, lifecycle/, cleaning/
│   │   ├── storage/               # Chunked, SHA-256 verified, traversal-safe storage abstraction
│   │   ├── utils/
│   │   └── workers/task_reminders.py
│   └── tests/
│       ├── unit/
│       └── integration/
└── frontend/
    ├── Dockerfile
    ├── nginx.conf
    ├── eslint.config.js
    ├── package.json
    ├── vite.config.js
    └── src/
        ├── api/                   # Axios client & domain API modules
        ├── components/            # Shared UI, analytics, widgets, tasks, notifications
        ├── config/
        ├── context/               # AuthContext, WorkspaceContext, NotificationContext, ToastContext
        ├── hooks/
        ├── layouts/               # AppShell (Swiss Editorial sidebar, topbar, Cmd+K palette)
        ├── pages/                 # Route views (auth, workspaces, projects, datasets, analytics, dashboards, reports, tasks)
        ├── routes/
        ├── styles/                # tokens.css & global.css
        └── tests/                 # 16 Vitest unit & component suites (73 tests)
```

---

## Local Development Setup

### Prerequisites
- Python 3.12 (3.11+ supported)
- Node.js 20+ and npm
- PostgreSQL 16 (local installation or Docker Desktop)

### 1. Configure Environment Variables

```bash
cp .env.example .env
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

Update `.env` and `backend/.env` with your local `POSTGRES_PASSWORD`, matching `DATABASE_URL`, and a `JWT_SECRET_KEY` (minimum 32 characters). Authentication uses real JWT tokens (`POST /api/v1/auth/login` and `/register`), and the login screen includes 1-click Demo Login buttons for seeded **Admin**, **Editor**, and **Viewer** accounts.

### 2. Start PostgreSQL & Run Migrations

```bash
docker compose up -d postgres

cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt
alembic upgrade head
```

*(On Windows PowerShell, activate with `.\.venv\Scripts\Activate.ps1`.)*

### 3. Run Backend & Frontend

**Terminal 1 — Backend API (`http://localhost:8000`):**
```bash
cd backend
source .venv/bin/activate
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

**Terminal 2 — Frontend App (`http://localhost:5173`):**
```bash
cd frontend
npm install
npm run dev
```

Or run the entire stack with Docker Compose:

```bash
docker compose up --build
```

### Optional: Task Deadline Reminder Worker

```bash
cd backend
python -m app.workers.task_reminders --once
# Continuous polling mode:
python -m app.workers.task_reminders --interval-seconds 300 --upcoming-hours 24,2
```

---

## Running Tests & Quality Checks

### Backend
```bash
cd backend
ruff check app tests
pytest -q
```
*(By default, `pytest` runs against isolated temporary SQLite databases with `PRAGMA foreign_keys=ON` and temporary storage directories. To run integration tests against PostgreSQL 16, set `TEST_DATABASE_URL` and run `alembic upgrade head && pytest -q`.)*

### Frontend
```bash
cd frontend
npm run lint
npx vitest run --no-file-parallelism
npm run build
```

---

## Key API Surface

Once the backend is running, inspect the full OpenAPI 3.1 spec at `http://localhost:8000/docs`:

- **Auth & Health:** `/api/v1/auth/{login,register,me}`, `/api/v1/health`, `/api/v1/system/info`
- **Workspaces & Projects:** `/api/v1/workspaces`, `/api/v1/projects/{project_id}`
- **Datasets & Ingestion:** `/api/v1/projects/{project_id}/datasets/{preview,upload}`, `/api/v1/datasets/{dataset_id}`, `/api/v1/dataset-jobs/{job_id}`
- **Profiling, Quality & Cleaning:** `/api/v1/datasets/{dataset_id}/versions/{version_id}/{profile,quality,cleaning/preview,cleaning/apply}`
- **Automatic Analytics:** `/api/v1/datasets/{dataset_id}/versions/{version_id}/analytics/{auto,numeric,categorical,aggregate,trend,correlation,distribution,outliers,relationships}`
- **Dashboards & Builder:** `/api/v1/projects/{project_id}/dashboards/{recommend,preview,generate}`, `/api/v1/dashboards/{dashboard_id}/{configuration,layout,theme/apply-preset,publish}`, `/api/v1/dashboards/{dashboard_id}/widgets/{widget_id}/data`
- **Dataset Lifecycle:** `/api/v1/datasets/{dataset_id}/{active-version,rollback,archive,restore,dependencies,lifecycle-events}`, `/api/v1/datasets/{dataset_id}/versions/compare`
- **Reports, Exports & Shares:** `/api/v1/datasets/{dataset_id}/exports`, `/api/v1/dashboards/{dashboard_id}/{exports,shares}`, `/api/v1/shared/dashboards/{token}`
- **Team, Tasks & Notifications:** `/api/v1/workspaces/{workspace_id}/tasks`, `/api/v1/projects/{project_id}/tasks`, `/api/v1/tasks/{task_id}`, `/api/v1/notifications` (see [backend/TEAM_TASK_MANAGEMENT.md](backend/TEAM_TASK_MANAGEMENT.md))

---

## Documentation & License

- [Architecture Overview](docs/architecture.md) · [API Reference](docs/api.md) · [Roadmap](docs/roadmap.md) · [ADRs (0001–0015)](docs/adr/)
- Released under the [MIT License](LICENSE).
