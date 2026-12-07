/**
 * Orchestrates a single 1:1 transfer session: connects to the signaling
 * server, exchanges SDP/ICE through it, and brings up a WebRTC DataChannel.
 * Framework-agnostic - see `useSessionConnection` for the React binding.
 *
 * Reliability model (this is what keeps a phone usable while it is sent to
 * the background to pick a file):
 *  - The session lives on the server, not in the WebSocket. A dropped socket
 *    is silently re-attached with `rejoin-session` and a secret token.
 *  - The token is also kept in `sessionStorage`, so even a reloaded or
 *    OS-discarded tab can get back into its session.
 *  - The host always drives WebRTC negotiation. Each attempt carries a
 *    generation number (`gen`) so stale SDP/ICE is ignored. If the
 *    DataChannel dies, the host just starts a new generation.
 *  - Every async callback is guarded by an `epoch`, so events from an old
 *    socket/peer connection can never touch a newer session.
 */
import type {
  ClientMessage,
  ServerMessage,
  SessionRole,
  SignalPayload,
} from "../protocol";
import { SignalingClient, type SignalingCloseInfo } from "./signaling-client";
import { WebrtcConnection } from "./webrtc-connection";
import { logEvent } from "./diagnostics";

function resolveSignalingUrl(): string {
  const raw = (
    import.meta.env.VITE_SIGNALING_URL ?? "ws://localhost:8787"
  ).trim();
  // Be forgiving: people often paste the https:// URL of their server.
  return raw.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
}

const SIGNALING_URL = resolveSignalingUrl();
const DATA_CHANNEL_LABEL = "goodboyexpress-transfer";

/** Total time allowed to reach the server for a brand-new session. */
const INITIAL_CONNECT_WINDOW_MS = 75_000;
const INITIAL_RETRY_DELAY_MS = 2_500;
/** Must stay below the server's PEER_GRACE_MS (5 min). */
const RECONNECT_WINDOW_MS = 4 * 60_000 + 45_000;
const RECONNECT_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 10_000];
/** Host: retry negotiation if no DataChannel after this long. */
const HOST_NEGOTIATION_TIMEOUT_MS = 35_000;
const HOST_MAX_NEGOTIATION_ATTEMPTS = 3;
/** Guest: give up if the host never completes negotiation. */
const GUEST_NEGOTIATION_TIMEOUT_MS = 130_000;
/** How long ICE may stay "disconnected" before the link is declared dead. */
const ICE_DISCONNECTED_GRACE_MS = 8_000;
/**
 * When there is reason to doubt the DataChannel (the other device's socket
 * dropped, or this phone just woke up) we ping over it; no sign of life for
 * this long means the link is dead.
 */
const LINK_PROBE_TIMEOUT_MS = 8_000;

const STORAGE_KEY = "goodboyexpress:session:v1";
const LINK_PING = '{"type":"link-ping"';
const LINK_PONG = '{"type":"link-pong"}';

export type ConnectionStatus =
  | "idle"
  | "connecting-signaling"
  | "waiting-for-peer"
  | "connecting-webrtc"
  | "connected"
  | "reconnecting"
  | "error";

export interface SessionNotice {
  /** Increments for every notice so the UI can toast each one exactly once. */
  id: number;
  kind: "info" | "error";
  text: string;
}

export interface SessionConnectionState {
  status: ConnectionStatus;
  sessionId: string | null;
  role: SessionRole | null;
  errorMessage: string | null;
  dataChannel: RTCDataChannel | null;
  /** Whether our own signaling socket is currently connected. */
  signalingOnline: boolean;
  /** Whether the other device's signaling socket is connected. */
  peerOnline: boolean;
  /** True when the server is slow to answer (free hosting waking up). */
  serverSlow: boolean;
  notice: SessionNotice | null;
}

export type SessionConnectionListener = (state: SessionConnectionState) => void;

export const INITIAL_SESSION_CONNECTION_STATE: SessionConnectionState = {
  status: "idle",
  sessionId: null,
  role: null,
  errorMessage: null,
  dataChannel: null,
  signalingOnline: false,
  peerOnline: true,
  serverSlow: false,
  notice: null,
};

