import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as wsService from '@/services/wsService';

type Listener = (event: unknown) => void;

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  private listeners = new Map<string, Set<Listener>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSING;
  }

  emitOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    for (const fn of [...(this.listeners.get('open') ?? [])]) {
      fn({ target: this });
    }
  }

  emitClose(code = 1000): void {
    this.readyState = MockWebSocket.CLOSED;
    for (const fn of [...(this.listeners.get('close') ?? [])]) {
      fn({ target: this, code });
    }
  }

  emitMessage(data: unknown): void {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    for (const fn of [...(this.listeners.get('message') ?? [])]) {
      fn({ target: this, data: payload });
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

describe('wsService socket identity and lifecycle guards', () => {
  const reload = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    reload.mockReset();
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('window', {
      location: {
        protocol: 'http:',
        hostname: '127.0.0.1',
        host: '127.0.0.1:12701',
        reload,
      },
    });
    wsService.setServerPort(12701);
    wsService.disconnect();
  });

  afterEach(() => {
    wsService.disconnect();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('ignores stale close/message events after disconnect and immediate reconnect', () => {
    const statuses: boolean[] = [];
    const configs: number[] = [];
    const unsubStatus = wsService.onConnectionStatus((connected) => statuses.push(connected));
    const unsubConfig = wsService.onConfigChanged(() => configs.push(1));

    try {
      wsService.connect();
      const ws1 = MockWebSocket.instances[0];
      ws1.emitOpen();
      expect(wsService.isConnected()).toBe(true);

      // Intentional disconnect + immediate reconnect before ws1 finishes closing asynchronously.
      wsService.disconnect();
      expect(ws1.listenerCount('close')).toBe(0);
      expect(ws1.listenerCount('message')).toBe(0);

      wsService.connect();
      const ws2 = MockWebSocket.instances[1];
      ws2.emitOpen();

      // Stale events from ws1 must never clear ws2, notify disconnect, reload, or deliver messages.
      ws1.emitClose(1006);
      ws1.emitMessage({ type: 'config-changed' });
      vi.advanceTimersByTime(5000);

      expect(MockWebSocket.instances).toHaveLength(2);
      expect(wsService.isConnected()).toBe(true);
      expect(reload).not.toHaveBeenCalled();
      expect(statuses).toEqual([true, true]);

      // Live ws2 still delivers events exactly once.
      ws2.emitMessage({ type: 'config-changed' });
      expect(configs).toHaveLength(1);
    } finally {
      unsubStatus();
      unsubConfig();
    }
  });

  it('brackets IPv6 hostnames when constructing direct backend WebSocket URLs', () => {
    vi.stubGlobal('window', {
      location: {
        protocol: 'http:',
        hostname: '::1',
        host: '[::1]:12701',
        reload,
      },
    });
    wsService.setServerPort(12701);
    wsService.connect();
    expect(MockWebSocket.instances[0].url).toBe('ws://[::1]:12701/api/ws');
  });

  it('still reloads once when recovering from an unexpected backend disconnect', () => {
    wsService.connect();
    const ws1 = MockWebSocket.instances[0];
    ws1.emitOpen();

    ws1.emitClose(1006);
    expect(wsService.isConnected()).toBe(false);

    vi.advanceTimersByTime(1000);
    expect(MockWebSocket.instances).toHaveLength(2);
    MockWebSocket.instances[1].emitOpen();
    expect(reload).toHaveBeenCalledOnce();
  });
});
