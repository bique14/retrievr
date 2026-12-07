/**
 * Signaling protocol shared between the web client and the signaling server.
 *
 * The server only ever relays these messages between exactly two peers - it
 * never inspects file data. Kept in sync manually with `web/src/protocol.ts`
 * (the two files must stay byte-for-byte identical apart from this note).
 *
 * Session lifecycle (v2, with reconnection):
 *  - `create-session` / `join-session` return a secret `token` that proves
 *    "I am that peer" so a dropped device can `rejoin-session`.
 *  - A dropped socket does NOT end the session. The server keeps the peer's
 *    slot for `PEER_GRACE_MS` and tells the other side `peer-disconnected`.
 *  - Only an explicit `leave-session`, or an expired grace period, ends a slot.
 */

/** 128-bit session id, so it cannot be brute-forced or guessed. */
export const SESSION_ID_BYTES = 16;

/** 128-bit secret that lets a peer re-attach to its slot after a drop. */
export const SESSION_TOKEN_BYTES = 16;

/** A session with no guest expires after this long. */
export const SESSION_TTL_MS = 30 * 60 * 1000;

/**
 * How long a disconnected peer's slot is held. Covers the phone being sent to
 * the background (e.g. while the OS file picker is open), network switches and
 * page reloads.
 */
export const PEER_GRACE_MS = 5 * 60 * 1000;

/** Absolute upper bound for a session, so nothing can leak forever. */
export const MAX_SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** Hard cap on a single signaling message, to bound memory per connection. */
export const MAX_MESSAGE_BYTES = 64 * 1024;

export type SessionRole = "host" | "guest";

/**
 * SDP and ICE payloads are re-declared here (instead of importing the DOM
 * `RTCSessionDescriptionInit` / `RTCIceCandidateInit` types) so the server
 * has no dependency on `lib.dom`. The shapes are structurally compatible
 * with their DOM counterparts, so the browser client can pass them through
 * without conversion.
 */
export interface SdpDescription {
  type: "offer" | "answer";
  sdp: string;
}

export interface IceCandidateData {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

/**
 * `gen` identifies one WebRTC negotiation attempt (chosen by the host). It
 * lets both sides discard stale SDP/ICE from an earlier attempt.
 */
export type SignalPayload =
  | { kind: "sdp"; gen: number; description: SdpDescription }
  | { kind: "ice-candidate"; gen: number; candidate: IceCandidateData };

export type ClientMessage =
  | { type: "create-session" }
  | { type: "join-session"; sessionId: string }
  | {
      type: "rejoin-session";
      sessionId: string;
      token: string;
      /** True when the rejoining device has no working DataChannel. */
      needsNegotiation: boolean;
    }
  | { type: "leave-session" }
  | { type: "signal"; payload: SignalPayload }
  | { type: "ping" };

export type ErrorCode =
  | "SESSION_NOT_FOUND"
  | "SESSION_FULL"
  | "INVALID_TOKEN"
  | "NOT_IN_SESSION"
  | "RATE_LIMITED"
  | "SERVER_BUSY"
  | "INVALID_MESSAGE";

export type SessionClosedReason = "expired" | "host-left" | "peer-timeout";

export type ServerMessage =
  | { type: "session-created"; sessionId: string; token: string }
  | {
      type: "session-joined";
      role: "guest";
      token: string;
      peerOnline: boolean;
    }
  | {
      type: "session-rejoined";
      role: SessionRole;
      /** The other slot exists (a guest has joined / the host exists). */
      peerPresent: boolean;
      /** The other slot currently has a live signaling socket. */
      peerOnline: boolean;
    }
  | { type: "peer-joined" }
  | { type: "peer-disconnected" }
  | { type: "peer-reconnected"; peerNeedsNegotiation: boolean }
  /** The other peer left for good. A host stays in its session; see store. */
  | { type: "peer-left" }
  /** The whole session is gone. */
  | { type: "session-closed"; reason: SessionClosedReason }
  | { type: "signal"; payload: SignalPayload }
  | { type: "pong" }
  | { type: "error"; code: ErrorCode; message: string };
