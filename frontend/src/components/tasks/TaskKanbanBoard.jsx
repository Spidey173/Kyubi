import { Link } from 'react-router-dom';
import { formatDateTime } from '../../utils/formatters';
import { isTaskDueSoon, KANBAN_COLUMNS } from '../../utils/taskHelpers';
import { StatusBadge } from '../StatusBadge';

export function TaskKanbanBoard({
  tasks = [],
  projectNameById = {},
  workspaceName = '',
  loading = false,
  onAssignTask = null,
}) {
  if (loading && tasks.length === 0) {
    return (
      <div className="task-kanban-board" aria-busy="true">
        {KANBAN_COLUMNS.map((col) => (
          <div key={col.key} className="task-kanban-column">
            <div className="skeleton-line" style={{ width: '60%' }} />
            <div className="skeleton-line" style={{ width: '90%' }} />
            <div className="skeleton-line" style={{ width: '75%' }} />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="task-kanban-board" aria-label="Task status Kanban board">
      {KANBAN_COLUMNS.map((col) => {
        const columnTasks = tasks.filter((t) => t.status === col.key);
        return (
          <section key={col.key} className="task-kanban-column" aria-label={`${col.title} column`}>
            <div className="d-flex justify-content-between align-items-center mb-1">
              <div className="d-flex align-items-center gap-2">
                <StatusBadge status={col.badgeStatus} label={col.title} />
              </div>
              <span className="badge text-bg-light border">{columnTasks.length}</span>
            </div>

            {columnTasks.length === 0 ? (
              <div className="surface-card p-3 text-center text-muted small">
                No tasks in {col.title.toLowerCase()}
              </div>
            ) : (
              columnTasks.map((task) => {
                const scopeName = task.project_id
                  ? projectNameById[task.project_id] || 'Project Task'
                  : workspaceName
                    ? `${workspaceName} (Workspace)`
                    : 'Workspace Task';
                const dueSoon = isTaskDueSoon(task);
                return (
                  <article key={task.id} className="task-kanban-card">
                    <div className="d-flex justify-content-between align-items-start gap-1 mb-2">
                      <StatusBadge status={task.priority} label={task.priority} />
                      <StatusBadge status={task.task_type} label={task.task_type} />
                    </div>

                    <h3 className="h6 fw-semibold mb-1" style={{ fontSize: '0.9rem' }}>
                      <Link to={`/tasks/${task.id}`} className="text-decoration-none text-dark">
                        {task.title}
                      </Link>
                    </h3>

                    {task.description && (
                      <p
                        className="text-secondary small mb-2"
                        style={{
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                        }}
                      >
                        {task.description}
                      </p>
                    )}

                    <div className="small text-secondary mb-2">{scopeName}</div>

                    <div className="mb-2">
                      <div className="d-flex justify-content-between small text-muted mb-1">
                        <span>Progress</span>
                        <span>{task.progress_percent}%</span>
                      </div>
                      <div className="progress" style={{ height: '6px' }}>
                        <div
                          className="progress-bar bg-success"
                          role="progressbar"
                          aria-label={`Completion progress for ${task.title}`}
                          aria-valuenow={task.progress_percent}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          style={{ width: `${task.progress_percent}%` }}
                        />
                      </div>
                    </div>

                    <div className="d-flex flex-wrap justify-content-between align-items-center gap-1 small border-top pt-2">
                      {task.assignee ? (
                        <span className="text-dark fw-medium text-truncate" style={{ maxWidth: '130px' }}>
                          {task.assignee.full_name}
                        </span>
                      ) : (
                        <StatusBadge status={task.is_active ? 'warning' : 'neutral'} label="Unassigned" />
                      )}
                      {onAssignTask && task.is_active && (
                        <button
                          type="button"
                          className="btn btn-link btn-sm p-0 text-decoration-none"
                          onClick={() => onAssignTask(task)}
                        >
                          {task.assignee_id ? 'Reassign' : 'Assign'}
                        </button>
                      )}
                      {task.is_overdue ? (
                        <StatusBadge status="error" label="Overdue" />
                      ) : dueSoon ? (
                        <StatusBadge status="warning" label="Due Soon" />
                      ) : task.due_at ? (
                        <span className="text-muted" style={{ fontSize: '0.72rem' }}>
                          {formatDateTime(task.due_at)}
                        </span>
                      ) : (
                        <span className="text-muted" style={{ fontSize: '0.72rem' }}>
                          No deadline
                        </span>
                      )}
                    </div>
                  </article>
                );
              })
            )}
          </section>
        );
      })}
    </div>
  );
}
