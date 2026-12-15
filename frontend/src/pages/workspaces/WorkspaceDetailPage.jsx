import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import {
  addWorkspaceMember,
  getWorkspace,
  listWorkspaceMembers,
  listWorkspaceProjects,
  removeWorkspaceMember,
  updateWorkspace,
  updateWorkspaceMember,
} from '../../api/workspacesApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { DataTable } from '../../components/DataTable';
import { ErrorAlert } from '../../components/ErrorAlert';
import { LoadingSpinner } from '../../components/LoadingSpinner';
import { PageHeader } from '../../components/PageHeader';
import { PaginationControls } from '../../components/PaginationControls';
import { StatCard } from '../../components/StatCard';
import { StatusBadge } from '../../components/StatusBadge';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { formatDateTime } from '../../utils/formatters';
import { runOptimisticUpdate } from '../../utils/optimistic';

export function WorkspaceDetailPage() {
  const { workspaceId } = useParams();
  const { user, isAdmin } = useAuth();
  const { selectWorkspace, refreshWorkspaces } = useWorkspaceContext();
  const { notifySuccess, notifyError } = useToast();

  const [workspace, setWorkspace] = useState(null);
  const [members, setMembers] = useState([]);
  const [membersTotal, setMembersTotal] = useState(0);
  const [membersOffset, setMembersOffset] = useState(0);
  const [projects, setProjects] = useState([]);
  const [projectsTotal, setProjectsTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const { begin: beginLoad, cancel: cancelLoad } = useLatestRequest();

  const [editOpen, setEditOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editStatus, setEditStatus] = useState('active');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);

  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [newFullName, setNewFullName] = useState('');
  const [newRole, setNewRole] = useState('MEMBER');
  const [addingMember, setAddingMember] = useState(false);
  const [memberActionId, setMemberActionId] = useState(null);

  useEffect(() => {
    setWorkspace(null);
    setMembers([]);
    setProjects([]);
    setMembersOffset(0);
    if (workspaceId) {
      selectWorkspace(workspaceId);
    }
  }, [workspaceId, selectWorkspace]);

  const loadWorkspaceData = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!workspaceId) {
        cancelLoad();
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = beginLoad(externalSignal);
      setLoading(true);
      setError(null);
      try {
        const [wsRes, memRes, projRes] = await Promise.all([
          getWorkspace(workspaceId, { signal }),
          listWorkspaceMembers(workspaceId, { limit: 20, offset: membersOffset }, { signal }),
          listWorkspaceProjects(workspaceId, { limit: 20, offset: 0 }, { signal }),
        ]);
        if (!isCurrent()) {
          return;
        }
        setWorkspace(wsRes);
        setEditName(wsRes.name);
        setEditDesc(wsRes.description || '');
        setEditStatus(wsRes.status);
        setMembers(memRes.items || []);
        setMembersTotal(memRes.meta?.total ?? 0);
        setProjects(projRes.items || []);
        setProjectsTotal(projRes.meta?.total ?? 0);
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
    [beginLoad, cancelLoad, workspaceId, membersOffset],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadWorkspaceData({ signal: controller.signal });
    return () => controller.abort();
  }, [loadWorkspaceData]);

  const handleSave = async (e) => {
    e.preventDefault();
    if (saving || !workspaceId) return;
    setSaving(true);
    setSaveError(null);
    try {
      const updated = await updateWorkspace(workspaceId, {
        name: editName.trim(),
        description: editDesc.trim() || null,
        status: editStatus,
      });
      setWorkspace(updated);
      setEditOpen(false);
      await refreshWorkspaces();
      notifySuccess('Workspace Updated', `Saved changes for "${updated.name}".`);
    } catch (err) {
      setSaveError(err);
      notifyError('Update Failed', err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleAddMember = async (e) => {
    e.preventDefault();
    if (addingMember || !workspaceId) return;
    setAddingMember(true);
    try {
      await addWorkspaceMember(workspaceId, {
        email: newEmail.trim(),
        full_name: newFullName.trim() || undefined,
        workspace_role: newRole,
      });
      notifySuccess('Member Added', `${newEmail.trim()} added as ${newRole}.`);
      setNewEmail('');
      setNewFullName('');
      setNewRole('MEMBER');
      setAddMemberOpen(false);
      await loadWorkspaceData();
    } catch (err) {
      notifyError('Could Not Add Member', err.message);
    } finally {
      setAddingMember(false);
    }
  };

  const handleRoleChange = async (member, nextRole) => {
    if (!workspaceId || memberActionId) return;
    setMemberActionId(member.user_id);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const prevMembers = members;
          setMembers((curr) =>
            curr.map((m) =>
              m.user_id === member.user_id ? { ...m, workspace_role: nextRole } : m,
            ),
          );
          return prevMembers;
        },
        commit: () =>
          updateWorkspaceMember(workspaceId, member.user_id, {
            workspace_role: nextRole,
          }),
        rollback: (prevMembers) => setMembers(prevMembers),
        onSuccess: () => notifySuccess('Role Updated', `${member.full_name} is now ${nextRole}.`),
        onError: (err) => notifyError('Role Update Failed', err.message),
      });
    } finally {
      setMemberActionId(null);
    }
  };

  const handleRemoveMember = async (member) => {
    if (!workspaceId || memberActionId) return;
    setMemberActionId(member.user_id);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const snapshot = { prevMembers: members, prevTotal: membersTotal };
          setMembers((curr) => curr.filter((m) => m.user_id !== member.user_id));
          setMembersTotal((prev) => Math.max(0, prev - 1));
          return snapshot;
        },
        commit: () => removeWorkspaceMember(workspaceId, member.user_id),
        rollback: ({ prevMembers, prevTotal }) => {
          setMembers(prevMembers);
          setMembersTotal(prevTotal);
        },
        onSuccess: () =>
          notifySuccess('Member Removed', `${member.full_name} was removed from this workspace.`),
        onError: (err) => notifyError('Could Not Remove Member', err.message),
      });
    } finally {
      setMemberActionId(null);
    }
  };

  if (loading && !workspace) {
    return (
      <div className="surface-card p-4">
        <LoadingSpinner label="Loading workspace details..." />
      </div>
    );
  }

  return (
    <div className="container-fluid px-0">
      <Breadcrumbs
        items={[
          { label: 'Workspaces', to: '/workspaces' },
          { label: workspace?.name || 'Workspace Details' },
        ]}
      />

      <PageHeader
        title={workspace?.name || 'Workspace Details'}
        subtitle={workspace?.description || 'Manage workspace team roles, projects, and CSV task assignments.'}
        badges={workspace && <StatusBadge status={workspace.status} label={workspace.status} />}
        actions={
          workspace && (
            <>
              {isAdmin && (
                <button
                  type="button"
                  className="btn btn-outline-secondary btn-sm"
                  onClick={() => setEditOpen((prev) => !prev)}
                >
                  {editOpen ? 'Cancel Edit' : 'Edit Workspace'}
                </button>
              )}
              <Link to={`/workspaces/${workspace.id}/projects`} className="btn btn-teal btn-sm">
                View Projects &amp; Roles
              </Link>
              <Link to="/tasks" className="btn btn-accent-soft btn-sm">
                Assign CSV Tasks &amp; Notify
              </Link>
            </>
          )
        }
      />

      <ErrorAlert error={error} onRetry={() => loadWorkspaceData()} />

      {workspace && editOpen && (
        <div className="surface-card p-3 mb-4">
          <h2 className="h6 fw-bold mb-3">Edit Workspace Settings</h2>
          <ErrorAlert title="Save Failed" error={saveError} />
          <form onSubmit={handleSave} className="row g-3">
            <div className="col-md-5">
              <label htmlFor="ws-edit-name" className="form-label small fw-semibold">
                Name
              </label>
              <input
                id="ws-edit-name"
                type="text"
                required
                minLength={2}
                maxLength={120}
                className="form-control form-control-sm"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
              />
            </div>
            <div className="col-md-3">
              <label htmlFor="ws-edit-status" className="form-label small fw-semibold">
                Status
              </label>
              <select
                id="ws-edit-status"
                className="form-select form-select-sm"
                value={editStatus}
                onChange={(e) => setEditStatus(e.target.value)}
              >
                <option value="active">Active</option>
                <option value="suspended">Suspended</option>
              </select>
            </div>
            <div className="col-md-4">
              <label htmlFor="ws-edit-desc" className="form-label small fw-semibold">
                Description
              </label>
              <input
                id="ws-edit-desc"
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
                disabled={saving}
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

      {workspace && (
        <>
          <div className="row g-3 mb-4">
            <div className="col-md-4">
              <StatCard label="Workspace Slug" value={workspace.slug} subtitle="Unique tenant slug" />
            </div>
            <div className="col-md-4">
              <StatCard
                label="Accessible Projects"
                value={projectsTotal}
                subtitle="Open any project to assign Editor / Viewer roles"
              />
            </div>
            <div className="col-md-4">
              <StatCard
                label="Team Members"
                value={membersTotal}
                subtitle={`Last updated ${formatDateTime(workspace.updated_at)}`}
              />
            </div>
          </div>

          <div className="row g-4">
            <div className="col-lg-7">
              <div className="d-flex justify-content-between align-items-center mb-2">
                <div>
                  <h2 className="h6 fw-bold mb-0">Workspace Team &amp; Roles</h2>
                  <div className="small text-secondary">
                    Add people here, then assign project-level Admin / Editor / Viewer roles inside each project.
                  </div>
                </div>
                {isAdmin && (
                  <button
                    type="button"
                    className="btn btn-teal btn-sm"
                    onClick={() => setAddMemberOpen((prev) => !prev)}
                  >
                    {addMemberOpen ? 'Close' : '+ Add Person'}
                  </button>
                )}
              </div>

              {isAdmin && addMemberOpen && (
                <div className="surface-card p-3 mb-3">
                  <form onSubmit={handleAddMember} className="row g-2 align-items-end">
                    <div className="col-md-4">
                      <label htmlFor="ws-add-name" className="form-label small fw-semibold mb-1">
                        Full Name
                      </label>
                      <input
                        id="ws-add-name"
                        type="text"
                        required
                        className="form-control form-control-sm"
                        placeholder="e.g. Priya Sharma"
                        value={newFullName}
                        onChange={(e) => setNewFullName(e.target.value)}
                      />
                    </div>
                    <div className="col-md-4">
                      <label htmlFor="ws-add-email" className="form-label small fw-semibold mb-1">
                        Email <span className="text-danger">*</span>
                      </label>
                      <input
                        id="ws-add-email"
                        type="email"
                        required
                        className="form-control form-control-sm"
                        placeholder="priya@company.com"
                        value={newEmail}
                        onChange={(e) => setNewEmail(e.target.value)}
                      />
                    </div>
                    <div className="col-md-2">
                      <label htmlFor="ws-add-role" className="form-label small fw-semibold mb-1">
                        Role
                      </label>
                      <select
                        id="ws-add-role"
                        className="form-select form-select-sm"
                        value={newRole}
                        onChange={(e) => setNewRole(e.target.value)}
                      >
                        <option value="MEMBER">MEMBER</option>
                        <option value="OWNER">OWNER</option>
                      </select>
                    </div>
                    <div className="col-md-2 d-grid">
                      <button type="submit" className="btn btn-teal btn-sm" disabled={addingMember}>
                        {addingMember ? 'Adding...' : 'Add'}
                      </button>
                    </div>
                  </form>
                </div>
              )}

              <DataTable
                loading={loading}
                rows={members}
                rowKey={(m) => m.id}
                emptyTitle="No workspace members listed"
                columns={[
                  {
                    key: 'full_name',
                    label: 'Person',
                    render: (m) => (
                      <div>
                        <div className="fw-semibold">{m.full_name}</div>
                        <div className="text-muted small">{m.email}</div>
                      </div>
                    ),
                  },
                  {
                    key: 'workspace_role',
                    label: 'Workspace Role',
                    render: (m) =>
                      isAdmin && m.user_id !== (user?.id || user?.user_id) ? (
                        <select
                          aria-label={`Workspace role for ${m.full_name}`}
                          className="form-select form-select-sm"
                          style={{ width: '120px' }}
                          value={m.workspace_role}
                          disabled={memberActionId === m.user_id}
                          onChange={(e) => handleRoleChange(m, e.target.value)}
                        >
                          <option value="OWNER">OWNER</option>
                          <option value="MEMBER">MEMBER</option>
                        </select>
                      ) : (
                        <span className="badge text-bg-light border">{m.workspace_role}</span>
                      ),
                  },
                  {
                    key: 'status',
                    label: 'Status',
                    render: (m) => <StatusBadge status={m.status} label={m.status} />,
                  },
                  ...(isAdmin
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
                                disabled={memberActionId === m.user_id}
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
              <PaginationControls
                total={membersTotal}
                limit={20}
                offset={membersOffset}
                onPageChange={setMembersOffset}
              />
            </div>

            <div className="col-lg-5">
              <div className="d-flex justify-content-between align-items-center mb-2">
                <h2 className="h6 fw-bold mb-0">Projects in Workspace</h2>
                <Link to={`/workspaces/${workspace.id}/projects`} className="small text-decoration-none">
                  All Projects &rarr;
                </Link>
              </div>
              <DataTable
                loading={loading}
                rows={projects}
                emptyTitle="No accessible projects"
                emptyDescription="Create a project to upload CSVs and assign Editor / Viewer roles."
                columns={[
                  {
                    key: 'name',
                    label: 'Project',
                    render: (p) => (
                      <div>
                        <Link to={`/projects/${p.id}`} className="fw-semibold text-decoration-none">
                          {p.name}
                        </Link>
                        <div className="text-muted small">{p.slug}</div>
                      </div>
                    ),
                  },
                  {
                    key: 'actions',
                    label: '',
                    headerClassName: 'text-end',
                    cellClassName: 'text-end',
                    render: (p) => (
                      <div className="d-inline-flex gap-1">
                        <Link to={`/projects/${p.id}`} className="btn btn-accent-soft btn-sm">
                          Assign Roles
                        </Link>
                        <Link to={`/projects/${p.id}/tasks`} className="btn btn-outline-secondary btn-sm">
                          Tasks
                        </Link>
                      </div>
                    ),
                  },
                ]}
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
