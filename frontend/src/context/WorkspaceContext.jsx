import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { isCanceledError } from '../api/client';
import { listWorkspaces } from '../api/workspacesApi';
import { useLatestRequest } from '../hooks/useLatestRequest';

const STORAGE_WS_KEY = 'analytics.selectedWorkspaceId';
const STORAGE_PROJ_KEY = 'analytics.selectedProjectId';

const WorkspaceContext = createContext(null);

export function WorkspaceProvider({ children }) {
  const [workspaces, setWorkspaces] = useState([]);
  const [activeWorkspaceId, setActiveWorkspaceIdState] = useState(() => {
    try {
      return window.localStorage.getItem(STORAGE_WS_KEY) || '';
    } catch {
      return '';
    }
  });
  const [activeProjectId, setActiveProjectIdState] = useState(() => {
    try {
      return window.localStorage.getItem(STORAGE_PROJ_KEY) || '';
    } catch {
      return '';
    }
  });
  const [workspaceEpoch, setWorkspaceEpoch] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const { begin: beginRefresh } = useLatestRequest();

  const persistWs = useCallback((wsId) => {
    try {
      if (wsId) {
        window.localStorage.setItem(STORAGE_WS_KEY, wsId);
      } else {
        window.localStorage.removeItem(STORAGE_WS_KEY);
      }
    } catch {
      // Ignore storage access restriction cleanly.
    }
  }, []);

  const persistProj = useCallback((projId) => {
    try {
      if (projId) {
        window.localStorage.setItem(STORAGE_PROJ_KEY, projId);
      } else {
        window.localStorage.removeItem(STORAGE_PROJ_KEY);
      }
    } catch {
      // Ignore storage access restriction cleanly.
    }
  }, []);

  const selectWorkspace = useCallback(
    (nextWorkspaceId) => {
      const normalized = nextWorkspaceId || '';
      setActiveWorkspaceIdState((prev) => {
        if (prev !== normalized) {
          setActiveProjectIdState('');
          persistProj('');
          setWorkspaceEpoch((e) => e + 1);
        }
        return normalized;
      });
      persistWs(normalized);
    },
    [persistWs, persistProj],
  );

  const selectProject = useCallback(
    (nextProjectId) => {
      const normalized = nextProjectId || '';
      setActiveProjectIdState(normalized);
      persistProj(normalized);
    },
    [persistProj],
  );

  const refreshWorkspaces = useCallback(
    async ({ signal: externalSignal } = {}) => {
      const { signal, isCurrent, cleanup } = beginRefresh(externalSignal);
      setLoading(true);
      setError(null);
      try {
        const res = await listWorkspaces({ limit: 100, offset: 0 }, { signal });
        if (!isCurrent()) {
          return;
        }
        const items = res.items || [];
        setWorkspaces(items);
        setActiveWorkspaceIdState((prev) => {
          const valid = prev && items.some((w) => w.id === prev);
          const next = valid ? prev : items[0]?.id || '';
          if (next !== prev) {
            setActiveProjectIdState('');
            persistProj('');
            setWorkspaceEpoch((e) => e + 1);
          }
          persistWs(next);
          return next;
        });
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
        if (isCurrent()) {
          setLoading(false);
        }
      }
    },
    [beginRefresh, persistWs, persistProj],
  );

  useEffect(() => {
    const controller = new AbortController();
    refreshWorkspaces({ signal: controller.signal });
    return () => controller.abort();
  }, [refreshWorkspaces]);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) || null,
    [workspaces, activeWorkspaceId],
  );

  const value = useMemo(
    () => ({
      workspaces,
      activeWorkspaceId,
      activeWorkspace,
      activeProjectId,
      workspaceEpoch,
      loading,
      error,
      selectWorkspace,
      selectProject,
      refreshWorkspaces,
    }),
    [
      workspaces,
      activeWorkspaceId,
      activeWorkspace,
      activeProjectId,
      workspaceEpoch,
      loading,
      error,
      selectWorkspace,
      selectProject,
      refreshWorkspaces,
    ],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useWorkspaceContext() {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) {
    throw new Error('useWorkspaceContext must be used inside WorkspaceProvider.');
  }
  return ctx;
}
