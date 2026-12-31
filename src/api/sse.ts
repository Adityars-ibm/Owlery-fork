import type { SseEvent } from '../../shared/types/events.ts';

export interface EventSubscription {
  close: () => void;
  reconnect: () => void;
}

const SSE_INITIAL_BACKOFF_MS = 1000;
const SSE_MAX_BACKOFF_MS = 15_000;

export function subscribeEvents(
  onEvent: (ev: SseEvent) => void,
  onStatusChange?: (connected: boolean) => void,
  onConnected?: () => void
): EventSubscription {
  let closed = false;
  let source: EventSource | null = null;
  let reconnectTimer: number | null = null;
  let backoffMs = SSE_INITIAL_BACKOFF_MS;
  let isConnected = false;

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const detachSource = () => {
    if (!source) return;
    source.onopen = null;
    source.onerror = null;
    source.onmessage = null;
    source.close();
    source = null;
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== null || typeof window === 'undefined') return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, SSE_MAX_BACKOFF_MS);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (closed) return;
    clearReconnectTimer();
    detachSource();

    const es = new EventSource('/api/events');
    source = es;

    es.onopen = () => {
      if (closed || source !== es) return;
      backoffMs = SSE_INITIAL_BACKOFF_MS;
      isConnected = true;
      onStatusChange?.(true);
    };

    es.onerror = () => {
      if (closed || source !== es) return;
      isConnected = false;
      onStatusChange?.(false);
      if (es.readyState === EventSource.CLOSED) {
        detachSource();
        scheduleReconnect();
      }
    };

    es.onmessage = (event) => {
      if (closed || source !== es) return;
      backoffMs = SSE_INITIAL_BACKOFF_MS;
      isConnected = true;
      onStatusChange?.(true);
      try {
        const parsed = JSON.parse(event.data) as SseEvent;
        if (!parsed || typeof parsed.type !== 'string') {
          return;
        }
        if (parsed.type === 'connected') {
          onConnected?.();
          return;
        }
        onEvent(parsed);
      } catch {
        // Ignore malformed SSE frames.
      }
    };
  };

  const reconnectIfNeeded = () => {
    if (closed) return;
    if (!source || source.readyState === EventSource.CLOSED || !isConnected) {
      backoffMs = SSE_INITIAL_BACKOFF_MS;
      connect();
    }
  };

  const handleOnline = () => reconnectIfNeeded();
  const handleVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      reconnectIfNeeded();
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  connect();

  return {
    close: () => {
      closed = true;
      isConnected = false;
      clearReconnectTimer();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      detachSource();
      onStatusChange?.(false);
    },
    reconnect: () => {
      if (closed) return;
      backoffMs = SSE_INITIAL_BACKOFF_MS;
      isConnected = false;
      onStatusChange?.(false);
      connect();
    },
  };
}
