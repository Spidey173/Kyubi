import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { listWorkspaceProjects } from '../api/workspacesApi';
import { env } from '../config/env';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWorkspaceContext } from '../context/WorkspaceContext';

const DEMO_ROLES = [
  { key: 'admin', label: 'Switch to Admin', email: 'admin@analytics.dev', password: 'Admin@1234', badge: 'ADMIN' },
  { key: 'editor', label: 'Switch to Editor', email: 'editor@analytics.dev', password: 'Editor@1234', badge: 'EDITOR' },
  { key: 'viewer', label: 'Switch to Viewer', email: 'viewer@analytics.dev', password: 'Viewer@1234', badge: 'VIEWER' },
];

export function CommandPalette({ open, onClose }) {
  const navigate = useNavigate();
  const inputRef = useRef(null);
  const { isAdmin, isViewer, themeKey, login } = useAuth();
  const { activeWorkspaceId, activeProjectId, selectProject } = useWorkspaceContext();
  const { notifySuccess, notifyError } = useToast();

  const [query, setQuery] = useState('');
  const [projects, setProjects] = useState([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [switchingRole, setSwitchingRole] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveIndex(0);
      return;
    }
    requestAnimationFrame(() => inputRef.current?.focus());
    if (!activeWorkspaceId) {
      setProjects([]);
      return;
    }
    const controller = new AbortController();
    listWorkspaceProjects(activeWorkspaceId, { limit: 50, offset: 0 }, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) {
          setProjects(res.items || []);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setProjects([]);
      });
    return () => controller.abort();
  }, [open, activeWorkspaceId]);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = [];

    const navItems = [
      ...(isAdmin
        ? [
            { id: 'nav-projects', group: 'Navigation', label: 'Projects & Roles', meta: '/projects', action: () => navigate('/projects') },
            { id: 'nav-workspaces', group: 'Navigation', label: 'Workspaces & Team', meta: '/workspaces', action: () => navigate('/workspaces') },
            { id: 'nav-tasks', group: 'Navigation', label: 'Tasks & Alerts', meta: '/tasks', action: () => navigate('/tasks') },
          ]
        : [
            { id: 'nav-my-tasks', group: 'Navigation', label: isViewer ? 'Tasks To Do' : 'My Tasks', meta: '/my-tasks', action: () => navigate('/my-tasks') },
          ]),
      ...(!isViewer
        ? [
            {
              id: 'nav-datasets',
              group: 'Navigation',
              label: 'CSV Datasets',
              meta: activeProjectId ? 'Active project' : '/datasets',
              action: () => navigate(activeProjectId ? `/projects/${activeProjectId}/datasets` : '/datasets'),
            },
          ]
        : []),
      {
        id: 'nav-dashboards',
        group: 'Navigation',
        label: 'Dashboards',
        meta: activeProjectId ? 'Active project' : '/dashboards',
        action: () => navigate(activeProjectId ? `/projects/${activeProjectId}/dashboards` : '/dashboards'),
      },
      { id: 'nav-alerts', group: 'Navigation', label: 'Notifications', meta: '/notifications', action: () => navigate('/notifications') },
    ];

    for (const item of navItems) {
      if (!q || item.label.toLowerCase().includes(q) || item.meta.toLowerCase().includes(q)) {
        list.push(item);
      }
    }

    for (const proj of projects) {
      if (!q || proj.name.toLowerCase().includes(q) || (proj.slug || '').toLowerCase().includes(q)) {
        list.push({
          id: `proj-${proj.id}`,
          group: 'Projects',
          label: proj.name,
          meta: proj.slug || proj.status,
          action: () => {
            selectProject(proj.id);
            navigate(isViewer ? `/projects/${proj.id}/dashboards` : `/projects/${proj.id}/datasets`);
          },
        });
      }
    }

    for (const demo of DEMO_ROLES) {
      if (!q || demo.label.toLowerCase().includes(q) || demo.badge.toLowerCase().includes(q) || 'role demo switch'.includes(q)) {
        list.push({
          id: `demo-${demo.key}`,
          group: 'Demo Roles',
          label: demo.label,
          meta: themeKey === demo.key ? 'Current' : demo.email,
          disabled: themeKey === demo.key || switchingRole,
          action: async () => {
            if (themeKey === demo.key || switchingRole) return;
            setSwitchingRole(true);
            try {
              await login(demo.email, demo.password);
              notifySuccess('Role Switched', `Signed in as ${demo.badge}.`);
              navigate(demo.key === 'admin' ? '/projects' : '/my-tasks', { replace: true });
            } catch (err) {
              notifyError('Role Switch Failed', err?.message || 'Could not switch demo account.');
            } finally {
              setSwitchingRole(false);
            }
          },
        });
      }
    }

    const docsUrl = env.apiBaseUrl ? `${env.apiBaseUrl}/docs` : '/docs';
    if (!q || 'fastapi swagger openapi docs python api backend'.includes(q) || 'open fastapi swagger'.includes(q)) {
      list.push({
        id: 'api-swagger-docs',
        group: 'Python Backend & API',
        label: 'Open FastAPI Swagger UI (/docs)',
        meta: '/docs ↗',
        action: () => window.open(docsUrl, '_blank', 'noopener,noreferrer'),
      });
    }

    return list;
  }, [query, isAdmin, isViewer, activeProjectId, projects, themeKey, switchingRole, navigate, selectProject, login, notifySuccess, notifyError]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) return null;

  const grouped = items.reduce((acc, item) => {
    if (!acc[item.group]) acc[item.group] = [];
    acc[item.group].push(item);
    return acc;
  }, {});

  const handleKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (items.length ? (prev + 1) % items.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (items.length ? (prev - 1 + items.length) % items.length : 0));
    } else if (e.key === 'Enter' && items[activeIndex]) {
      e.preventDefault();
      const chosen = items[activeIndex];
      if (!chosen.disabled) {
        onClose();
        chosen.action();
      }
    }
  };

  let flatIdx = -1;

  return (
    <div
      className="cmd-palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onClick={onClose}
    >
      <div
        className="cmd-palette-dialog"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="cmd-palette-input-wrap">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ color: 'var(--text-muted)', flexShrink: 0 }}
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            className="cmd-palette-input"
            placeholder="Jump to a page, project, API docs, or switch JWT role..."
            aria-label="Search commands, projects, and roles"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span className="kbd-hint">ESC</span>
        </div>

        <div className="cmd-palette-list">
          {items.length === 0 ? (
            <div className="p-3 text-center small text-secondary">
              No matching pages, projects, or roles.
            </div>
          ) : (
            Object.entries(grouped).map(([groupName, groupItems]) => (
              <div key={groupName}>
                <div className="cmd-palette-group-label">{groupName}</div>
                {groupItems.map((item) => {
                  flatIdx += 1;
                  const idx = flatIdx;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={item.disabled}
                      className={`cmd-palette-item ${idx === activeIndex ? 'is-active' : ''}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => {
                        if (!item.disabled) {
                          onClose();
                          item.action();
                        }
                      }}
                    >
                      <span className="fw-medium">{item.label}</span>
                      <span className="font-mono-sm text-muted">{item.meta}</span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="cmd-palette-footer">
          <span>↑↓ Navigate · ↵ Select</span>
          <span className="font-mono-sm">Cmd/Ctrl + K</span>
        </div>
      </div>
    </div>
  );
}
