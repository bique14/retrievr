/**
 * Typed wrapper around one signaling WebSocket.
 *
 * Beyond JSON (de)serialization it adds what a flaky mobile network needs:
 *  - an app-level heartbeat (ping/pong). Browsers cannot see WebSocket-level
 *    pings, and a half-open socket otherwise looks "open" for minutes;
 *  - a connect timeout and a "slow connect" signal (free hosting can take up
 *    to a minute to wake up);
 *  - exactly-once `onClose`, even if the socket never reports a close.
 *
 * A client instance is single-use: once closed it never reconnects. The
 * owner (`SessionConnection`) creates a fresh instance per attempt.
 */
import type { ClientMessage, ServerMessage } from "../protocol";

const HEARTBEAT_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
const SLOW_CONNECT_MS = 4_000;
/** Render's free tier needs up to ~50s to wake from sleep. */
const CONNECT_TIMEOUT_MS = 30_000;

export interface SignalingCloseInfo {
  code: number;
  reason: string;
  /** Whether the socket had ever reached the open state. */
  wasOpen: boolean;
}

export interface SignalingClientEvents {
  onOpen(): void;
  onMessage(message: ServerMessage): void;
  onClose(info: SignalingCloseInfo): void;
  /** Fires once if the connection is still not open after a few seconds. */
  onSlowConnect?(): void;
  /** Fires on every heartbeat tick while the socket is healthy. */
  onHeartbeat?(): void;
}

export class SignalingClient {
  private readonly socket: WebSocket;
  private opened = false;
  private finished = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private slowTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly events: SignalingClientEvents;

  constructor(url: string, events: SignalingClientEvents) {
    this.events = events;
    this.socket = new WebSocket(url);

    this.slowTimer = setTimeout(() => {
      if (!this.opened && !this.finished) this.events.onSlowConnect?.();
    }, SLOW_CONNECT_MS);
    this.connectTimer = setTimeout(() => {
      if (!this.opened) this.finish(4408, "connect-timeout");
    }, CONNECT_TIMEOUT_MS);

    this.socket.addEventListener("open", () => {
      if (this.finished) return;
      this.opened = true;
      this.clearConnectTimers();
      this.startHeartbeat();
      this.events.onOpen();
    });

    this.socket.addEventListener("message", (event) => {
      if (this.finished) return;
      // Any traffic proves the connection is alive.
      this.clearPongTimer();
      if (typeof event.data !== "string") return;

      let message: ServerMessage;
      try {
        message = JSON.parse(event.data) as ServerMessage;
      } catch {
        return; // Ignore malformed frames rather than crashing the session.
      }
      if (message.type === "pong") return;
      this.events.onMessage(message);
    });

    this.socket.addEventListener("close", (event) => {
      this.finish(event.code, event.reason);
    });

    // `error` is always followed by `close`; nothing extra to do.
    this.socket.addEventListener("error", () => {});
  }

  get isOpen(): boolean {
    return !this.finished && this.opened && this.socket.readyState === WebSocket.OPEN;
  }

  /** Returns false (instead of throwing) when the message could not be sent. */
  send(message: ClientMessage): boolean {
    if (!this.isOpen) return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Checks the connection is really alive right now (used when a phone comes
   * back to the foreground). If the server does not answer quickly the socket
   * is declared dead so the owner can reconnect immediately.
   */
  probe(): void {
    if (!this.isOpen) return;
    this.sendPing(PROBE_TIMEOUT_MS);
  }

  close(code = 1000, reason = "client closing"): void {
    if (this.finished) return;
    this.finish(code, reason);
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      this.events.onHeartbeat?.();
      this.sendPing(PONG_TIMEOUT_MS);
    }, HEARTBEAT_INTERVAL_MS);
  }

  private sendPing(timeoutMs: number): void {
    if (!this.send({ type: "ping" })) return;
    if (this.pongTimer !== null) return; // an earlier ping is still pending
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      this.finish(4410, "heartbeat-timeout");
    }, timeoutMs);
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private clearConnectTimers(): void {
    if (this.slowTimer !== null) clearTimeout(this.slowTimer);
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.slowTimer = null;
    this.connectTimer = null;
  }

  /** Single exit path: stops every timer, closes the socket, reports once. */
  private finish(code: number, reason: string): void {
    if (this.finished) return;
    this.finished = true;
    this.clearConnectTimers();
    this.clearPongTimer();
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
    this.events.onClose({ code, reason, wasOpen: this.opened });
  }
}
