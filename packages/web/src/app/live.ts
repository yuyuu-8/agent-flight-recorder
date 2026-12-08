import { DestroyRef, inject, Injectable, signal } from '@angular/core';
import { Subject } from 'rxjs';

const RETRY_MIN = 1_000;
const RETRY_MAX = 15_000;

/** Receives "this session grew" notices from the server over a WebSocket, reconnecting as needed. */
@Injectable({ providedIn: 'root' })
export class Live {
  /** Emits the id of each session that just received new events. */
  readonly sessionUpdated = new Subject<string>();
  readonly connected = signal(false);

  private socket: WebSocket | null = null;
  private retry = RETRY_MIN;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor() {
    this.connect();
    inject(DestroyRef).onDestroy(() => {
      this.closed = true;
      clearTimeout(this.timer);
      this.socket?.close();
    });
  }

  private connect(): void {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live`;
    const socket = new WebSocket(url);
    this.socket = socket;

    socket.onopen = () => {
      this.retry = RETRY_MIN;
      this.connected.set(true);
    };
    socket.onmessage = (event) => {
      try {
        const message: unknown = JSON.parse(String(event.data));
        if (typeof message === 'object' && message !== null && 'sessionId' in message && typeof message.sessionId === 'string') {
          this.sessionUpdated.next(message.sessionId);
        }
      } catch {
        // Not a message this version understands.
      }
    };
    socket.onclose = () => {
      this.connected.set(false);
      if (this.closed) return;
      this.timer = setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, RETRY_MAX);
    };
  }
}
