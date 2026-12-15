import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { fetchCurrentUser, loginWithPassword, registerAccount } from '../api/authApi';

export const AUTH_TOKEN_STORAGE_KEY = 'analytics_access_token';

const AuthContext = createContext(null);

function readStoredToken() {
  try {
    return window.localStorage?.getItem(AUTH_TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function writeStoredToken(token) {
  try {
    if (token) {
      window.localStorage?.setItem(AUTH_TOKEN_STORAGE_KEY, token);
    } else {
      window.localStorage?.removeItem(AUTH_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / SSR restrictions
  }
}

export function AuthProvider({ children }) {
  const [token, setToken] = useState(() => readStoredToken());
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(() => Boolean(readStoredToken()));

  const logout = useCallback(() => {
    writeStoredToken('');
    setToken('');
    setUser(null);
    setLoading(false);
  }, []);

  const refreshMe = useCallback(async () => {
    const activeToken = readStoredToken();
    if (!activeToken) {
      setUser(null);
      setLoading(false);
      return null;
    }
    setLoading(true);
    try {
      const profile = await fetchCurrentUser();
      setUser(profile);
      return profile;
    } catch {
      logout();
      return null;
    } finally {
      setLoading(false);
    }
  }, [logout]);

  useEffect(() => {
    if (token) {
      refreshMe();
    } else {
      setLoading(false);
    }
  }, [token, refreshMe]);

  useEffect(() => {
    const onUnauthorized = () => {
      logout();
    };
    window.addEventListener('analytics:unauthorized', onUnauthorized);
    return () => window.removeEventListener('analytics:unauthorized', onUnauthorized);
  }, [logout]);

  const login = useCallback(async (email, password) => {
    const data = await loginWithPassword(email, password);
    writeStoredToken(data.access_token);
    setToken(data.access_token);
    setUser(data.user);
    setLoading(false);
    return data.user;
  }, []);

  const register = useCallback(async (email, fullName, password) => {
    const data = await registerAccount(email, fullName, password);
    writeStoredToken(data.access_token);
    setToken(data.access_token);
    setUser(data.user);
    setLoading(false);
    return data.user;
  }, []);

  const isWorkspaceOwner = useMemo(
    () => Boolean(user?.workspaces?.some((w) => w.role === 'OWNER')),
    [user],
  );

  const primaryRole = useMemo(() => {
    if (!user) return null;
    if (isWorkspaceOwner) return 'ADMIN';
    const roles = new Set((user.projects || []).map((p) => p.role));
    if (roles.has('ADMIN')) return 'ADMIN';
    if (roles.has('EDITOR')) return 'EDITOR';
    if (roles.has('VIEWER')) return 'VIEWER';
    return 'VIEWER';
  }, [user, isWorkspaceOwner]);

  const isAdmin = primaryRole === 'ADMIN';
  const isEditor = primaryRole === 'EDITOR';
  const isViewer = primaryRole === 'VIEWER';

  const themeKey = isAdmin ? 'admin' : isEditor ? 'editor' : 'viewer';

  const getProjectRole = useCallback(
    (projectId) => {
      if (!user) return null;
      if (isWorkspaceOwner) return 'ADMIN';
      const match = (user.projects || []).find((p) => p.project_id === projectId);
      return match?.role || null;
    },
    [user, isWorkspaceOwner],
  );

  const canManageProject = useCallback(
    (projectId) => {
      if (isWorkspaceOwner) return true;
      return getProjectRole(projectId) === 'ADMIN';
    },
    [isWorkspaceOwner, getProjectRole],
  );

  const canEditProject = useCallback(
    (projectId) => {
      if (isWorkspaceOwner) return true;
      const role = getProjectRole(projectId);
      return role === 'ADMIN' || role === 'EDITOR';
    },
    [isWorkspaceOwner, getProjectRole],
  );

  const value = useMemo(
    () => ({
      token,
      user,
      primaryRole,
      isWorkspaceOwner,
      isAdmin,
      isEditor,
      isViewer,
      themeKey,
      getProjectRole,
      canManageProject,
      canEditProject,
      isAuthenticated: Boolean(token && user),
      loading,
      login,
      register,
      logout,
      refreshMe,
    }),
    [
      token,
      user,
      primaryRole,
      isWorkspaceOwner,
      isAdmin,
      isEditor,
      isViewer,
      themeKey,
      getProjectRole,
      canManageProject,
      canEditProject,
      loading,
      login,
      register,
      logout,
      refreshMe,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return ctx;
}
