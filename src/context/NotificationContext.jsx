import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { AuthContext } from './AuthContext';
import { getNotifications, markNotificationRead } from '../api/notifications';
import { getAudits } from '../api/audits';
import { subscribeToWebPush } from '../lib/push';

export const NotificationContext = createContext(null);

const AUDIT_NOTIFICATION_RE = /\b(audit|audits|auditor|inspection|nc report|nc correction|nc closed|non-conformity|non conformity|stage 1|stage 2|surveillance)\b/i;

export const NOTIFICATION_CATEGORIES = [
  { key: 'all', label: 'All' },
  { key: 'assigned', label: 'Assigned Audits' },
  { key: 'nc', label: 'NC & Reviews' },
  { key: 'updates', label: 'Schedule & Updates' }
];

function classifyAuditNotification(n) {
  const text = `${n?.title || ''} ${n?.message || ''}`.toLowerCase();
  if (/\b(nc|non-conformity|non conformity|correction)\b/.test(text)) {
    return { category: 'nc', categoryLabel: 'NC & Reviews' };
  }
  if (/\b(assigned|new audit)\b/.test(text)) {
    return { category: 'assigned', categoryLabel: 'Assigned Audits' };
  }
  return { category: 'updates', categoryLabel: 'Schedule & Updates' };
}

function isAuditNotification(n) {
  if (!n) return false;
  const link = String(n.link || '').toLowerCase();
  if (link.startsWith('/tickets') || link.startsWith('/ticket')) return false;
  const text = `${n.title || ''} ${n.message || ''} ${n.link || ''}`;
  return AUDIT_NOTIFICATION_RE.test(text);
}

function showDeviceNotification(title, body, url = '/') {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  try {
    if (navigator.serviceWorker?.ready) {
      navigator.serviceWorker.ready.then((reg) => {
        reg.showNotification(title, {
          body,
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          data: { url },
          tag: `hfa-${title}-${body}`.slice(0, 60)
        });
      }).catch(() => {});
    } else {
      new Notification(title, { body, icon: '/pwa-192x192.png' });
    }
  } catch {
    // ignore
  }
}