interface SessionCredentials {
  sessionId: string;
  token: string;
  role: SessionRole;
}

interface StoredSession extends SessionCredentials {
  savedAt: number;
}

/** Pings the server's /health route so a sleeping free instance wakes early. */
export function warmUpSignalingServer(): void {
  try {
    const url = new URL(SIGNALING_URL);
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    url.pathname = "/health";
    url.search = "";
    void fetch(url.toString(), { mode: "no-cors", cache: "no-store" }).catch(
      () => {},
    );
  } catch {
    // Warm-up is best effort only.
  }
}

function readStoredSession(): StoredSession | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<StoredSession>;
    if (
      typeof value.sessionId === "string" &&
      typeof value.token === "string" &&
      (value.role === "host" || value.role === "guest") &&
      typeof value.savedAt === "number"
    ) {
      return value as StoredSession;
    }
  } catch {
    // Storage unavailable (private mode) or corrupted: behave as if empty.
  }
  return null;
}

function writeStoredSession(credentials: SessionCredentials): void {
  try {
    const stored: StoredSession = { ...credentials, savedAt: Date.now() };
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Reconnect-after-reload is a bonus; never fail the session over it.
  }
}

export function clearStoredSession(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore.
  }
}

export class SessionConnection {
  private state: SessionConnectionState = INITIAL_SESSION_CONNECTION_STATE;
  private readonly listeners = new Set<SessionConnectionListener>();

  /** Bumped whenever a session attempt starts or ends; guards stale callbacks. */
  private epoch = 0;
  private attached = false;
  private noticeCounter = 0;

  private signaling: SignalingClient | null = null;
  private credentials: SessionCredentials | null = null;
  /** The create/join request, repeated if the first connect attempt fails. */
  private initialBuilder: (() => ClientMessage) | null = null;
  private joinSessionId: string | null = null;

  private webrtc: WebrtcConnection | null = null;
  private channel: RTCDataChannel | null = null;
  /** Current negotiation generation (host chooses, guest adopts). */
  private generation = 0;
  /** Host: ICE candidates produced before the offer was sent. */
  private outgoingCandidates: SignalPayload[] = [];
  private offerSent = false;
  private signalQueue: Promise<void> = Promise.resolve();

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  /** Deadline for giving up on (re)connecting signaling; null = not in outage. */
  private outageDeadline: number | null = null;
  /** True once reconnecting is hopeless but a live DataChannel still works. */
  private signalingAbandoned = false;

  private negotiationTimer: ReturnType<typeof setTimeout> | null = null;
  private negotiationAttempts = 0;
  private iceDisconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastChannelActivity = 0;

  private log(event: string, details: Record<string, unknown> = {}): void {
    logEvent("session", event, details);
  }

  // ─── Public API ────────────────────────────────────────────────────────

  /** Subscribes to state changes, immediately replaying the current state. */
  subscribe(listener: SessionConnectionListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  /**
   * Starts listening for tab visibility / network changes. Pair with
   * `detach()`. Does not touch any saved session.
   */
  attach(): void {
    if (this.attached) return;
    this.attached = true;
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    window.addEventListener("online", this.handleOnline);
  }

  /**
   * Stops all work without telling the server or forgetting the saved
   * session (used on unmount, e.g. React StrictMode's remount, or a reload).
   */
  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    window.removeEventListener("online", this.handleOnline);
    this.teardownAll();
    this.setState({ ...INITIAL_SESSION_CONNECTION_STATE });
  }

  createSession(): void {
    this.startFresh();
    const builder = (): ClientMessage => ({ type: "create-session" });
    this.initialBuilder = builder;
    this.connectSignaling(builder);
  }

  joinSession(sessionId: string): void {
    this.startFresh();
    const builder = (): ClientMessage => ({ type: "join-session", sessionId });
    this.joinSessionId = sessionId;
    this.initialBuilder = builder;
    this.connectSignaling(builder);
  }

