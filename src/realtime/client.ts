import type { AnyClientMessage, AnyServerMessage, Change, HelloMessage, Holder, Peer, YServerMessage } from '@shared/protocol';
import { WS_SUBPROTOCOL } from '@shared/protocol';

export type ConnectionState = 'connecting' | 'open' | 'closed' | 'unauthorized';
export type Probe = 'ok' | 'unauthorized' | 'down';

export type RealtimeHandlers = {
  onDelta: (changes: Change[]) => void;
  onHello: (hello: HelloMessage) => void;
  onDoc: (msg: YServerMessage) => void;
  onVaultMismatch: () => void;
  onSignedOut: () => void;
  onRejected: (reason: string) => void;
  onPresence: (self: string, peers: Peer[]) => void;
  onLock: (path: string, holder: Holder | null, ttlMs: number | undefined) => void;
  onState: (state: ConnectionState) => void;
  probe: () => Promise<Probe>;
};

const CONNECT_TIMEOUT_MS = 15000;
const WATCHDOG_MS = 10000;
const PROBE_AFTER_FAILURES = 3;

export class RealtimeClient {
  private ws?: WebSocket;
  private backoff = 1000;
  private closed = false;
  private timer?: number;
  private connectTimer?: number;
  private watchdog?: number;
  private failures = 0;
  private held = false;
  private state: ConnectionState = 'closed';
  private wake = () => this.reconnectNow();
  private visible = () => { if (window.document.visibilityState === 'visible') this.reconnectNow(); };

  constructor(private url: string, private token: string, private handlers: RealtimeHandlers) {}

  send(msg: AnyClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  get open(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  start(): void {
    this.closed = false;
    window.addEventListener('online', this.wake);
    window.addEventListener('focus', this.wake);
    window.document.addEventListener('visibilitychange', this.visible);
    this.watchdog = window.setInterval(() => this.check(), WATCHDOG_MS);
    this.connect();
  }

  stop(): void {
    this.closed = true;
    window.removeEventListener('online', this.wake);
    window.removeEventListener('focus', this.wake);
    window.document.removeEventListener('visibilitychange', this.visible);
    window.clearTimeout(this.timer);
    window.clearTimeout(this.connectTimer);
    window.clearInterval(this.watchdog);
    try {
      this.ws?.close();
    } catch {
      return;
    } finally {
      this.ws = undefined;
    }
  }

  reconnectNow(): void {
    if (this.closed || this.state === 'unauthorized') return;
    this.held = false;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'pong' }));
        return;
      } catch {
        this.dropSocket();
      }
    }
    this.backoff = 1000;
    window.clearTimeout(this.timer);
    this.dropSocket();
    this.connect();
  }

  private check(): void {
    if (this.closed || this.held || this.state === 'unauthorized' || this.timer !== undefined) return;
    const rs = this.ws?.readyState;
    if (rs === undefined || rs === WebSocket.CLOSED || rs === WebSocket.CLOSING) this.connect();
  }

  private dropSocket(): void {
    const ws = this.ws;
    this.ws = undefined;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      ws.close();
    } catch {
      return;
    }
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.handlers.onState(state);
  }

  private connect(): void {
    if (this.closed) return;
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.setState('connecting');
    try {
      this.ws = new WebSocket(this.url, [WS_SUBPROTOCOL, this.token]);
    } catch {
      this.scheduleReconnect();
      return;
    }
    const ws = this.ws;
    window.clearTimeout(this.connectTimer);
    this.connectTimer = window.setTimeout(() => {
      if (this.ws === ws && ws.readyState !== WebSocket.OPEN) {
        this.dropSocket();
        this.failed();
      }
    }, CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      window.clearTimeout(this.connectTimer);
      this.backoff = 1000;
      this.failures = 0;
      this.setState('open');
    };
    ws.onmessage = (event) => {
      let msg: AnyServerMessage;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : '') as AnyServerMessage;
      } catch {
        return;
      }
      if (msg.type === 'delta') this.handlers.onDelta(msg.changes);
      else if (msg.type === 'hello') this.handlers.onHello(msg);
      else if (msg.type === 'vault-mismatch') this.handlers.onVaultMismatch();
      else if (msg.type === 'presence') this.handlers.onPresence(msg.self, msg.peers);
      else if (msg.type === 'lock') this.handlers.onLock(msg.path, msg.holder, msg.ttlMs);
      else if (typeof msg.type === 'string' && msg.type.startsWith('doc-')) this.handlers.onDoc(msg);
    };
    ws.onclose = (event) => {
      window.clearTimeout(this.connectTimer);
      if (this.ws !== ws) return;
      if (event.code === 4401) {
        this.ws = undefined;
        this.handlers.onSignedOut();
        this.setState('unauthorized');
        return;
      }
      if (event.code === 4403) {
        this.ws = undefined;
        this.held = true;
        this.handlers.onRejected(event.reason);
        this.setState('closed');
        return;
      }
      const wasOpen = this.state === 'open';
      this.ws = undefined;
      if (wasOpen) {
        this.setState('closed');
        if (!this.closed) this.scheduleReconnect();
      } else {
        this.failed();
      }
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        return;
      }
    };
  }

  private failed(): void {
    if (this.closed) return;
    this.failures += 1;
    this.setState('closed');
    if (this.failures >= PROBE_AFTER_FAILURES) {
      this.failures = 0;
      void this.handlers.probe().then((result) => {
        if (this.closed) return;
        if (result === 'unauthorized') {
          this.setState('unauthorized');
          return;
        }
        this.scheduleReconnect();
      });
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.state === 'unauthorized') return;
    window.clearTimeout(this.timer);
    this.backoff = Math.min(this.backoff * 1.6, 20000);
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      this.connect();
    }, this.backoff);
  }
}
