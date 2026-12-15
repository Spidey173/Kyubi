import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { ToastContainer } from '../components/ToastContainer';
import { AuthProvider, useAuth } from '../context/AuthContext';
import { NotificationProvider } from '../context/NotificationContext';
import { ToastProvider } from '../context/ToastContext';
import { WorkspaceProvider } from '../context/WorkspaceContext';
import { AppShell } from '../layouts/AppShell';
import { LoginPage } from '../pages/LoginPage';
import { NotFoundPage } from '../pages/NotFoundPage';
import { ProjectDetailPage } from '../pages/projects/ProjectDetailPage';
import { ProjectsPage } from '../pages/projects/ProjectsPage';
import { WorkspaceDetailPage } from '../pages/workspaces/WorkspaceDetailPage';
import { WorkspacesPage } from '../pages/workspaces/WorkspacesPage';

const DatasetsPage = lazy(() =>
  import('../pages/datasets/DatasetsPage').then((m) => ({ default: m.DatasetsPage })),
);
const CsvUploadPage = lazy(() =>
  import('../pages/datasets/CsvUploadPage').then((m) => ({ default: m.CsvUploadPage })),
);
const DatasetWorkspacePage = lazy(() =>
  import('../pages/datasets/DatasetWorkspacePage').then((m) => ({
    default: m.DatasetWorkspacePage,
  })),
);
const AnalyticsStudioPage = lazy(() =>
  import('../pages/analytics/AnalyticsStudioPage').then((m) => ({
    default: m.AnalyticsStudioPage,
  })),
);
const ReportsPage = lazy(() =>
  import('../pages/reports/ReportsPage').then((m) => ({
    default: m.ReportsPage,
  })),
);
const DashboardsPage = lazy(() =>
  import('../pages/dashboards/DashboardsPage').then((m) => ({ default: m.DashboardsPage })),
);
const DashboardDetailPage = lazy(() =>
  import('../pages/dashboards/DashboardDetailPage').then((m) => ({
    default: m.DashboardDetailPage,
  })),
);
const DashboardBuilderPage = lazy(() =>
  import('../pages/dashboards/DashboardBuilderPage').then((m) => ({
    default: m.DashboardBuilderPage,
  })),
);
const DashboardViewerPage = lazy(() =>
  import('../pages/dashboards/DashboardViewerPage').then((m) => ({
    default: m.DashboardViewerPage,
  })),
);
const DashboardSharingPage = lazy(() =>
  import('../pages/dashboards/DashboardSharingPage').then((m) => ({
    default: m.DashboardSharingPage,
  })),
);
const AdminTasksHubPage = lazy(() =>
  import('../pages/tasks/AdminTasksHubPage').then((m) => ({
    default: m.AdminTasksHubPage,
  })),
);
const MyTasksHubPage = lazy(() =>
  import('../pages/tasks/MyTasksHubPage').then((m) => ({
    default: m.MyTasksHubPage,
  })),
);
const NotificationsPage = lazy(() =>
  import('../pages/notifications/NotificationsPage').then((m) => ({
    default: m.NotificationsPage,
  })),
);
const PublicSharedDashboardPage = lazy(() =>
  import('../pages/sharing/PublicSharedDashboardPage').then((m) => ({
    default: m.PublicSharedDashboardPage,
  })),
);

function RequireAuth({ children }) {
  const { isAuthenticated, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="min-vh-100 d-flex align-items-center justify-content-center bg-light">
        <LoadingSpinner label="Verifying session..." />
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }

  return children;
}

function RoleHomeRedirect() {
  const { isAdmin } = useAuth();
  return <Navigate to={isAdmin ? '/projects' : '/my-tasks'} replace />;
}

function RoleTaskDetailRedirect() {
  const { isAdmin } = useAuth();
  return <Navigate to={isAdmin ? '/tasks' : '/my-tasks'} replace />;
}

function TenantApplicationRoutes() {
  return (
    <RequireAuth>
      <WorkspaceProvider>
        <NotificationProvider>
          <AppShell>
            <Suspense
              fallback={
                <div className="surface-card p-4">
                  <LoadingSpinner label="Loading workspace module..." />
                </div>
              }
            >
              <Routes>
                <Route path="/" element={<RoleHomeRedirect />} />
                <Route path="/my-tasks" element={<MyTasksHubPage />} />
                <Route path="/tasks" element={<AdminTasksHubPage />} />
                <Route path="/tasks/:taskId" element={<RoleTaskDetailRedirect />} />
                <Route path="/projects/:projectId/tasks" element={<AdminTasksHubPage />} />
                <Route path="/notifications" element={<NotificationsPage />} />
                <Route path="/workspaces" element={<WorkspacesPage />} />
                <Route path="/workspaces/:workspaceId" element={<WorkspaceDetailPage />} />
                <Route path="/workspaces/:workspaceId/projects" element={<ProjectsPage />} />
                <Route path="/projects" element={<ProjectsPage />} />
                <Route path="/projects/:projectId" element={<ProjectDetailPage />} />
                <Route path="/projects/:projectId/datasets" element={<DatasetsPage />} />
                <Route path="/projects/:projectId/datasets/upload" element={<CsvUploadPage />} />
                <Route path="/projects/:projectId/analytics" element={<AnalyticsStudioPage />} />
                <Route path="/projects/:projectId/dashboards" element={<DashboardsPage />} />
                <Route path="/projects/:projectId/reports" element={<ReportsPage />} />
                <Route path="/datasets" element={<DatasetsPage />} />
                <Route path="/datasets/:datasetId" element={<DatasetWorkspacePage />} />
                <Route path="/datasets/:datasetId/:tab" element={<DatasetWorkspacePage />} />
                <Route path="/analytics" element={<AnalyticsStudioPage />} />
                <Route path="/dashboards" element={<DashboardsPage />} />
                <Route path="/reports" element={<ReportsPage />} />
                <Route path="/dashboards/:dashboardId" element={<DashboardDetailPage />} />
                <Route path="/dashboards/:dashboardId/builder" element={<DashboardBuilderPage />} />
                <Route path="/dashboards/:dashboardId/view" element={<DashboardViewerPage />} />
                <Route path="/dashboards/:dashboardId/sharing" element={<DashboardSharingPage />} />
                <Route path="*" element={<NotFoundPage />} />
              </Routes>
            </Suspense>
          </AppShell>
        </NotificationProvider>
      </WorkspaceProvider>
    </RequireAuth>
  );
}

export function AppRouter() {
  return (
    <AuthProvider>
      <ToastProvider>
        <Suspense
          fallback={
            <div className="container py-5">
              <div className="surface-card p-4">
                <LoadingSpinner label="Loading..." />
              </div>
            </div>
          }
        >
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/shared/dashboards/:token" element={<PublicSharedDashboardPage />} />
            <Route path="/shared/:token" element={<PublicSharedDashboardPage />} />
            <Route path="*" element={<TenantApplicationRoutes />} />
          </Routes>
        </Suspense>
        <ToastContainer />
      </ToastProvider>
    </AuthProvider>
  );
}