  /**
   * Re-enters a session saved by this tab (after a reload or the OS
   * discarding the page). Returns whether a resume was started.
   */
  resumeSavedSession(): boolean {
    const stored = readStoredSession();
    if (!stored) return false;
    if (Date.now() - stored.savedAt > RECONNECT_WINDOW_MS) {
      clearStoredSession();
      return false;
    }

    this.teardownAll();
    this.epoch += 1;
    this.credentials = {
      sessionId: stored.sessionId,
      token: stored.token,
      role: stored.role,
    };
    this.outageDeadline = stored.savedAt + RECONNECT_WINDOW_MS;
    this.log("resume-saved-session", { role: stored.role });
    this.setState({
      ...INITIAL_SESSION_CONNECTION_STATE,
      status: "reconnecting",
      sessionId: stored.sessionId,
      role: stored.role,
    });
    this.connectSignaling(() => this.buildRejoinMessage());
    return true;
  }

  /** Explicitly leaves the session (tells the other device, forgets credentials). */
  close(): void {
    this.leaveServerSession();
    this.teardownAll();
    clearStoredSession();
    this.setState({ ...INITIAL_SESSION_CONNECTION_STATE });
  }

  // ─── Session start / end ───────────────────────────────────────────────

  private startFresh(): void {
    this.leaveServerSession();
    this.teardownAll();
    clearStoredSession();
    this.epoch += 1;
    this.outageDeadline = Date.now() + INITIAL_CONNECT_WINDOW_MS;
    this.setState({
      ...INITIAL_SESSION_CONNECTION_STATE,
      status: "connecting-signaling",
    });
  }

  /** Ends the session because of something that happened to it (not the user). */
  private endSession(notice: string, kind: SessionNotice["kind"] = "info"): void {
    this.log("end-session", { notice });
    this.teardownAll();
    clearStoredSession();
    this.setState({
      ...INITIAL_SESSION_CONNECTION_STATE,
      notice: { id: ++this.noticeCounter, kind, text: notice },
    });
  }

  /** Ends the session and shows an error screen the user must dismiss. */
  private failSession(message: string): void {
    this.log("fail-session", { message });
    this.leaveServerSession();
    this.teardownAll();
    clearStoredSession();
    this.setState({
      ...INITIAL_SESSION_CONNECTION_STATE,
      status: "error",
      errorMessage: message,
    });
  }

  private leaveServerSession(): void {
    if (this.credentials && this.signaling?.isOpen) {
      this.signaling.send({ type: "leave-session" });
    }
  }

  /** Cancels every timer/socket/peer. Does not touch React state or storage. */
  private teardownAll(): void {
    this.epoch += 1;
    this.clearReconnectTimer();
    this.clearNegotiationTimer();
    this.clearIceDisconnectedTimer();
    this.clearProbeTimer();
    this.teardownWebrtc();

    const signaling = this.signaling;
    this.signaling = null;
    signaling?.close();

    this.credentials = null;
    this.initialBuilder = null;
    this.joinSessionId = null;
    this.reconnectAttempt = 0;
    this.outageDeadline = null;
    this.signalingAbandoned = false;
    this.negotiationAttempts = 0;
    this.signalQueue = Promise.resolve();
  }

  // ─── Signaling socket lifecycle ────────────────────────────────────────

  private buildRejoinMessage(): ClientMessage {
    const credentials = this.credentials;
    if (!credentials) throw new Error("No session to rejoin");
    return {
      type: "rejoin-session",
      sessionId: credentials.sessionId,
      token: credentials.token,
      needsNegotiation: this.channel?.readyState !== "open",
    };
  }

  private connectSignaling(buildFirstMessage: () => ClientMessage): void {
    const epoch = this.epoch;
    this.log("signaling-connect-start", { url: SIGNALING_URL });

    const client: SignalingClient = new SignalingClient(SIGNALING_URL, {
      onOpen: () => {
        if (this.isStale(epoch, client)) return;
        this.log("signaling-open");
        this.setState({ serverSlow: false });
        if (!client.send(buildFirstMessage())) {
          client.close(4400, "send-failed");
        }
      },
      onMessage: (message) => {
        if (this.isStale(epoch, client)) return;
        this.log("signaling-message", { type: message.type });
        this.handleServerMessage(message);
      },
      onClose: (info) => {
        if (this.isStale(epoch, client)) return;
        this.handleSignalingClosed(info);
      },
      onSlowConnect: () => {
        if (this.isStale(epoch, client)) return;
        this.setState({ serverSlow: true });
      },
      onHeartbeat: () => {
        if (this.isStale(epoch, client)) return;
        if (this.credentials) writeStoredSession(this.credentials);
      },
    });
    this.signaling = client;
  }

