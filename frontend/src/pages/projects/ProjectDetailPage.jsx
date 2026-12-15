import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { listProjectDatasets } from '../../api/datasetsApi';
import {
  addProjectMember,
  archiveProject,
  getProject,
  listProjectMembers,
  removeProjectMember,
  updateProject,
  updateProjectMember,
} from '../../api/projectsApi';
import { listWorkspaceMembers } from '../../api/workspacesApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { DataTable } from '../../components/DataTable';
import { ErrorAlert } from '../../components/ErrorAlert';
import { LoadingSpinner } from '../../components/LoadingSpinner';
import { StatusBadge } from '../../components/StatusBadge';
import { UtilityHeader } from '../../components/UtilityHeader';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { formatDateTime } from '../../utils/formatters';
import { runOptimisticUpdate } from '../../utils/optimistic';

function memberInitials(name, email) {
  const src = (name || email || 'U').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return src.slice(0, 2).toUpperCase();
}

export function ProjectDetailPage() {
  const { projectId } = useParams();
  const { user, canManageProject, canEditProject, getProjectRole, isAdmin } = useAuth();
  const { selectProject, selectWorkspace } = useWorkspaceContext();
  const { notifySuccess, notifyError } = useToast();

  const [project, setProject] = useState(null);
  const [members, setMembers] = useState([]);
  const [membersTotal, setMembersTotal] = useState(0);
  const [workspaceMembers, setWorkspaceMembers] = useState([]);
  const [recentDatasets, setRecentDatasets] = useState([]);
  const [datasetTotal, setDatasetTotal] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const { begin: beginLoad, cancel: cancelLoad } = useLatestRequest();

  const [editOpen, setEditOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);

  const [confirmArchiveOpen, setConfirmArchiveOpen] = useState(false);
  const [archiving, setArchiving] = useState(false);

  const [assignUserId, setAssignUserId] = useState('');
  const [assignRole, setAssignRole] = useState('EDITOR');
  const [assigning, setAssigning] = useState(false);
  const [busyMemberId, setBusyMemberId] = useState(null);

  const isManager = canManageProject(projectId);
  const isEditor = canEditProject(projectId);
  const currentProjectRole = (getProjectRole(projectId) || (isAdmin ? 'ADMIN' : 'VIEWER')).toUpperCase();

  const loadProject = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!projectId) {
        cancelLoad();
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = beginLoad(externalSignal);
      setLoading(true);
      setError(null);
      try {
        const [projData, membersData, datasetsData] = await Promise.all([
          getProject(projectId, { signal }),
          listProjectMembers(projectId, { limit: 50, offset: 0 }, { signal }),
          listProjectDatasets(projectId, { limit: 6, offset: 0 }, { signal }),
        ]);
        if (!isCurrent()) return;
        setProject(projData);
        setEditName(projData.name);
        setEditDesc(projData.description || '');
        setMembers(membersData.items || []);
        setMembersTotal(membersData.meta?.total ?? 0);
        setRecentDatasets(datasetsData.items || []);
        setDatasetTotal(datasetsData.meta?.total ?? 0);

        if (projData.workspace_id) {
          selectWorkspace(projData.workspace_id);
          try {
            const wsMem = await listWorkspaceMembers(
              projData.workspace_id,
              { limit: 100, offset: 0 },
              { signal },
            );
            if (isCurrent()) {
              setWorkspaceMembers(wsMem.items || []);
            }
          } catch {
            // Non-owners may not have workspace member list permission
          }
        }
        selectProject(projData.id);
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
    [beginLoad, cancelLoad, projectId, selectProject, selectWorkspace],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadProject({ signal: controller.signal });
    return () => controller.abort();
  }, [loadProject]);

  const handleSave = async (e) => {
    e.preventDefault();
    if (saving || !projectId) return;
    setSaving(true);
    setSaveError(null);
    try {
      const updated = await updateProject(projectId, {
        name: editName.trim(),
        description: editDesc.trim() || null,
      });
      setProject(updated);
      setEditOpen(false);
      notifySuccess('Project Updated', `Saved settings for "${updated.name}".`);
    } catch (err) {
      setSaveError(err);
      notifyError('Unable to Update Project', err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleArchiveToggle = async () => {
    if (archiving || !project) return;
    const isArchiving = project.status === 'active';
    const nextStatus = isArchiving ? 'archived' : 'active';
    setArchiving(true);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const prevProject = project;
          setProject({ ...project, status: nextStatus });
          setConfirmArchiveOpen(false);
          return prevProject;
        },
        commit: () =>
          isArchiving
            ? archiveProject(project.id)
            : updateProject(project.id, { status: 'active' }),
        rollback: (prevProject) => setProject(prevProject),
        onSuccess: (updated) => {
          setProject(updated);
          notifySuccess(
            updated.status === 'archived' ? 'Project Archived' : 'Project Restored',
            `"${updated.name}" status is now ${updated.status}.`,
          );
        },
        onError: (err) => notifyError('Lifecycle Change Failed', err.message),
      });
    } finally {
      setArchiving(false);
    }
  };

  const handleAssignMember = async (e) => {
    e.preventDefault();
    if (!assignUserId || assigning || !projectId) return;
    setAssigning(true);
    try {
      await addProjectMember(projectId, {
        user_id: assignUserId,
        role: assignRole,
      });
      notifySuccess('Role Assigned', `Member added to project as ${assignRole}.`);
      setAssignUserId('');
      await loadProject();
    } catch (err) {
      notifyError('Could Not Assign Role', err.message);
    } finally {
      setAssigning(false);
    }
  };

  const handleUpdateRole = async (member, nextRole) => {
    if (!projectId || busyMemberId) return;
    setBusyMemberId(member.user_id);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const prevMembers = members;
          setMembers((curr) =>
            curr.map((m) => (m.user_id === member.user_id ? { ...m, role: nextRole } : m)),
          );
          return prevMembers;
        },
        commit: () => updateProjectMember(projectId, member.user_id, { role: nextRole }),
        rollback: (prevMembers) => setMembers(prevMembers),
        onSuccess: () => notifySuccess('Role Updated', `${member.full_name} is now ${nextRole}.`),
        onError: (err) => notifyError('Role Update Failed', err.message),
      });
    } finally {
      setBusyMemberId(null);
    }
  };

  const handleRemoveMember = async (member) => {
    if (!projectId || busyMemberId) return;
    setBusyMemberId(member.user_id);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const snapshot = { prevMembers: members, prevTotal: membersTotal };
          setMembers((curr) => curr.filter((m) => m.user_id !== member.user_id));
          setMembersTotal((prev) => Math.max(0, prev - 1));
          return snapshot;
        },
        commit: () => removeProjectMember(projectId, member.user_id),
        rollback: ({ prevMembers, prevTotal }) => {
          setMembers(prevMembers);
          setMembersTotal(prevTotal);
        },
        onSuccess: () =>
          notifySuccess('Member Removed', `${member.full_name} was removed from this project.`),
        onError: (err) => notifyError('Remove Failed', err.message),
      });
    } finally {
      setBusyMemberId(null);
    }
  };

  if (loading && !project) {
    return (
      <div className="surface-card p-4">
        <LoadingSpinner label="Loading project workspace..." />
      </div>
    );
  }

  const assignedIds = new Set(members.map((m) => m.user_id));
  const unassignedWorkspaceMembers = workspaceMembers.filter((wm) => !assignedIds.has(wm.user_id));

  return (
    <div className="container-fluid px-0">
      <Breadcrumbs
        items={[
          { label: 'Projects', to: '/projects' },
          { label: project?.name || 'Project Details' },
        ]}
      />

      <ErrorAlert error={error} onRetry={() => loadProject()} />

      {project && (
        <UtilityHeader
          eyebrow="01 / Project RBAC & Schema Scope"
          title={project.name}
          subtitle={project.description || 'Manage PostgreSQL project RBAC, FastAPI CSV ingestion, and governed DuckDB views.'}
          badges={
            <>
              <span className={`role-chip role-chip--${currentProjectRole.toLowerCase()}`}>
                {currentProjectRole}
              </span>
              <StatusBadge status={project.status} label={project.status} />
            </>
          }
          actions={
            <>
              {isManager && (
                <>
                  <Link to={`/projects/${project.id}/tasks`} className="btn btn-outline-secondary btn-sm">
                    Assign CSV Tasks
                  </Link>
                  <button
                    type="button"
                    className="btn btn-outline-secondary btn-sm"
                    disabled={project.status === 'archived'}
                    onClick={() => setEditOpen((prev) => !prev)}
                  >
                    {editOpen ? 'Cancel Edit' : 'Edit'}
                  </button>
                  <button
                    type="button"
                    className={project.status === 'active' ? 'btn btn-outline-danger btn-sm' : 'btn btn-outline-secondary btn-sm'}
                    onClick={() => setConfirmArchiveOpen(true)}
                  >
                    {project.status === 'active' ? 'Archive Project' : 'Restore Project'}
                  </button>
                </>
              )}
              <Link to={`/projects/${project.id}/dashboards`} className="btn btn-outline-secondary btn-sm">
                Dashboards
              </Link>
              {isEditor && project.status === 'active' && (
                <Link to={`/projects/${project.id}/datasets/upload`} className="btn btn-teal btn-sm">
                  + Upload CSV
                </Link>
              )}
            </>
          }
          metrics={[
            { label: 'Slug', value: project.slug, hint: 'Identifier' },
            { label: 'CSV Datasets', value: String(datasetTotal ?? '—'), hint: 'Indexed' },
            { label: 'Assigned Members', value: String(membersTotal), hint: 'RBAC' },
            { label: 'Created', value: formatDateTime(project.created_at) },
          ]}
        />
      )}

      {!isEditor && project && (
        <div className="readonly-notice-banner" role="status">
          <span className="font-mono-sm fw-bold">VIEWER</span>
          <span>
            You have <strong>VIEWER</strong> access to this project. Check your assigned tasks or open live dashboards.
          </span>
        </div>
      )}

      {isManager && project && editOpen && (
        <div className="surface-card p-3 mb-4">
          <h2 className="h6 fw-bold mb-3">Edit Project Details</h2>
          <ErrorAlert title="Save Failed" error={saveError} />
          <form onSubmit={handleSave} className="row g-3">
            <div className="col-md-5">
              <label htmlFor="proj-edit-name" className="form-label small fw-semibold">
                Name
              </label>
              <input
                id="proj-edit-name"
                type="text"
                required
                minLength={2}
                maxLength={150}
                className="form-control form-control-sm"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
              />
            </div>
            <div className="col-md-7">
              <label htmlFor="proj-edit-desc" className="form-label small fw-semibold">
                Description
              </label>
              <input
                id="proj-edit-desc"
                type="text"
                maxLength={2000}
                className="form-control form-control-sm"
                value={editDesc}
                onChange={(e) => setEditDesc(e.target.value)}
              />
            </div>
            <div className="col-12 d-flex justify-content-end gap-2">
              <button
                type="button"
                className="btn btn-outline-secondary btn-sm"
                onClick={() => setEditOpen(false)}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn-teal btn-sm" disabled={saving}>
                {saving ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>
        </div>
      )}

      {project && (
        <div className="row g-4">
          <div className="col-lg-5">
            <div className="d-flex justify-content-between align-items-center mb-2">
              <h2 className="h6 fw-bold mb-0">CSV Datasets</h2>
              <Link to={`/projects/${project.id}/datasets`} className="small text-decoration-none fw-medium">
                View All Datasets &rarr;
              </Link>
            </div>
            <DataTable
              loading={loading}
              rows={recentDatasets}
              emptyTitle="No datasets uploaded yet"
              emptyDescription={
                isEditor
                  ? 'Upload a CSV file to start cleaning and building dashboards.'
                  : 'No datasets have been uploaded to this project yet.'
              }
              columns={[
                {
                  key: 'name',
                  label: 'Dataset',
                  render: (ds) => (
                    <Link to={`/datasets/${ds.id}`} className="fw-semibold text-decoration-none">
                      {ds.name}
                    </Link>
                  ),
                },
                {
                  key: 'status',
                  label: 'Status',
                  render: (ds) => <StatusBadge status={ds.status} label={ds.status} />,
                },
                {
                  key: 'active_version_id',
                  label: 'Version',
                  render: (ds) =>
                    ds.active_version_id ? (
                      <StatusBadge status="active" label="Active" />
                    ) : (
                      <StatusBadge status="neutral" label="Draft" />
                    ),
                },
              ]}
            />
          </div>

          <div className="col-lg-7">
            <div className="d-flex justify-content-between align-items-center mb-2">
              <h2 className="h6 fw-bold mb-0">Project Team &amp; Role Assignment</h2>
              <span className="font-mono-sm text-muted">{membersTotal} member(s)</span>
            </div>

            {isManager && (
              <div className="surface-card p-3 mb-3">
                <form onSubmit={handleAssignMember} className="row g-2 align-items-end">
                  <div className="col-md-6">
                    <label htmlFor="proj-assign-user" className="form-label small fw-semibold mb-1">
                      Add Person from Workspace
                    </label>
                    <select
                      id="proj-assign-user"
                      className="form-select form-select-sm"
                      value={assignUserId}
                      onChange={(e) => setAssignUserId(e.target.value)}
                    >
                      <option value="">
                        {unassignedWorkspaceMembers.length > 0
                          ? 'Select a person to assign...'
                          : 'All workspace members already assigned'}
                      </option>
                      {unassignedWorkspaceMembers.map((wm) => (
                        <option key={wm.user_id} value={wm.user_id}>
                          {wm.full_name} ({wm.email})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="col-md-3">
                    <label htmlFor="proj-assign-role" className="form-label small fw-semibold mb-1">
                      Project Role
                    </label>
                    <select
                      id="proj-assign-role"
                      className="form-select form-select-sm"
                      value={assignRole}
                      onChange={(e) => setAssignRole(e.target.value)}
                    >
                      <option value="EDITOR">EDITOR</option>
                      <option value="VIEWER">VIEWER</option>
                      <option value="ADMIN">ADMIN</option>
                    </select>
                  </div>
                  <div className="col-md-3 d-grid">
                    <button
                      type="submit"
                      className="btn btn-teal btn-sm"
                      disabled={!assignUserId || assigning}
                    >
                      {assigning ? 'Assigning...' : '+ Assign Role'}
                    </button>
                  </div>
                </form>
                {unassignedWorkspaceMembers.length === 0 && project.workspace_id && (
                  <div className="small text-muted mt-2">
                    Need to invite someone new?{' '}
                    <Link to={`/workspaces/${project.workspace_id}`} className="text-decoration-none">
                      Add them in Workspace Team first &rarr;
                    </Link>
                  </div>
                )}
              </div>
            )}

            <DataTable
              loading={loading}
              rows={members}
              emptyTitle="No project members assigned yet"
              columns={[
                {
                  key: 'full_name',
                  label: 'Member',
                  render: (m) => (
                    <div className="d-flex align-items-center gap-2">
                      <div className="avatar-circle avatar-circle--sm" aria-hidden="true">
                        {memberInitials(m.full_name, m.email)}
                      </div>
                      <div className="min-w-0">
                        <div className="fw-semibold text-truncate">{m.full_name}</div>
                        <div className="text-muted small text-truncate">{m.email}</div>
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'role',
                  label: 'Role',
                  render: (m) => {
                    const r = String(m.role || 'VIEWER').toUpperCase();
                    const currentUserId = user?.id || user?.user_id;
                    if (isManager && m.user_id !== currentUserId) {
                      return (
                        <select
                          aria-label={`Project role for ${m.full_name}`}
                          className="form-select form-select-sm"
                          style={{ width: '115px' }}
                          value={r}
                          disabled={busyMemberId === m.user_id}
                          onChange={(e) => handleUpdateRole(m, e.target.value)}
                        >
                          <option value="ADMIN">ADMIN</option>
                          <option value="EDITOR">EDITOR</option>
                          <option value="VIEWER">VIEWER</option>
                        </select>
                      );
                    }
                    return <span className={`role-chip role-chip--${r.toLowerCase()}`}>{r}</span>;
                  },
                },
                ...(isManager
                  ? [
                      {
                        key: 'actions',
                        label: '',
                        headerClassName: 'text-end',
                        cellClassName: 'text-end',
                        render: (m) =>
                          m.user_id !== (user?.id || user?.user_id) ? (
                            <button
                              type="button"
                              className="btn btn-outline-danger btn-sm py-0 px-2"
                              disabled={busyMemberId === m.user_id}
                              onClick={() => handleRemoveMember(m)}
                            >
                              Remove
                            </button>
                          ) : (
                            <span className="small text-muted">You</span>
                          ),
                      },
                    ]
                  : []),
              ]}
            />
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmArchiveOpen}
        title={project?.status === 'active' ? 'Archive Project?' : 'Restore Project?'}
        message={
          project?.status === 'active'
            ? `Archiving "${project?.name}" preserves all datasets while blocking new uploads.`
            : `Restoring "${project?.name}" returns it to active status.`
        }
        consequences={
          project?.status === 'active'
            ? [
                'Uploaded CSV datasets remain preserved.',
                'New CSV uploads and edits will be blocked until restored.',
              ]
            : ['Project returns to active operation for authorized members.']
        }
        confirmLabel={project?.status === 'active' ? 'Archive Project' : 'Restore Project'}
        confirmVariant={project?.status === 'active' ? 'danger' : 'primary'}
        loading={archiving}
        onConfirm={handleArchiveToggle}
        onCancel={() => setConfirmArchiveOpen(false)}
      />
    </div>
  );
}
