import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';
import { vi } from 'vitest';

configure({ asyncUtilTimeout: 4000 });

function createMemoryStorage() {
  let store = new Map();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store = new Map();
    },
    getItem(key) {
      const k = String(key);
      return store.has(k) ? store.get(k) : null;
    },
    key(index) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key) {
      store.delete(String(key));
    },
    setItem(key, value) {
      store.set(String(key), String(value));
    },
  };
}

for (const storageKey of ['localStorage', 'sessionStorage']) {
  const existing = window[storageKey];
  if (!existing || typeof existing.clear !== 'function') {
    const polyfill = createMemoryStorage();
    Object.defineProperty(window, storageKey, {
      configurable: true,
      writable: true,
      value: polyfill,
    });
    Object.defineProperty(globalThis, storageKey, {
      configurable: true,
      writable: true,
      value: polyfill,
    });
  }
}

const DEFAULT_TEST_USER = {
  id: 'u-test-admin',
  email: 'admin@kyubi.test',
  full_name: 'Test Workspace Owner',
  status: 'active',
  workspaces: [{ workspace_id: 'ws-a', workspace_name: 'Alpha Org', role: 'OWNER' }],
  projects: [
    {
      project_id: 'proj-1',
      project_name: 'Test Project',
      workspace_id: 'ws-a',
      role: 'ADMIN',
    },
  ],
};

vi.mock('../context/AuthContext', () => ({
  AUTH_TOKEN_STORAGE_KEY: 'analytics_access_token',
  AuthProvider: ({ children }) => children,
  useAuth: () => ({
    token: 'test-jwt-token',
    user: DEFAULT_TEST_USER,
    primaryRole: 'ADMIN',
    isWorkspaceOwner: true,
    isAdmin: true,
    isEditor: false,
    isViewer: false,
    themeKey: 'admin',
    getProjectRole: () => 'ADMIN',
    canManageProject: () => true,
    canEditProject: () => true,
    isAuthenticated: true,
    loading: false,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    refreshMe: vi.fn(),
  }),
}));
