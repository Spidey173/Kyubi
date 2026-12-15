import { useEffect, useRef, useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { CommandPalette } from '../components/CommandPalette';
import { NotificationBell } from '../components/notifications/NotificationBell';
import { env } from '../config/env';
import { useAuth } from '../context/AuthContext';
import { useWorkspaceContext } from '../context/WorkspaceContext';

function NavIcon({ name }) {
  const props = {
    width: 15,
    height: 15,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.85,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  };
  switch (name) {
    case 'folder':
      return (
        <svg {...props}>
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </svg>
      );
    case 'database':
      return (
        <svg {...props}>
          <ellipse cx="12" cy="5" rx="8" ry="3" />
          <path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
          <path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" />
        </svg>
      );
    case 'chart':
      return (
        <svg {...props}>
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="14" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
        </svg>
      );
    case 'tasks':
      return (
        <svg {...props}>
          <path d="M9 11l3 3L22 4" />
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
        </svg>
      );
    case 'shield':
      return (
        <svg {...props}>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
      );
    default:
      return null;
  }
}

const ROLE_CONFIG = {
  admin: {
    subtitle: 'FastAPI · DuckDB',
    topbarToken: 'Admin',
    sections: [
      {
        label: 'RBAC & Workflows',
        items: [
          { to: '/projects', label: 'Projects & Roles', icon: 'folder' },
          { to: '/workspaces', label: 'Workspaces & Team', icon: 'shield' },
          { to: '/tasks', label: 'Tasks & Alerts', icon: 'tasks' },
        ],
      },
      {
        label: 'Python Data Engine',
        items: [
          { to: '/datasets', label: 'CSV Datasets', icon: 'database', projectRoute: 'datasets' },
          { to: '/dashboards', label: 'Dashboards', icon: 'chart', projectRoute: 'dashboards' },
        ],
      },
    ],
  },
  editor: {
    subtitle: 'FastAPI · DuckDB',
    topbarToken: 'Editor',
    sections: [
      {
        label: 'Governed API',
        items: [
          { to: '/my-tasks', label: 'My Tasks', icon: 'tasks' },
          { to: '/datasets', label: 'CSV Datasets', icon: 'database', projectRoute: 'datasets' },
          { to: '/dashboards', label: 'Dashboards', icon: 'chart', projectRoute: 'dashboards' },
        ],
      },
    ],
  },
  viewer: {
    subtitle: 'FastAPI · DuckDB',
    topbarToken: 'Viewer',
    sections: [
      {
        label: 'Governed API',
        items: [
          { to: '/my-tasks', label: 'Tasks To Do', icon: 'tasks' },
          { to: '/dashboards', label: 'Dashboards', icon: 'chart', projectRoute: 'dashboards' },
        ],
      },
    ],
  },
};

function getInitials(name, email) {
  const source = (name || email || 'U').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function AppShell({ children }) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const closeNavBtnRef = useRef(null);
  const toggleNavBtnRef = useRef(null);
  const location = useLocation();
  const navigate = useNavigate();
  const { user, primaryRole, themeKey, isAdmin, logout } = useAuth();
  const {
    workspaces,
    activeWorkspaceId,
    activeWorkspace,
    activeProjectId,
    selectWorkspace,
    loading: wsLoading,
  } = useWorkspaceContext();

  const roleConfig = ROLE_CONFIG[themeKey] || ROLE_CONFIG.viewer;
  const docsUrl = env.apiBaseUrl ? `${env.apiBaseUrl}/docs` : '/docs';

  useEffect(() => {
    setSidebarOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const onGlobalKeyDown = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCmdOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, []);

  useEffect(() => {
    if (!sidebarOpen) return undefined;
    closeNavBtnRef.current?.focus();
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        setSidebarOpen(false);
        toggleNavBtnRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sidebarOpen]);

  const handleWorkspaceSwitch = (nextId) => {
    selectWorkspace(nextId);
    if (nextId && location.pathname.startsWith('/workspaces/')) {
      navigate(`/workspaces/${nextId}`);
    } else if (
      location.pathname.startsWith('/projects/') ||
      location.pathname.startsWith('/datasets') ||
      location.pathname.startsWith('/dashboards') ||
      location.pathname.startsWith('/tasks')
    ) {
      navigate(isAdmin ? '/projects' : '/my-tasks');
    }
  };

  const handleLogout = () => {
    logout();
    navigate('/login', { replace: true });
  };

  const initials = getInitials(user?.full_name, user?.email);

  return (
    <div className="app-shell" data-role-theme={themeKey}>
      <a href="#main-content" className="skip-to-content-link">
        Skip to main content
      </a>
      <div
        className={`sidebar-backdrop ${sidebarOpen ? 'is-open' : ''}`}
        aria-hidden="true"
        onClick={() => setSidebarOpen(false)}
      />

      <aside
        id="platform-sidebar"
        className={`app-sidebar ${sidebarOpen ? 'is-open' : ''}`}
        aria-label="Platform navigation"
      >
        <div className="app-brand">
          <div className="d-flex align-items-center gap-2 min-w-0">
            <div className="brand-mark" aria-hidden="true">
              KY
            </div>
            <div className="min-w-0">
              <div className="app-brand-title text-truncate">{env.appTitle}</div>
              <div className="app-brand-subtitle text-truncate">{roleConfig.subtitle}</div>
            </div>
          </div>
          <button
            ref={closeNavBtnRef}
            type="button"
            className="btn btn-sm btn-outline-secondary d-lg-none"
            aria-label="Close navigation"
            onClick={() => {
              setSidebarOpen(false);
              toggleNavBtnRef.current?.focus();
            }}
          >
            ✕
          </button>
        </div>

        <nav aria-label="Primary modules" className="flex-grow-1">
          {roleConfig.sections.map((section) => (
            <div key={section.label}>
              <div className="sidebar-section-label">{section.label}</div>
              {section.items.map((item) => {
                const target =
                  item.projectRoute && activeProjectId
                    ? `/projects/${activeProjectId}/${item.projectRoute}`
                    : item.to;
                return (
                  <NavLink
                    key={item.to}
                    to={target}
                    className={({ isActive }) => `sidebar-nav-link ${isActive ? 'active' : ''}`}
                  >
                    <span className="sidebar-nav-icon">
                      <NavIcon name={item.icon} />
                    </span>
                    <span>{item.label}</span>
                  </NavLink>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="mt-auto pt-3">
          {user && (
            <div className="sidebar-user-card mb-2">
              <div className="d-flex align-items-center gap-2">
                <div className="avatar-circle" aria-hidden="true">
                  {initials}
                </div>
                <div className="min-w-0 flex-grow-1">
                  <div className="fw-semibold text-truncate" style={{ fontSize: '0.82rem' }}>
                    {user.full_name}
                  </div>
                  <div className="text-truncate" style={{ fontSize: '0.71rem', color: 'var(--text-muted)' }}>
                    {user.email}
                  </div>
                </div>
              </div>
              <div
                className="d-flex align-items-center justify-content-between mt-2 pt-2"
                style={{ borderTop: '1px solid var(--border-subtle)' }}
              >
                <span className={`role-chip role-chip--${themeKey}`}>
                  {primaryRole}
                </span>
                <button
                  type="button"
                  className="btn btn-link btn-sm p-0 text-decoration-none fw-medium"
                  style={{ fontSize: '0.74rem', color: 'var(--text-secondary)' }}
                  onClick={handleLogout}
                >
                  Sign Out
                </button>
              </div>
            </div>
          )}

          <a
            href={docsUrl}
            target="_blank"
            rel="noreferrer"
            className="btn btn-outline-secondary btn-sm w-100 d-inline-flex align-items-center justify-content-between"
            style={{ fontSize: '0.74rem' }}
          >
            <span className="font-mono-sm">FastAPI /docs</span>
            <span aria-hidden="true">↗</span>
          </a>
        </div>
      </aside>

      <div className="app-main-column">
        <header className="app-topbar">
          <div className="d-flex align-items-center gap-2 min-w-0">
            <button
              ref={toggleNavBtnRef}
              type="button"
              className="btn btn-outline-secondary btn-sm d-lg-none"
              aria-label="Toggle navigation menu"
              aria-controls="platform-sidebar"
              aria-expanded={sidebarOpen}
              onClick={() => setSidebarOpen((prev) => !prev)}
            >
              ☰ Menu
            </button>
            <span
              className="fw-semibold text-truncate"
              style={{ fontFamily: 'var(--font-display)', fontSize: '0.92rem', color: 'var(--text-primary)' }}
            >
              {activeWorkspace ? activeWorkspace.name : 'Kyubi'}
            </span>
            <span className="role-mode-token" title={`Active JWT role: ${roleConfig.topbarToken}`}>
              <span className="role-mode-dot" aria-hidden="true" />
              JWT · {roleConfig.topbarToken}
            </span>
          </div>

          <div className="d-flex flex-wrap align-items-center gap-2 ms-auto">
            <a
              href={docsUrl}
              target="_blank"
              rel="noreferrer"
              className="btn btn-outline-secondary btn-sm d-none d-xl-inline-flex align-items-center gap-1"
              title="Inspect live FastAPI OpenAPI / Swagger documentation"
            >
              <span className="font-mono-sm">API /v1</span>
              <span aria-hidden="true">↗</span>
            </a>
            <button
              type="button"
              className="cmd-trigger-btn"
              aria-label="Open command palette"
              onClick={() => setCmdOpen(true)}
            >
              <span className="d-inline-flex align-items-center gap-1">
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="11" cy="11" r="8" />
                  <path d="m21 21-4.3-4.3" />
                </svg>
                <span>Search or jump…</span>
              </span>
              <span className="kbd-hint">⌘K</span>
            </button>

            {isAdmin && workspaces.length > 1 && (
              <>
                <label htmlFor="active-workspace-select" className="visually-hidden">
                  Active workspace
                </label>
                <select
                  id="active-workspace-select"
                  aria-label="Active workspace selector"
                  className="form-select form-select-sm"
                  style={{ minWidth: '150px', maxWidth: '210px' }}
                  value={activeWorkspaceId}
                  disabled={wsLoading}
                  onChange={(e) => handleWorkspaceSwitch(e.target.value)}
                >
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.name}
                    </option>
                  ))}
                </select>
              </>
            )}

            <NotificationBell />

            {user && (
              <div className="d-flex align-items-center gap-2 ps-2 border-start">
                <div className="avatar-circle avatar-circle--sm d-none d-sm-inline-flex" aria-hidden="true">
                  {initials}
                </div>
                <span className="small fw-medium d-none d-md-inline" style={{ color: 'var(--text-primary)' }}>
                  {user.full_name}
                </span>
                <button
                  type="button"
                  className="btn btn-outline-secondary btn-sm"
                  onClick={handleLogout}
                >
                  Sign Out
                </button>
              </div>
            )}
          </div>
        </header>

        <main id="main-content" tabIndex={-1} className="app-content">
          {children}
        </main>
      </div>

      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} />
    </div>
  );
}
