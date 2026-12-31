/**
 * WebSocket client with reconnect + resync semantics.
 *
 * Connection lifecycle: connect -> join(room) -> exchange events. On close,
 * we retry with backoff and re-join; the server's `room.sync` on rejoin gives
 * us a fresh full state, so a dropped connection self-heals without any
 * client-side patching.
 *
 * Version-gap detection: every mutation event carries the room's monotonic
 * `version`. If a client sees version jump by more than 1 (missed a broadcast
 * during a hiccup), it requests a full resync via a re-join rather than
 * guessing at the delta. This is the MVP answer to "what if I miss a message".
 */

import type { ClientMessage, RoomState, ServerMessage } from '@collab/shared';

export interface SocketHandlers {
  onRoomSync: (room: RoomState) => void;
  onMessage: (msg: ServerMessage) => void;
  onStatus: (status: 'connecting' | 'open' | 'closed') => void;
}

export class SyncSocket {
  private ws: WebSocket | null = null;
  private roomId: string;
  private userId: string;
  private userName: string;
  private password?: string;
  private handlers: SocketHandlers;
  private reconnectAttempts = 0;
  private closedByUser = false;
  private lastVersion = -1;

  constructor(roomId: string, userId: string, userName: string, password: string | undefined, handlers: SocketHandlers) {
    this.roomId = roomId;
    this.userId = userId;
    this.userName = userName;
    this.password = password;
    this.handlers = handlers;
  }

  connect(): void {
    this.closedByUser = false;
    this.handlers.onStatus('connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempts = 0;
      this.handlers.onStatus('open');
      this.send({ type: 'join', payload: { roomId: this.roomId, user: { id: this.userId, name: this.userName }, password: this.password } });
    };

    ws.onmessage = (ev) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as ServerMessage;
      } catch {
        return;
      }

      // Version-gap detection on mutation events -> request full resync.
      const version = (msg.payload as { version?: number }).version;
      if (typeof version === 'number') {
        if (this.lastVersion >= 0 && version > this.lastVersion + 1) {
          this.resync();
          return; // the resync's room.sync will overwrite local state
        }
        this.lastVersion = version;
      }

      if (msg.type === 'room.sync') {
        this.lastVersion = msg.payload.room.version;
        this.handlers.onRoomSync(msg.payload.room);
      }
      this.handlers.onMessage(msg);
    };

    ws.onclose = () => {
      this.handlers.onStatus('closed');
      if (!this.closedByUser) this.scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose follows; nothing to do here.
    };
  }

  private scheduleReconnect(): void {
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 15000);
    this.reconnectAttempts++;
    setTimeout(() => this.connect(), delay);
  }

  /** Re-join to pull a fresh full state (used on version gaps and manual resync). */
  private resync(): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      // Include the password: a re-join on a protected room without it would be
      // rejected with `password_required` and leave us stuck.
      this.send({ type: 'join', payload: { roomId: this.roomId, user: { id: this.userId, name: this.userName }, password: this.password } });
    }
  }

  send(msg: ClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  close(): void {
    this.closedByUser = true;
    this.ws?.close();
  }
}