  private isStale(epoch: number, client: SignalingClient): boolean {
    return epoch !== this.epoch || this.signaling !== client;
  }

  private handleSignalingClosed(info: SignalingCloseInfo): void {
    this.log("signaling-close", { ...info });
    this.signaling = null;
    this.setState({ signalingOnline: false });

    // Another tab/page of this same device took over our slot. Reconnecting
    // would start a tug-of-war between the two, so just step aside.
    if (info.code === 4000) {
      this.endSession("This session was opened in another tab.");
      return;
    }

    if (!this.credentials) {
      // Brand-new session and we never got a reply: keep trying for a while
      // (a sleeping free-tier server answers 5xx until it has booted).
      if (this.outageDeadline !== null && Date.now() < this.outageDeadline) {
        this.scheduleReconnect(INITIAL_RETRY_DELAY_MS);
      } else {
        this.failSession(
          "Could not reach the server. Check your internet connection and try again.",
        );
      }
      return;
    }

    this.beginOutage();
  }

  /** Our signaling socket is gone but the session may still be alive. */
  private beginOutage(): void {
    if (this.outageDeadline === null) {
      this.outageDeadline = Date.now() + RECONNECT_WINDOW_MS;
    }
    this.setState({ status: this.statusDuringOutage() });
    this.scheduleReconnect();
  }

  private statusDuringOutage(): ConnectionStatus {
    if (this.channel?.readyState === "open") return "connected";
    const { status } = this.state;
    if (status === "waiting-for-peer") return status;
    return "reconnecting";
  }

