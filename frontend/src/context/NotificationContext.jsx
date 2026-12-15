import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { isCanceledError } from '../api/client';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '../api/notificationsApi';
import { env } from '../config/env';
import { useLatestRequest } from '../hooks/useLatestRequest';
import { useToast } from './ToastContext';

const NotificationContext = createContext(null);

export function NotificationProvider({
  children,
  pollIntervalMs = env.notificationPollIntervalMs,
}) {
  const { notifySuccess, notifyError } = useToast();

  const [recentItems, setRecentItems] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [versionEpoch, setVersionEpoch] = useState(0);

  const { begin } = useLatestRequest();

  const refreshNotifications = useCallback(
    async ({ signal: externalSignal, silent = false } = {}) => {
      const { signal, isCurrent, cleanup } = begin(externalSignal);
      if (!silent) {
        setLoading(true);
      }
      try {
        const res = await listNotifications({ limit: 8, offset: 0 }, { signal });
        if (!isCurrent()) {
          return null;
        }
        const items = Array.isArray(res?.items) ? res.items : [];
        const count =
          typeof res?.unread_count === 'number'
            ? res.unread_count
            : items.filter((item) => !item.is_read).length;
        setRecentItems(items);
        setUnreadCount(count);
        setError(null);
        return res;
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
        return null;
      } finally {
        cleanup();
        if (isCurrent() && !silent) {
          setLoading(false);
        }
      }
    },
    [begin],
  );

  useEffect(() => {
    const controller = new AbortController();
    refreshNotifications({ signal: controller.signal, silent: true });
    return () => controller.abort();
  }, [refreshNotifications]);

  useEffect(() => {
    if (!pollIntervalMs || pollIntervalMs <= 0) {
      return undefined;
    }
    const pollController = new AbortController();
    const intervalId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      refreshNotifications({ signal: pollController.signal, silent: true });
    }, pollIntervalMs);

    return () => {
      window.clearInterval(intervalId);
      pollController.abort();
    };
  }, [pollIntervalMs, refreshNotifications]);

  const recentItemsRef = useRef(recentItems);
  const unreadCountRef = useRef(unreadCount);
  recentItemsRef.current = recentItems;
  unreadCountRef.current = unreadCount;

  const markAsRead = useCallback(
    async (notificationId, { silent = false } = {}) => {
      const prevItems = recentItemsRef.current;
      const prevUnread = unreadCountRef.current;
      const targetItem = prevItems.find((item) => item.id === notificationId);
      const wasUnread = targetItem ? !targetItem.is_read : true;
      const optimisticReadAt = new Date().toISOString();

      // Optimistically mark read and decrement badge before server responds.
      setRecentItems((prev) =>
        prev.map((item) =>
          item.id === notificationId && !item.is_read
            ? { ...item, is_read: true, read_at: optimisticReadAt }
            : item,
        ),
      );
      if (wasUnread) {
        setUnreadCount((prev) => Math.max(0, prev - 1));
      }

      try {
        const updated = await markNotificationRead(notificationId);
        setRecentItems((prev) =>
          prev.map((item) => (item.id === notificationId ? updated : item)),
        );
        setVersionEpoch((n) => n + 1);
        refreshNotifications({ silent: true });
        return updated;
      } catch (err) {
        // Roll back to pre-click state if the server rejects.
        setRecentItems(prevItems);
        setUnreadCount(prevUnread);
        if (!silent) {
          notifyError('Unable to Mark Read', err.message);
        }
        throw err;
      }
    },
    [notifyError, refreshNotifications],
  );

  const markAllAsRead = useCallback(
    async (filters = {}) => {
      const prevItems = recentItemsRef.current;
      const prevUnread = unreadCountRef.current;
      const optimisticReadAt = new Date().toISOString();
      const hasFilters = Boolean(filters.workspace_id || filters.notification_type);

      // Optimistically mark matching notifications read before server responds.
      let matchedUnread = 0;
      const optimisticItems = prevItems.map((item) => {
        const matchesWs = !filters.workspace_id || item.workspace_id === filters.workspace_id;
        const matchesType =
          !filters.notification_type || item.notification_type === filters.notification_type;
        if (!item.is_read && matchesWs && matchesType) {
          matchedUnread += 1;
          return { ...item, is_read: true, read_at: optimisticReadAt };
        }
        return item;
      });
      setRecentItems(optimisticItems);
      setUnreadCount((prev) => (hasFilters ? Math.max(0, prev - matchedUnread) : 0));

      try {
        const res = await markAllNotificationsRead(filters);
        const markedCount = res?.marked_count ?? 0;
        const readAt = res?.read_at || optimisticReadAt;
        setRecentItems((prev) =>
          prev.map((item) => {
            const matchesWs = !filters.workspace_id || item.workspace_id === filters.workspace_id;
            const matchesType =
              !filters.notification_type || item.notification_type === filters.notification_type;
            if (matchesWs && matchesType && item.is_read && item.read_at === optimisticReadAt) {
              return { ...item, read_at: readAt };
            }
            return item;
          }),
        );
        setVersionEpoch((n) => n + 1);
        refreshNotifications({ silent: true });
        notifySuccess(
          'Notifications Marked Read',
          markedCount > 0
            ? `Marked ${markedCount} notification${markedCount === 1 ? '' : 's'} as read.`
            : 'All matching notifications are already read.',
        );
        return res;
      } catch (err) {
        // Roll back to pre-click state if the server rejects.
        setRecentItems(prevItems);
        setUnreadCount(prevUnread);
        notifyError('Action Failed', err.message);
        throw err;
      }
    },
    [notifyError, notifySuccess, refreshNotifications],
  );

  const value = useMemo(
    () => ({
      recentItems,
      unreadCount,
      loading,
      error,
      versionEpoch,
      refreshNotifications,
      markAsRead,
      markAllAsRead,
    }),
    [
      recentItems,
      unreadCount,
      loading,
      error,
      versionEpoch,
      refreshNotifications,
      markAsRead,
      markAllAsRead,
    ],
  );

  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useNotificationContext() {
  const ctx = useContext(NotificationContext);
  if (!ctx) {
    throw new Error('useNotificationContext must be used inside NotificationProvider.');
  }
  return ctx;
}