export function NotificationProvider({ children }) {
  const { user, token } = useContext(AuthContext);
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [todoItems, setTodoItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [liveAlert, setLiveAlert] = useState(null);
  const [deviceAlertPermission, setDeviceAlertPermission] = useState(() =>
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported'
  );

  const seenIdsRef = useRef(new Set());
  const initializedRef = useRef(false);

  const fetchAll = useCallback(async () => {
    if (!user || !token) return;
    try {
      const [notifRes, auditsRes] = await Promise.all([
        getNotifications().catch(() => ({ data: [], unreadCount: 0 })),
        getAudits().catch(() => ({ data: [] }))
      ]);

      const rawNotifList = Array.isArray(notifRes?.data) ? notifRes.data : [];
      const notifList = rawNotifList
        .filter(isAuditNotification)
        .map(n => ({ ...n, ...classifyAuditNotification(n) }));
      const serverUnread = notifList.filter(n => !n.is_read).length;

      const allAudits = Array.isArray(auditsRes?.data) ? auditsRes.data : (Array.isArray(auditsRes) ? auditsRes : []);
      const userId = String(user?.id || user?._id || '');
      const userEmail = user?.email?.toLowerCase();
      const userName = (user?.full_name || user?.username || '').toLowerCase();

      const pendingAudits = allAudits.filter(a => {
        const inspectorIdStr = String(a.inspector_id?._id || a.inspector_id?.id || a.inspector_id || '');
        const inspectorEmail = a.inspector_id?.email?.toLowerCase();
        const matchesInspector = userId && inspectorIdStr === userId;
        const matchesInspectorEmail = userEmail && inspectorEmail && inspectorEmail === userEmail;
        const matchesAuditors = Array.isArray(a.auditors) && a.auditors.some(aud => {
          const audIdStr = String(aud?._id || aud?.id || aud || '');
          const audEmail = aud?.email?.toLowerCase();
          const audName = (aud?.name || aud?.full_name || '').toLowerCase();
          return (
            (userId && audIdStr === userId) ||
            (userEmail && audEmail && audEmail === userEmail) ||
            (userName && audName && audName === userName)
          );
        });
        const isMine = Boolean(matchesInspector || matchesInspectorEmail || matchesAuditors);
        const isDone = ['inspection_completed', 'done', 'complete', 'audit_completed'].some(s => (a.status || '').toLowerCase().includes(s)) || Boolean(a.completed_at || a.completedAt);
        return isMine && !isDone;
      });

      const todos = [];
      for (const a of pendingAudits) {
        const ncList = Array.isArray(a.nc_reports) ? a.nc_reports : [];
        const hasClientCorrection = ncList.some(nc => nc.status === 'corrected' || nc.status === 'client_responded');
        const route = `/audit/${a.application_id?._id || a.application_id || a._id}`;
        const appNo = a.application_id?.application_number || '';
        const company = a.company_name || 'Facility Audit';

        if (hasClientCorrection) {
          todos.push({
            id: `todo-nc-${a._id}`,
            title: '⚠️ NC Correction Submitted',
            message: `${company}${appNo ? ` (${appNo})` : ''} submitted a correction for you to review and close.`,
            route,
            routeState: { audit: a },
            created_at: a.updatedAt || a.createdAt,
            type: 'warning',
            category: 'nc',
            categoryLabel: 'NC & Reviews'
          });
        } else {
          todos.push({
            id: `todo-audit-${a._id}`,
            title: '📋 Audit Assigned',
            message: `${company}${appNo ? ` (${appNo})` : ''} is pending inspection.`,
            route,
            routeState: { audit: a },
            created_at: a.createdAt,
            type: 'info',
            category: 'assigned',
            categoryLabel: 'Assigned Audits'
          });
        }
      }

      const currentUnread = notifList.filter(n => !n.is_read);
      if (initializedRef.current) {
        const newNotif = currentUnread.find(n => !seenIdsRef.current.has(String(n._id)));
        const newTodo = todos.find(t => !seenIdsRef.current.has(t.id));

        if (newNotif) {
          setLiveAlert({
            id: newNotif._id,
            title: newNotif.title,
            message: newNotif.message,
            route: newNotif.link || '/',
            type: newNotif.type || 'info'
          });
          navigator.vibrate?.([80, 40, 80]);
          showDeviceNotification(newNotif.title, newNotif.message, newNotif.link || '/');
        } else if (newTodo) {
          setLiveAlert({
            id: newTodo.id,
            title: newTodo.title,
            message: newTodo.message,
            route: newTodo.route,
            routeState: newTodo.routeState,
            type: newTodo.type
          });
          navigator.vibrate?.([80, 40, 80]);
          showDeviceNotification(newTodo.title, newTodo.message, newTodo.route);
        }
      }

      notifList.forEach(n => seenIdsRef.current.add(String(n._id)));
      todos.forEach(t => seenIdsRef.current.add(t.id));
      initializedRef.current = true;

      setNotifications(notifList);
      setUnreadCount(serverUnread);
      setTodoItems(todos);

      const totalCount = serverUnread + todos.length;
      if (totalCount > 0) {
        navigator.setAppBadge?.(totalCount).catch?.(() => {});
      } else {
        navigator.clearAppBadge?.().catch?.(() => {});
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [user, token]);

  useEffect(() => {
    if (!user || !token) {
      setNotifications([]);
      setUnreadCount(0);
      setTodoItems([]);
      setLiveAlert(null);
      initializedRef.current = false;
      seenIdsRef.current.clear();
      return;
    }

    setLoading(true);
    fetchAll();
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      subscribeToWebPush('Auditor App');
    }

    const interval = setInterval(fetchAll, 25000);
    const onFocus = () => fetchAll();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') fetchAll();
    };

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('hfa-socket-notification', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('hfa-socket-notification', onFocus);
    };
  }, [user, token, fetchAll]);

  const markAsRead = async (id) => {
    setNotifications(prev => prev.map(n => n._id === id ? { ...n, is_read: true } : n));
    setUnreadCount(prev => Math.max(0, prev - 1));
    try {
      await markNotificationRead(id);
    } catch {
      // ignore
    }
  };

  const markAllAsRead = async () => {
    const unreadIds = notifications.filter(n => !n.is_read && n._id).map(n => n._id);
    setNotifications(prev => prev.map(n => ({ ...n, is_read: true })));
    setUnreadCount(0);
    try {
      if (unreadIds.length > 0) {
        await Promise.allSettled(unreadIds.map(id => markNotificationRead(id)));
      }
    } catch {
      // ignore
    }
  };

  const requestDeviceAlerts = async () => {
    if (!user || !token) return 'denied';
    if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
    const perm = await Notification.requestPermission();
    setDeviceAlertPermission(perm);
    if (perm === 'granted') {
      await subscribeToWebPush('Auditor App');
      showDeviceNotification('Push Notifications Enabled', 'You will now receive instant HFA Auditor alerts even when the app is closed.', '/');
    }
    return perm;
  };

  const dismissLiveAlert = () => setLiveAlert(null);

  return (
    <NotificationContext.Provider
      value={{
        notifications,
        unreadCount,
        todoItems,
        todoCount: todoItems.length,
        totalBadgeCount: unreadCount + todoItems.length,
        notificationCategories: NOTIFICATION_CATEGORIES,
        loading,
        liveAlert,
        dismissLiveAlert,
        refreshNotifications: fetchAll,
        markAsRead,
        markAllAsRead,
        deviceAlertPermission,
        requestDeviceAlerts
      }}
    >
      {children}
    </NotificationContext.Provider>
  );
}