  private scheduleReconnect(delayOverrideMs?: number): void {
    this.clearReconnectTimer();
    if (this.signaling) return; // already connecting

    if (this.outageDeadline !== null && Date.now() >= this.outageDeadline) {
      this.giveUpReconnecting();
      return;
    }

    const delay =
      delayOverrideMs ??
      RECONNECT_DELAYS_MS[
        Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
      ]!;
    this.reconnectAttempt += 1;

    const epoch = this.epoch;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (epoch !== this.epoch || this.signaling) return;
      this.reconnectNow();
    }, delay);
  }

  private reconnectNow(): void {
    this.clearReconnectTimer();
    if (this.signaling) return;

    if (this.credentials) {
      this.connectSignaling(() => this.buildRejoinMessage());
      return;
    }
    // Still in the initial phase: retry the original create/join request.
    if (this.initialBuilder) this.connectSignaling(this.initialBuilder);
  }

  private giveUpReconnecting(): void {
    if (this.channel?.readyState === "open") {
      // The transfer link itself is fine; only the ability to heal is lost.
      this.log("signaling-abandoned-channel-alive");
      this.signalingAbandoned = true;
      return;
    }
    this.endSession(
      "Lost connection to the other device. Please create or join a session again.",
      "error",
    );
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  // ─── Server messages ───────────────────────────────────────────────────

  private handleServerMessage(message: ServerMessage): void {
    switch (message.type) {
      case "session-created": {
        this.adoptCredentials({
          sessionId: message.sessionId,
          token: message.token,
          role: "host",
        });
        this.setState({
          status: "waiting-for-peer",
          sessionId: message.sessionId,
          role: "host",
          errorMessage: null,
          signalingOnline: true,
          peerOnline: true,
        });
        return;
      }

      case "session-joined": {
        const joinedSessionId = this.joinSessionId;
        if (!joinedSessionId) {
          this.failSession("Could not join the session. Please try again.");
          return;
        }
        this.adoptCredentials({
          sessionId: joinedSessionId,
          token: message.token,
          role: "guest",
        });
        this.setState({
          status: message.peerOnline ? "connecting-webrtc" : "reconnecting",
          sessionId: joinedSessionId,
          role: "guest",
          errorMessage: null,
          signalingOnline: true,
          peerOnline: message.peerOnline,
        });
        if (message.peerOnline) this.armNegotiationTimer();
        return;
      }

      case "session-rejoined": {
        this.handleRejoined(message);
        return;
      }

      case "peer-joined": {
        this.setState({ peerOnline: true });
        this.startNegotiation("peer-joined");
        return;
      }

      case "peer-disconnected": {
        this.setState({ peerOnline: false });
        if (this.channel?.readyState !== "open") {
          this.clearNegotiationTimer();
          this.setState({ status: "reconnecting" });
        } else {
          // Maybe just their socket blipped, maybe they are gone: find out.
          this.probeChannel("peer-disconnected");
        }
        return;
      }

      case "peer-reconnected": {
        this.setState({ peerOnline: true });
        if (this.credentials?.role === "host") {
          if (
            message.peerNeedsNegotiation ||
            this.channel?.readyState !== "open"
          ) {
            this.startNegotiation("peer-reconnected");
          }
        } else if (this.channel?.readyState !== "open") {
          this.setState({ status: "connecting-webrtc" });
          this.armNegotiationTimer();
        }
        return;
      }

      case "peer-left": {
        // Only a host receives this: the guest left for good. The host keeps
        // its session so a new device can join the same QR/ID.
        this.log("peer-left");
        this.teardownWebrtc();
        this.clearNegotiationTimer();
        this.negotiationAttempts = 0;
        this.setState({
          status: "waiting-for-peer",
          dataChannel: null,
          peerOnline: true,
          notice: {
            id: ++this.noticeCounter,
            kind: "info",
            text: "The other device left. Your session is still open for a new device.",
          },
        });
        return;
      }

      case "session-closed": {
        const text =
          message.reason === "expired"
            ? "The session expired."
            : message.reason === "host-left"
              ? "The other device ended the session."
              : "The other device did not come back in time.";
        this.endSession(text);
        return;
      }

      case "signal": {
        this.enqueueSignal(message.payload);
        return;
      }

      case "pong":
        return;

      case "error": {
        this.handleServerError(message.code, message.message);
        return;
      }
    }
  }

  private handleRejoined(message: Extract<ServerMessage, { type: "session-rejoined" }>): void {
    this.log("session-rejoined", {
      role: message.role,
      peerPresent: message.peerPresent,
      peerOnline: message.peerOnline,
    });
    this.reconnectAttempt = 0;
    this.outageDeadline = null;
    this.signalingAbandoned = false;
    if (this.credentials) writeStoredSession(this.credentials);

    if (this.credentials && this.credentials.role !== message.role) {
      this.credentials = { ...this.credentials, role: message.role };
    }

    this.setState({
      role: message.role,
      signalingOnline: true,
      peerOnline: message.peerOnline,
      errorMessage: null,
    });

    if (this.channel?.readyState === "open") {
      // Only the signaling socket blipped; the transfer link never dropped.
      this.setState({ status: "connected" });
      return;
    }

    if (message.role === "host") {
      if (!message.peerPresent) {
        this.teardownWebrtc();
        this.setState({ status: "waiting-for-peer", dataChannel: null });
      } else if (!message.peerOnline) {
        this.setState({ status: "reconnecting", dataChannel: null });
      } else {
        this.startNegotiation("rejoined");
      }
      return;
    }

    // Guest: the host decides when to negotiate; we only wait for its offer.
    if (message.peerOnline) {
      this.setState({ status: "connecting-webrtc", dataChannel: null });
      this.armNegotiationTimer();
    } else {
      this.setState({ status: "reconnecting", dataChannel: null });
    }
  }

  private handleServerError(code: string, text: string): void {
    this.log("server-error", { code, text });
    const established = this.credentials !== null;

    if (!established) {
      // create/join was refused.
      this.failSession(text);
      return;
    }

    switch (code) {
      case "SESSION_NOT_FOUND":
      case "INVALID_TOKEN": {
        // The server forgot the session (restart, expiry). It cannot be healed.
        if (this.channel?.readyState === "open") {
          this.signalingAbandoned = true;
          this.clearReconnectTimer();
          this.signaling?.close();
          this.signaling = null;
          this.setState({ signalingOnline: false });
          return;
        }
        this.endSession(
          "The session is no longer available. Please create or join a new one.",
          "error",
        );
        return;
      }

      case "RATE_LIMITED": {
        // Transient: close this socket and try again a bit later.
        const client = this.signaling;
        this.signaling = null;
        client?.close();
        this.setState({ signalingOnline: false });
        this.beginOutage();
        this.scheduleReconnect(5_000);
        return;
      }

      default:
        return;
    }
  }

  /** Stores the credentials the server just handed out. */
  private adoptCredentials(credentials: SessionCredentials): void {
    this.credentials = credentials;
    this.reconnectAttempt = 0;
    this.outageDeadline = null;
    this.initialBuilder = null;
    writeStoredSession(credentials);
  }

  // ─── WebRTC negotiation ────────────────────────────────────────────────

  private sendSignal(payload: SignalPayload): void {
    this.signaling?.send({ type: "signal", payload });
  }

  /**
   * Signals are processed strictly in arrival order. SDP handling is async,
   * and an ICE candidate must never overtake the offer/answer before it.
   */
  private enqueueSignal(payload: SignalPayload): void {
    const epoch = this.epoch;
    this.signalQueue = this.signalQueue
      .then(() => {
        if (epoch !== this.epoch) return;
        return this.handleSignal(payload);
      })
      .catch((error: unknown) => {
        this.log("signal-handling-failed", {
          errorName: error instanceof Error ? error.name : typeof error,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        if (epoch === this.epoch) this.handleNegotiationFailure("signal-error");
      });
  }

  private async handleSignal(payload: SignalPayload): Promise<void> {
    if (!this.credentials) return;

    if (payload.kind === "ice-candidate") {
      if (payload.gen !== this.generation || !this.webrtc) return;
      await this.webrtc.addRemoteIceCandidate(payload.candidate);
      return;
    }

    if (payload.description.type === "offer") {
      if (this.credentials.role !== "guest") return;
      // Offers older than (or equal to) what we already follow are stale.
      if (payload.gen <= this.generation) return;

      this.teardownWebrtc();
      this.generation = payload.gen;
      const webrtc = this.createWebrtc(payload.gen);
      this.webrtc = webrtc;
      this.clearNegotiationTimer();
      this.armNegotiationTimer();
      this.setState({ status: "connecting-webrtc", dataChannel: null });

      const answer = await webrtc.createAnswer(payload.description);
      if (this.webrtc !== webrtc) return;
      this.sendSignal({ kind: "sdp", gen: payload.gen, description: answer });
      return;
    }

    // Answer (host only).
    if (this.credentials.role !== "host") return;
    if (payload.gen !== this.generation || !this.webrtc) return;
    await this.webrtc.acceptAnswer(payload.description);
  }

  /** Host only: begin a brand-new negotiation attempt. */
  private startNegotiation(reason: string): void {
    const credentials = this.credentials;
    if (!credentials || credentials.role !== "host") return;
    if (!this.signaling?.isOpen || !this.state.peerOnline) return;

    this.log("start-negotiation", { reason });
    this.teardownWebrtc();
    this.clearNegotiationTimer();
    this.generation = Math.max(this.generation + 1, Date.now());
    const generation = this.generation;
    const webrtc = this.createWebrtc(generation);
    this.webrtc = webrtc;
    this.offerSent = false;
    this.outgoingCandidates = [];
    this.attachDataChannel(webrtc.createDataChannel(DATA_CHANNEL_LABEL), webrtc);

    this.setState({ status: "connecting-webrtc", dataChannel: null });
    this.armNegotiationTimer();

    webrtc
      .createOffer()
      .then((description) => {
        if (this.webrtc !== webrtc) return;
        this.sendSignal({ kind: "sdp", gen: generation, description });
        this.offerSent = true;
        // Candidates found while the offer was being created go out after it.
        for (const queued of this.outgoingCandidates.splice(0)) {
          this.sendSignal(queued);
        }
      })
      .catch((error: unknown) => {
        if (this.webrtc !== webrtc) return;
        this.log("offer-failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        this.handleNegotiationFailure("offer-failed");
      });
  }

  private createWebrtc(generation: number): WebrtcConnection {
    const webrtc: WebrtcConnection = new WebrtcConnection({
      onIceCandidate: (candidate) => {
        if (this.webrtc !== webrtc) return;
        const payload: SignalPayload = {
          kind: "ice-candidate",
          gen: generation,
          candidate,
        };
        if (this.credentials?.role === "host" && !this.offerSent) {
          this.outgoingCandidates.push(payload);
          return;
        }
        this.sendSignal(payload);
      },
      onDataChannel: (channel) => {
        if (this.webrtc !== webrtc) return;
        this.attachDataChannel(channel, webrtc);
      },
      onConnectionStateChange: (connectionState) => {
        this.handlePeerConnectionState(webrtc, connectionState);
      },
    });
    return webrtc;
  }

  private attachDataChannel(channel: RTCDataChannel, webrtc: WebrtcConnection): void {
    channel.binaryType = "arraybuffer";

    const markOpen = () => {
      if (this.webrtc !== webrtc) return;
      this.log("datachannel-open");
      this.channel = channel;
      this.clearNegotiationTimer();
      this.clearIceDisconnectedTimer();
      this.negotiationAttempts = 0;
      this.setState({
        status: "connected",
        dataChannel: channel,
        peerOnline: true,
        errorMessage: null,
      });
    };

    channel.addEventListener("open", markOpen);
    channel.addEventListener("close", () => {
      if (this.webrtc !== webrtc || this.channel !== channel) return;
      this.log("datachannel-close");
      this.handleChannelLost("datachannel-close");
    });
    channel.addEventListener("error", () => {
      this.log("datachannel-error");
    });
    channel.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (this.webrtc !== webrtc) return;
      this.lastChannelActivity = Date.now();
      // Tiny liveness protocol; file-transfer code ignores these messages.
      if (typeof event.data === "string" && event.data.startsWith(LINK_PING)) {
        try {
          channel.send(LINK_PONG);
        } catch {
          // Channel closing; its close event handles the rest.
        }
      }
    });

    if (channel.readyState === "open") markOpen();
  }

  private handlePeerConnectionState(
    webrtc: WebrtcConnection,
    connectionState: RTCPeerConnectionState,
  ): void {
    if (this.webrtc !== webrtc) return;
    const channelOpen = this.channel?.readyState === "open";

    switch (connectionState) {
      case "connected":
        this.clearIceDisconnectedTimer();
        return;

      case "disconnected": {
        // Often heals by itself within seconds (Wi-Fi roaming); only give up
        // if it stays down.
        if (!channelOpen || this.iceDisconnectedTimer !== null) return;
        const epoch = this.epoch;
        this.iceDisconnectedTimer = setTimeout(() => {
          this.iceDisconnectedTimer = null;
          if (epoch !== this.epoch || this.webrtc !== webrtc) return;
          this.handleChannelLost("ice-disconnected");
        }, ICE_DISCONNECTED_GRACE_MS);
        return;
      }

      case "failed":
      case "closed": {
        if (channelOpen) this.handleChannelLost(`pc-${connectionState}`);
        else this.handleNegotiationFailure(`pc-${connectionState}`);
        return;
      }

      default:
        return;
    }
  }

  /**
   * Checks that the DataChannel still carries data. Any message arriving
   * (a pong or file data) counts as proof of life, as does a send buffer that
   * is visibly draining during a big transfer.
   */
  private probeChannel(reason: string): void {
    const channel = this.channel;
    if (!channel || channel.readyState !== "open" || this.probeTimer !== null) {
      return;
    }
    this.log("probe-channel", { reason });

    const startedAt = Date.now();
    const bufferedAtStart = channel.bufferedAmount;
    try {
      channel.send(`${LINK_PING}}`);
    } catch {
      this.handleChannelLost("probe-send-failed");
      return;
    }

    const epoch = this.epoch;
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (epoch !== this.epoch || this.channel !== channel) return;
      const alive =
        this.lastChannelActivity >= startedAt ||
        channel.bufferedAmount < bufferedAtStart;
      if (!alive) this.handleChannelLost("probe-timeout");
    }, LINK_PROBE_TIMEOUT_MS);
  }

  private clearProbeTimer(): void {
    if (this.probeTimer !== null) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  /** The direct link died after it had been working. */
  private handleChannelLost(reason: string): void {
    this.log("channel-lost", { reason });
    this.channel = null;
    this.teardownWebrtc();
    this.clearIceDisconnectedTimer();
    this.clearProbeTimer();
    this.negotiationAttempts = 0;

    if (!this.credentials) return;
    this.setState({
      status: "reconnecting",
      dataChannel: null,
      notice: {
        id: ++this.noticeCounter,
        kind: "info",
        text: "Connection interrupted. Reconnecting…",
      },
    });

    if (this.signaling?.isOpen) {
      if (this.credentials.role === "host") this.startNegotiation("channel-lost");
      else this.armNegotiationTimer();
    } else if (!this.signaling && !this.signalingAbandoned) {
      this.beginOutage();
    }
  }

  /** A negotiation attempt did not work out. Only the host retries. */
  private handleNegotiationFailure(reason: string): void {
    this.log("negotiation-failure", { reason });
    if (this.channel?.readyState === "open") return;
    if (this.credentials?.role !== "host") return;

    this.negotiationAttempts += 1;
    if (this.negotiationAttempts >= HOST_MAX_NEGOTIATION_ATTEMPTS) {
      this.failSession(
        "Could not open a direct connection between the devices. Some networks (public Wi-Fi, VPNs, mobile data) block device-to-device links. Try both devices on the same Wi-Fi.",
      );
      return;
    }

    this.clearNegotiationTimer();
    const epoch = this.epoch;
    this.negotiationTimer = setTimeout(() => {
      this.negotiationTimer = null;
      if (epoch !== this.epoch) return;
      this.startNegotiation(`retry-${reason}`);
    }, 1_500);
  }

  private armNegotiationTimer(): void {
    this.clearNegotiationTimer();
    const epoch = this.epoch;
    const isHost = this.credentials?.role === "host";
    this.negotiationTimer = setTimeout(
      () => {
        this.negotiationTimer = null;
        if (epoch !== this.epoch) return;
        if (this.channel?.readyState === "open") return;
        if (isHost) {
          this.handleNegotiationFailure("negotiation-timeout");
        } else {
          this.failSession(
            "Could not open a direct connection between the devices. Some networks (public Wi-Fi, VPNs, mobile data) block device-to-device links. Try both devices on the same Wi-Fi.",
          );
        }
      },
      isHost ? HOST_NEGOTIATION_TIMEOUT_MS : GUEST_NEGOTIATION_TIMEOUT_MS,
    );
  }

  private clearNegotiationTimer(): void {
    if (this.negotiationTimer !== null) {
      clearTimeout(this.negotiationTimer);
      this.negotiationTimer = null;
    }
  }

  private clearIceDisconnectedTimer(): void {
    if (this.iceDisconnectedTimer !== null) {
      clearTimeout(this.iceDisconnectedTimer);
      this.iceDisconnectedTimer = null;
    }
  }

  private teardownWebrtc(): void {
    const webrtc = this.webrtc;
    this.webrtc = null;
    this.channel = null;
    this.offerSent = false;
    this.outgoingCandidates = [];
    webrtc?.close();
    if (this.state.dataChannel) this.setState({ dataChannel: null });
  }

  // ─── Foreground / network hints ────────────────────────────────────────

  private readonly handleVisibilityChange = (): void => {
    if (document.visibilityState === "visible") this.nudge("visible");
  };

  private readonly handleOnline = (): void => {
    this.nudge("online");
  };

  /**
   * The phone just came back (foreground, or network returned): check
   * everything immediately instead of waiting for the next timer.
   */
  private nudge(reason: string): void {
    if (!this.credentials) return;
    this.log("nudge", { reason });

    if (this.channel && this.channel.readyState !== "open") {
      this.handleChannelLost("nudge-channel-closed");
    } else if (this.channel) {
      // A phone that just woke up may have a silently dead link.
      this.probeChannel(reason);
    }

    if (this.signaling) {
      this.signaling.probe();
    } else if (!this.signalingAbandoned) {
      if (this.outageDeadline === null) {
        this.outageDeadline = Date.now() + RECONNECT_WINDOW_MS;
      }
      this.reconnectAttempt = 0;
      this.reconnectNow();
    }
  }

  // ─── State ─────────────────────────────────────────────────────────────

  private setState(patch: Partial<SessionConnectionState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }
}
