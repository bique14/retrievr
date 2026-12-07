/**
 * Tracks sessions and their two peer "slots" (host + guest) and relays
 * signaling between them.
 *
 * Key design point: a slot outlives its WebSocket. When a socket drops (phone
 * backgrounded for the file picker, Wi-Fi <-> 4G switch, page reload...) the
 * slot is kept for `graceMs` so the same device can `rejoin` with its secret
 * token. Only an explicit leave or an expired grace period ends a slot.
 *
 * This module has no Bun-specific imports so it can be unit-tested in Node.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  MAX_SESSION_LIFETIME_MS,
  PEER_GRACE_MS,
  SESSION_ID_BYTES,
  SESSION_TOKEN_BYTES,
  SESSION_TTL_MS,
  type ServerMessage,
  type SessionClosedReason,
  type SessionRole,
  type SignalPayload,
} from "./protocol";

/** The subset of a WebSocket the store needs. */
export interface PeerSocket {
  send(data: string): unknown;
  close(code?: number, reason?: string): unknown;
}

type Timer = ReturnType<typeof setTimeout>;

interface Slot {
  token: string;
  socket: PeerSocket | null;
  graceTimer: Timer | null;
}

interface SessionRecord {
  id: string;
  host: Slot;
  guest: Slot | null;
  waitTimer: Timer | null;
  lifetimeTimer: Timer;
}

export interface SessionStoreOptions {
  /** Max time a session may wait for a guest. */
  ttlMs?: number;
  /** How long a disconnected peer's slot is held. */
  graceMs?: number;
  /** Absolute max session age. */
  lifetimeMs?: number;
  /** Max concurrent sessions. */
  maxSessions?: number;
}

export type CreateResult =
  | { ok: true; sessionId: string; token: string }
  | { ok: false; code: "SERVER_BUSY" };

export type JoinResult =
  | { ok: true; token: string; peerOnline: boolean }
  | { ok: false; code: "SESSION_NOT_FOUND" | "SESSION_FULL" };

export type RejoinResult =
  | { ok: true; role: SessionRole; peerPresent: boolean; peerOnline: boolean }
  | { ok: false; code: "SESSION_NOT_FOUND" | "INVALID_TOKEN" };

function startTimer(callback: () => void, delayMs: number): Timer {
  const timer = setTimeout(callback, delayMs);
  // Never keep a process alive just for a session timer.
  (timer as unknown as { unref?: () => void }).unref?.();
  return timer;
}

function safeSend(socket: PeerSocket | null, message: ServerMessage): void {
  if (!socket) return;
  try {
    socket.send(JSON.stringify(message));
  } catch {
    // A socket that is mid-close can throw; its close handler will clean up.
  }
}

function safeClose(socket: PeerSocket | null, code: number, reason: string) {
  if (!socket) return;
  try {
    socket.close(code, reason);
  } catch {
    // Already closed.
  }
}

function tokensMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class SessionStore {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly ttlMs: number;
  private readonly graceMs: number;
  private readonly lifetimeMs: number;
  private readonly maxSessions: number;

  constructor(options: SessionStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? SESSION_TTL_MS;
    this.graceMs = options.graceMs ?? PEER_GRACE_MS;
    this.lifetimeMs = options.lifetimeMs ?? MAX_SESSION_LIFETIME_MS;
    this.maxSessions = options.maxSessions ?? 5000;
  }

  get size(): number {
    return this.sessions.size;
  }

  create(socket: PeerSocket): CreateResult {
    if (this.sessions.size >= this.maxSessions) {
      return { ok: false, code: "SERVER_BUSY" };
    }

    const sessionId = randomBytes(SESSION_ID_BYTES).toString("base64url");
    const token = randomBytes(SESSION_TOKEN_BYTES).toString("base64url");

    const session: SessionRecord = {
      id: sessionId,
      host: { token, socket, graceTimer: null },
      guest: null,
      waitTimer: null,
      lifetimeTimer: startTimer(
        () => this.destroy(sessionId, "expired"),
        this.lifetimeMs,
      ),
    };
    this.sessions.set(sessionId, session);
    this.startWaitTimer(session);
    return { ok: true, sessionId, token };
  }

  join(sessionId: string, socket: PeerSocket): JoinResult {
    const session = this.sessions.get(sessionId);
    if (!session) return { ok: false, code: "SESSION_NOT_FOUND" };
    if (session.guest !== null) return { ok: false, code: "SESSION_FULL" };

    const token = randomBytes(SESSION_TOKEN_BYTES).toString("base64url");
    session.guest = { token, socket, graceTimer: null };
    this.clearWaitTimer(session);

    safeSend(session.host.socket, { type: "peer-joined" });
    return { ok: true, token, peerOnline: session.host.socket !== null };
  }

  rejoin(
    sessionId: string,
    token: string,
    socket: PeerSocket,
    needsNegotiation: boolean,
  ): RejoinResult {
    const session = this.sessions.get(sessionId);
    if (!session) return { ok: false, code: "SESSION_NOT_FOUND" };

    let role: SessionRole;
    if (tokensMatch(session.host.token, token)) {
      role = "host";
    } else if (session.guest && tokensMatch(session.guest.token, token)) {
      role = "guest";
    } else {
      return { ok: false, code: "INVALID_TOKEN" };
    }

    const slot = this.slotOf(session, role)!;
    const other = this.otherSlot(session, role);
    const previous = slot.socket;

    this.clearGraceTimer(slot);
    // Swap first so the old socket's close event is recognised as stale.
    slot.socket = socket;
    if (previous && previous !== socket) {
      safeClose(previous, 4000, "replaced by a newer connection");
    }

    safeSend(other?.socket ?? null, {
      type: "peer-reconnected",
      peerNeedsNegotiation: needsNegotiation,
    });

    return {
      ok: true,
      role,
      peerPresent: other !== null,
      peerOnline: other?.socket != null,
    };
  }

  /** Forwards a signaling payload to the other peer (dropped if offline). */
  relay(
    sessionId: string,
    role: SessionRole,
    socket: PeerSocket,
    payload: SignalPayload,
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (this.slotOf(session, role)?.socket !== socket) return false;

    safeSend(this.otherSlot(session, role)?.socket ?? null, {
      type: "signal",
      payload,
    });
    return true;
  }

  /** Explicit leave: ends the slot immediately (no grace period). */
  leave(sessionId: string, role: SessionRole, socket: PeerSocket): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (this.slotOf(session, role)?.socket !== socket) return;
    this.endSlot(session, role, "left");
  }

  /** The socket closed unexpectedly: hold the slot for a grace period. */
  disconnect(sessionId: string, role: SessionRole, socket: PeerSocket): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const slot = this.slotOf(session, role);
    // Stale: a newer socket already took over this slot (or it was freed).
    if (!slot || slot.socket !== socket) return;

    slot.socket = null;
    safeSend(this.otherSlot(session, role)?.socket ?? null, {
      type: "peer-disconnected",
    });

    this.clearGraceTimer(slot);
    slot.graceTimer = startTimer(() => {
      const current = this.sessions.get(sessionId);
      if (!current || this.slotOf(current, role) !== slot) return;
      this.endSlot(current, role, "timeout");
    }, this.graceMs);
  }

  /** Clears every timer; used by tests and graceful shutdown. */
  dispose(): void {
    for (const id of [...this.sessions.keys()]) this.destroy(id, "expired");
  }

  private endSlot(
    session: SessionRecord,
    role: SessionRole,
    cause: "left" | "timeout",
  ): void {
    if (role === "host") {
      // Without its host a session is over.
      this.destroy(session.id, cause === "left" ? "host-left" : "peer-timeout");
      return;
    }

    // A departing guest frees the seat: the host stays and can be re-joined.
    const guest = session.guest;
    if (!guest) return;
    this.clearGraceTimer(guest);
    session.guest = null;
    safeSend(session.host.socket, { type: "peer-left" });
    this.startWaitTimer(session);
  }

  private destroy(sessionId: string, reason: SessionClosedReason): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);

    this.clearWaitTimer(session);
    clearTimeout(session.lifetimeTimer);
    this.clearGraceTimer(session.host);
    if (session.guest) this.clearGraceTimer(session.guest);

    for (const slot of [session.host, session.guest]) {
      if (!slot?.socket) continue;
      safeSend(slot.socket, { type: "session-closed", reason });
      safeClose(slot.socket, 1000, "session closed");
      slot.socket = null;
    }
  }

  private startWaitTimer(session: SessionRecord): void {
    this.clearWaitTimer(session);
    session.waitTimer = startTimer(() => {
      const current = this.sessions.get(session.id);
      if (!current || current.guest !== null) return;
      this.destroy(session.id, "expired");
    }, this.ttlMs);
  }

  private clearWaitTimer(session: SessionRecord): void {
    if (session.waitTimer !== null) {
      clearTimeout(session.waitTimer);
      session.waitTimer = null;
    }
  }

  private clearGraceTimer(slot: Slot): void {
    if (slot.graceTimer !== null) {
      clearTimeout(slot.graceTimer);
      slot.graceTimer = null;
    }
  }

  private slotOf(session: SessionRecord, role: SessionRole): Slot | null {
    return role === "host" ? session.host : session.guest;
  }

  private otherSlot(session: SessionRecord, role: SessionRole): Slot | null {
    return role === "host" ? session.guest : session.host;
  }
}
