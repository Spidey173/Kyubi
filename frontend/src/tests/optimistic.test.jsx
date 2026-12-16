import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationProvider, useNotificationContext } from '../context/NotificationContext';
import { ToastProvider } from '../context/ToastContext';
import { runOptimisticUpdate } from '../utils/optimistic';

vi.mock('../api/notificationsApi', () => ({
  listNotifications: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
}));

import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '../api/notificationsApi';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function NotificationProbe() {
  const { recentItems, unreadCount, markAsRead, markAllAsRead } = useNotificationContext();
  return (
    <div>
      <span data-testid="unread-count">{unreadCount}</span>
      <ul>
        {recentItems.map((item) => (
          <li key={item.id} data-testid={`item-${item.id}`}>
            {item.title}:{item.is_read ? 'read' : 'unread'}
          </li>
        ))}
      </ul>
      <button type="button" onClick={() => markAsRead('n1').catch(() => {})}>
        Mark One
      </button>
      <button type="button" onClick={() => markAllAsRead({}).catch(() => {})}>
        Mark All
      </button>
    </div>
  );
}

describe('runOptimisticUpdate', () => {
  it('applies state before commit resolves and keeps result on success', async () => {
    let state = 'PENDING';
    const deferred = createDeferred();

    const pending = runOptimisticUpdate({
      apply: () => {
        const prev = state;
        state = 'IN_PROGRESS';
        return prev;
      },
      commit: () => deferred.promise,
      rollback: (prev) => {
        state = prev;
      },
    });

    // Screen state is already updated before the server responds.
    expect(state).toBe('IN_PROGRESS');

    deferred.resolve({ status: 'IN_PROGRESS' });
    await pending;
    expect(state).toBe('IN_PROGRESS');
  });

  it('rolls back state cleanly when server commit rejects', async () => {
    let state = 'EDITOR';
    const onError = vi.fn();
    const deferred = createDeferred();

    const pending = runOptimisticUpdate({
      apply: () => {
        const prev = state;
        state = 'ADMIN';
        return prev;
      },
      commit: () => deferred.promise,
      rollback: (prev) => {
        state = prev;
      },
      onError,
    });

    expect(state).toBe('ADMIN');

    deferred.reject(new Error('Forbidden'));
    await pending;

    expect(state).toBe('EDITOR');
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('NotificationProvider optimistic UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listNotifications.mockResolvedValue({
      items: [
        { id: 'n1', title: 'CSV Ready', is_read: false, workspace_id: 'ws1', notification_type: 'TASK_ASSIGNED' },
        { id: 'n2', title: 'Review Needed', is_read: false, workspace_id: 'ws1', notification_type: 'TASK_SUBMITTED' },
      ],
      unread_count: 2,
    });
  });

  it('decrements unread count immediately on markAsRead and rolls back if server fails', async () => {
    const deferred = createDeferred();
    markNotificationRead.mockReturnValueOnce(deferred.promise);

    render(
      <ToastProvider>
        <NotificationProvider pollIntervalMs={0}>
          <NotificationProbe />
        </NotificationProvider>
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('unread-count')).toHaveTextContent('2');
    });

    // Click Mark One while server request stays pending.
    await act(async () => {
      screen.getByText('Mark One').click();
    });

    // UI updates immediately before server responds.
    expect(screen.getByTestId('unread-count')).toHaveTextContent('1');
    expect(screen.getByTestId('item-n1')).toHaveTextContent('CSV Ready:read');

    // Server rejects -> UI rolls back to exact previous state.
    await act(async () => {
      deferred.reject(new Error('Network offline'));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId('unread-count')).toHaveTextContent('2');
      expect(screen.getByTestId('item-n1')).toHaveTextContent('CSV Ready:unread');
    });
  });

  it('zeroes unread count immediately on markAllAsRead before server answers', async () => {
    const deferred = createDeferred();
    markAllNotificationsRead.mockReturnValueOnce(deferred.promise);

    render(
      <ToastProvider>
        <NotificationProvider pollIntervalMs={0}>
          <NotificationProbe />
        </NotificationProvider>
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('unread-count')).toHaveTextContent('2');
    });

    await act(async () => {
      screen.getByText('Mark All').click();
    });

    // Immediately 0 before server responds.
    expect(screen.getByTestId('unread-count')).toHaveTextContent('0');
    expect(screen.getByTestId('item-n1')).toHaveTextContent('CSV Ready:read');
    expect(screen.getByTestId('item-n2')).toHaveTextContent('Review Needed:read');

    listNotifications.mockResolvedValueOnce({
      items: [
        { id: 'n1', title: 'CSV Ready', is_read: true, workspace_id: 'ws1', notification_type: 'TASK_ASSIGNED' },
        { id: 'n2', title: 'Review Needed', is_read: true, workspace_id: 'ws1', notification_type: 'TASK_SUBMITTED' },
      ],
      unread_count: 0,
    });

    await act(async () => {
      deferred.resolve({ marked_count: 2, read_at: '2026-12-23T00:00:00Z' });
      await Promise.resolve();
    });

    expect(screen.getByTestId('unread-count')).toHaveTextContent('0');
  });
});
