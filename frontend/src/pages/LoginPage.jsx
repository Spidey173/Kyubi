import { useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { env } from '../config/env';
import { useAuth } from '../context/AuthContext';

const DEMO_USERS = [
  {
    key: 'admin',
    label: 'Admin',
    workspace: 'RBAC & Tenant Owner',
    scope: 'Full FastAPI write, role grants, CSV dispatch & alerts',
    chipClass: 'role-chip--admin',
    btnClass: 'demo-role-btn--admin',
    email: 'admin@analytics.dev',
    password: 'Admin@1234',
  },
  {
    key: 'editor',
    label: 'Editor',
    workspace: 'Data Pipeline Engineer',
    scope: 'Upload CSVs, run DuckDB cleaning & build views',
    chipClass: 'role-chip--editor',
    btnClass: 'demo-role-btn--editor',
    email: 'editor@analytics.dev',
    password: 'Editor@1234',
  },
  {
    key: 'viewer',
    label: 'Viewer',
    workspace: 'Read-Only Consumer',
    scope: 'Strict read-only JWT scope on published Parquet views',
    chipClass: 'role-chip--viewer',
    btnClass: 'demo-role-btn--viewer',
    email: 'viewer@analytics.dev',
    password: 'Viewer@1234',
  },
];

const PIPELINE_STAGES = [
  {
    id: 'csv',
    step: '01',
    tag: 'FASTAPI',
    title: 'CSV Ingest',
    meta: 'Stream · SHA-256 · Delim',
    headline: 'Async FastAPI ingestion with deterministic fingerprinting',
    summary:
      'Multipart uploads are validated in Python for encoding, delimiter, and header structure with SHA-256 checksums before persisting to storage.',
    telemetry: [
      { k: 'Endpoint', v: 'POST /api/v1/.../upload' },
      { k: 'Parser', v: 'utf-8-sig · auto-delim' },
      { k: 'Integrity', v: 'sha256:9f84…c21a' },
    ],
    snippet: 'POST /api/v1/projects/{id}/datasets/preview → 200 OK · 8,420 rows · 0 errors',
  },
  {
    id: 'schema',
    step: '02',
    tag: 'PYDANTIC',
    title: 'Schema Lock',
    meta: 'Types · Nulls · PG Rev',
    headline: 'Automated Python type inference & PostgreSQL version lock',
    summary:
      'Column types, identifier-safe strings, and null-rate profiles are locked into immutable SQLAlchemy revisions with full lifecycle promotion.',
    telemetry: [
      { k: 'Metadata DB', v: 'PostgreSQL + SQLAlchemy' },
      { k: 'Contract', v: 'order_id TEXT · rev DECIMAL' },
      { k: 'Lifecycle', v: 'v3 ACTIVE · Rev #12' },
    ],
    snippet: 'schema_lock(v3): order_id[TEXT,99%] · region[CAT,100%] · revenue[DECIMAL,99.8%]',
  },
  {
    id: 'duckdb',
    step: '03',
    tag: 'DUCKDB',
    title: 'Parquet Engine',
    meta: 'Columnar · SQL · Clean',
    headline: 'In-process DuckDB SQL engine over versioned Parquet',
    summary:
      'Cleaning transformations and chart queries execute directly against ZSTD Parquet snapshots in DuckDB—zero Pandas memory blowups.',
    telemetry: [
      { k: 'Storage', v: 'Apache Parquet (ZSTD)' },
      { k: 'p95 Query', v: '11.4 ms DuckDB scan' },
      { k: 'Pipeline', v: 'Dedupe · Impute · Cast' },
    ],
    snippet: 'duckdb.sql("SELECT region, SUM(revenue_usd) FROM v3.parquet GROUP BY 1")',
  },
  {
    id: 'view',
    step: '04',
    tag: 'RBAC',
    title: 'Governed API',
    meta: 'JWT · Tenant · Audit',
    headline: 'Multi-tenant JWT authorization & workflow state machine',
    summary:
      'Every endpoint enforces workspace and project-level RBAC (ADMIN / EDITOR / VIEWER), task approval transitions, and revision-pinned shares.',
    telemetry: [
      { k: 'Auth Layer', v: 'JWT + Role Dependencies' },
      { k: 'Isolation', v: 'Tenant + Project Scoped' },
      { k: 'Spec', v: 'OpenAPI 3.1 (/docs)' },
    ],
    snippet: 'Depends(require_project_role("EDITOR")) → 200 OK | 403 FORBIDDEN',
  },
];

function InteractivePipelineArtifact() {
  const [activeId, setActiveId] = useState('duckdb');
  const activeStage = PIPELINE_STAGES.find((s) => s.id === activeId) || PIPELINE_STAGES[0];
  const activeIndex = PIPELINE_STAGES.findIndex((s) => s.id === activeId);

  return (
    <div className="pipeline-artifact" aria-label="Interactive Python backend pipeline">
      <div className="pipeline-artifact-header">
        <span className="d-inline-flex align-items-center gap-2">
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: '999px',
              backgroundColor: '#1D4ED8',
              display: 'inline-block',
            }}
            aria-hidden="true"
          />
          Python Backend Architecture · Interactive Trace
        </span>
        <span>Hover or click a stage</span>
      </div>

      <div className="px-3 pt-3">
        <svg
          viewBox="0 0 600 28"
          width="100%"
          height="28"
          role="img"
          aria-label="Pipeline flow: CSV Ingest to Schema Lock to DuckDB Parquet Engine to Governed API"
          style={{ display: 'block' }}
        >
          <line x1="48" y1="14" x2="552" y2="14" stroke="#DFDCD4" strokeWidth="1.5" />
          <line
            x1="48"
            y1="14"
            x2={48 + activeIndex * 168}
            y2="14"
            stroke="#1D4ED8"
            strokeWidth="2"
            style={{ transition: 'all 0.22s ease' }}
          />
          {PIPELINE_STAGES.map((stage, idx) => {
            const cx = 48 + idx * 168;
            const isReached = idx <= activeIndex;
            const isCurrent = idx === activeIndex;
            return (
              <g key={stage.id}>
                {isCurrent && (
                  <circle cx={cx} cy="14" r="10" fill="rgba(29, 78, 216, 0.14)" />
                )}
                <circle
                  cx={cx}
                  cy="14"
                  r={isCurrent ? 5.5 : 4}
                  fill={isReached ? '#1D4ED8' : '#FFFFFF'}
                  stroke={isReached ? '#1D4ED8' : '#CBC6BC'}
                  strokeWidth="1.75"
                />
              </g>
            );
          })}
        </svg>
      </div>

      <div className="pipeline-stage-grid" role="tablist" aria-label="Backend pipeline stages">
        {PIPELINE_STAGES.map((stage) => {
          const isActive = stage.id === activeId;
          return (
            <button
              key={stage.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`pipeline-stage-node ${isActive ? 'is-active' : ''}`}
              onMouseEnter={() => setActiveId(stage.id)}
              onFocus={() => setActiveId(stage.id)}
              onClick={() => setActiveId(stage.id)}
            >
              <div className="pipeline-stage-index">
                {stage.step} / {stage.tag}
              </div>
              <div className="pipeline-stage-title">{stage.title}</div>
              <div className="pipeline-stage-meta">{stage.meta}</div>
            </button>
          );
        })}
      </div>

      <div className="pipeline-inspector" role="tabpanel" aria-live="polite">
        <div className="d-flex flex-wrap justify-content-between align-items-baseline gap-2 mb-1">
          <div className="fw-bold" style={{ fontFamily: 'var(--font-display)', fontSize: '0.9rem' }}>
            {activeStage.headline}
          </div>
          <span className="status-pill status-pill--info">
            Stage {activeStage.step} · {activeStage.tag}
          </span>
        </div>
        <p className="small text-secondary mb-2" style={{ lineHeight: 1.45 }}>
          {activeStage.summary}
        </p>

        <div className="row g-2 mb-2">
          {activeStage.telemetry.map((t) => (
            <div key={t.k} className="col-sm-4">
              <div
                className="p-2 rounded"
                style={{
                  backgroundColor: 'var(--surface-card)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="card-meta-label">{t.k}</div>
                <div className="card-meta-value text-truncate" title={t.v}>
                  {t.v}
                </div>
              </div>
            </div>
          ))}
        </div>

        <div
          className="font-mono-sm px-2 py-1 rounded text-truncate"
          style={{
            backgroundColor: '#111318',
            color: '#E5E7EB',
            fontSize: '0.7rem',
          }}
        >
          <span style={{ color: '#60A5FA' }}>$</span> {activeStage.snippet}
        </div>
      </div>
    </div>
  );
}

export function LoginPage() {
  const { isAuthenticated, login, register } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const redirectTo = location.state?.from || '/';
  const docsUrl = env.apiBaseUrl ? `${env.apiBaseUrl}/docs` : '/docs';

  const [mode, setMode] = useState('login');
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  if (isAuthenticated) {
    return <Navigate to={redirectTo} replace />;
  }

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      if (mode === 'login') {
        await login(email.trim(), password);
      } else {
        await register(email.trim(), fullName.trim(), password);
      }
      navigate(redirectTo, { replace: true });
    } catch (err) {
      setError(err?.message || 'Authentication failed. Please check your credentials.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDemoQuickLogin = async (demo) => {
    setMode('login');
    setEmail(demo.email);
    setPassword(demo.password);
    setError('');
    setSubmitting(true);
    try {
      await login(demo.email, demo.password);
      navigate(redirectTo, { replace: true });
    } catch (err) {
      setError(err?.message || 'Demo login failed. Make sure the backend server is running.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-split-shell">
      <section className="auth-editorial-panel" aria-label="Kyubi Python backend architecture">
        <div className="auth-editorial-content">
          <div className="auth-issue-bar">
            <div className="d-inline-flex align-items-center gap-2">
              <div className="brand-mark" aria-hidden="true">
                KY
              </div>
              <div>
                <div
                  className="fw-bold"
                  style={{ fontFamily: 'var(--font-display)', fontSize: '0.96rem', letterSpacing: '-0.02em' }}
                >
                  Kyubi
                </div>
                <div className="font-mono-sm text-muted" style={{ fontSize: '0.66rem' }}>
                  PYTHON DATA ENGINE · FASTAPI + DUCKDB
                </div>
              </div>
            </div>
            <div className="d-flex align-items-center gap-2">
              <span className="status-pill status-pill--ok">API /v1 Live</span>
              <a
                href={docsUrl}
                target="_blank"
                rel="noreferrer"
                className="btn btn-outline-secondary btn-sm py-0 px-2 font-mono-sm"
                style={{ fontSize: '0.7rem' }}
              >
                Swagger /docs ↗
              </a>
            </div>
          </div>

          <div className="auth-eyebrow">Python Backend · Multi-Tenant Data Governance</div>
          <h1
            className="fw-bold mb-3"
            style={{
              fontFamily: 'var(--font-display)',
              fontSize: 'clamp(1.95rem, 3.1vw, 2.65rem)',
              lineHeight: 1.09,
              letterSpacing: '-0.035em',
            }}
          >
            A Python data engine that turns raw CSVs into governed DuckDB APIs.
          </h1>
          <p className="mb-0" style={{ color: 'var(--text-secondary)', fontSize: '0.94rem', maxWidth: '56ch', lineHeight: 1.55 }}>
            Built with FastAPI, SQLAlchemy, PostgreSQL, and DuckDB. Every CSV upload is hashed,
            schema-locked, compiled to versioned Parquet, and served through strict JWT role policies.
          </p>

          <InteractivePipelineArtifact />
        </div>

        <div className="auth-editorial-content pt-3 border-top d-flex flex-wrap justify-content-between gap-2 font-mono-sm text-muted">
          <span>Python · FastAPI · PostgreSQL · DuckDB Parquet</span>
          <span>OpenAPI 3.1 · Multi-Tenant JWT RBAC</span>
        </div>
      </section>

      <section className="auth-form-panel">
        <div className="auth-form-card">
          <div className="mb-3">
            <div className="font-mono-sm text-muted text-uppercase mb-1" style={{ fontSize: '0.64rem', letterSpacing: '0.09em' }}>
              Kyubi · JWT Auth
            </div>
            <h2 className="h4 fw-bold mb-1">
              {mode === 'login' ? 'Sign in to Kyubi' : 'Create member account'}
            </h2>
            <p className="text-secondary small mb-0">
              {mode === 'login'
                ? 'Authenticate against FastAPI JWT auth or test RBAC roles instantly below.'
                : 'Register a new user in PostgreSQL so an Admin can assign project roles.'}
            </p>
          </div>

          <div className="segmented-control mb-3" role="tablist" aria-label="Authentication mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'login'}
              className={`segmented-control-btn ${mode === 'login' ? 'is-active' : ''}`}
              onClick={() => {
                setMode('login');
                setError('');
              }}
            >
              Sign In
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'register'}
              className={`segmented-control-btn ${mode === 'register' ? 'is-active' : ''}`}
              onClick={() => {
                setMode('register');
                setError('');
              }}
            >
              Create Account
            </button>
          </div>

          {error && (
            <div className="alert alert-danger py-2 small" role="alert">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit}>
            {mode === 'register' && (
              <div className="mb-3">
                <label htmlFor="auth-fullname" className="form-label small fw-semibold mb-1">
                  Full Name
                </label>
                <input
                  id="auth-fullname"
                  type="text"
                  className="form-control form-control-sm py-2"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="e.g. Priya Sharma"
                  required
                  minLength={2}
                  disabled={submitting}
                />
              </div>
            )}

            <div className="mb-3">
              <label htmlFor="auth-email" className="form-label small fw-semibold mb-1">
                Email Address
              </label>
              <input
                id="auth-email"
                type="email"
                className="form-control form-control-sm py-2"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@company.com"
                required
                disabled={submitting}
              />
            </div>

            <div className="mb-3">
              <label htmlFor="auth-password" className="form-label small fw-semibold mb-1">
                Password
              </label>
              <input
                id="auth-password"
                type="password"
                className="form-control form-control-sm py-2"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'register' ? 'Minimum 8 characters' : 'Enter password'}
                required
                minLength={mode === 'register' ? 8 : 1}
                disabled={submitting}
              />
            </div>

            <button type="submit" className="btn btn-teal w-100 py-2" disabled={submitting}>
              {submitting
                ? 'Authenticating...'
                : mode === 'login'
                ? 'Sign In'
                : 'Register & Sign In'}
            </button>
          </form>

          <div className="mt-4 pt-3 border-top">
            <div className="d-flex justify-content-between align-items-center mb-2">
              <span className="font-mono-sm text-muted text-uppercase" style={{ fontSize: '0.64rem', letterSpacing: '0.08em' }}>
                Test Backend RBAC Roles
              </span>
              <span className="font-mono-sm text-muted" style={{ fontSize: '0.64rem' }}>
                1-Click JWT
              </span>
            </div>
            <div className="d-grid gap-2">
              {DEMO_USERS.map((demo) => (
                <button
                  key={demo.key}
                  type="button"
                  className={`demo-role-btn ${demo.btnClass}`}
                  disabled={submitting}
                  onClick={() => handleDemoQuickLogin(demo)}
                >
                  <div className="min-w-0">
                    <div className="d-flex align-items-center gap-2 mb-1">
                      <span className={`role-chip ${demo.chipClass}`}>{demo.label}</span>
                      <span className="small fw-semibold" style={{ color: 'var(--text-primary)' }}>
                        {demo.workspace}
                      </span>
                    </div>
                    <div className="text-secondary text-truncate" style={{ fontSize: '0.73rem' }}>
                      {demo.scope}
                    </div>
                  </div>
                  <span className="demo-role-arrow" aria-hidden="true">&rarr;</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
