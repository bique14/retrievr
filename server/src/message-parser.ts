/**
 * Strict validation for untrusted client input. The server must never trust
 * the shape of incoming JSON, so every field is checked explicitly rather
 * than relying on TypeScript casts.
 */
import type {
  ClientMessage,
  IceCandidateData,
  SdpDescription,
  SignalPayload,
} from "./protocol";

/** Matches ids/tokens produced by `randomBytes(16).toString('base64url')`. */
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

const MAX_ICE_CANDIDATE_CHARS = 4096;

export function isValidSessionId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

export function isValidToken(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function isGeneration(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isSdpDescription(value: unknown): value is SdpDescription {
  if (typeof value !== "object" || value === null) return false;
  const { type, sdp } = value as Record<string, unknown>;
  return (
    (type === "offer" || type === "answer") &&
    typeof sdp === "string" &&
    sdp.length > 0
  );
}

function isIceCandidateData(value: unknown): value is IceCandidateData {
  if (typeof value !== "object" || value === null) return false;
  const { candidate, sdpMid, sdpMLineIndex } = value as Record<string, unknown>;
  return (
    typeof candidate === "string" &&
    candidate.length <= MAX_ICE_CANDIDATE_CHARS &&
    (sdpMid === null || typeof sdpMid === "string") &&
    (sdpMLineIndex === null || typeof sdpMLineIndex === "number")
  );
}

function parseSignalPayload(value: unknown): SignalPayload | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (!isGeneration(record.gen)) return null;

  if (record.kind === "sdp") {
    return isSdpDescription(record.description)
      ? { kind: "sdp", gen: record.gen, description: record.description }
      : null;
  }
  if (record.kind === "ice-candidate") {
    return isIceCandidateData(record.candidate)
      ? { kind: "ice-candidate", gen: record.gen, candidate: record.candidate }
      : null;
  }
  return null;
}

/** Parses and validates a raw WebSocket message, returning `null` if invalid. */
export function parseClientMessage(raw: string): ClientMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }

  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;

  switch (record.type) {
    case "create-session":
      return { type: "create-session" };

    case "join-session":
      return isValidSessionId(record.sessionId)
        ? { type: "join-session", sessionId: record.sessionId }
        : null;

    case "rejoin-session":
      return isValidSessionId(record.sessionId) &&
        isValidToken(record.token) &&
        typeof record.needsNegotiation === "boolean"
        ? {
            type: "rejoin-session",
            sessionId: record.sessionId,
            token: record.token,
            needsNegotiation: record.needsNegotiation,
          }
        : null;

    case "leave-session":
      return { type: "leave-session" };

    case "signal": {
      const payload = parseSignalPayload(record.payload);
      return payload ? { type: "signal", payload } : null;
    }

    case "ping":
      return { type: "ping" };

    default:
      return null;
  }
}
