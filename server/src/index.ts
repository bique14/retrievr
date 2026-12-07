/**
 * Signaling server: pairs exactly two browser peers per session and relays
 * SDP/ICE messages between them so they can establish a direct WebRTC
 * DataChannel. It never sees file data - only see blueprint-1.0.md section 2.
 *
 * Sessions survive short socket drops (see session-store.ts), which is what
 * lets a phone go to the background to pick a file and come back.
 */
import { parseClientMessage } from "./message-parser";
import { MAX_MESSAGE_BYTES, type ServerMessage, type SessionRole } from "./protocol";
import { FixedWindowRateLimiter } from "./rate-limiter";
import { SessionStore } from "./session-store";

const PORT = Number(process.env.PORT ?? 8787);
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS ?? 5000);

/**
 * Optional comma-separated list of allowed browser origins, e.g.
 * `https://retrievr.vercel.app`. Unset = allow any origin (fine for a public
 * free project; set it to stop other sites from using your server).
 */
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/$/, ""))
  .filter(Boolean);

/** After this many malformed messages a socket is dropped. */
const MAX_INVALID_MESSAGES = 20;

interface SocketData {
  id: number;
  ip: string;
  sessionId: string | null;
  role: SessionRole | null;
  invalidCount: number;
}

type Socket = Bun.ServerWebSocket<SocketData>;

const sessions = new SessionStore({ maxSessions: MAX_SESSIONS });

// Generous enough for carrier-grade NAT / campus Wi-Fi where many people
// share one public IP, strict enough to stop scripted abuse.
const createLimiter = new FixedWindowRateLimiter(60_000, 30);
const joinLimiter = new FixedWindowRateLimiter(60_000, 90);
const rejoinLimiter = new FixedWindowRateLimiter(60_000, 180);
// ICE candidates arrive in bursts, so allow plenty per short window.
const socketLimiter = new FixedWindowRateLimiter(5_000, 150);

setInterval(() => {
  createLimiter.sweepExpired();
  joinLimiter.sweepExpired();
  rejoinLimiter.sweepExpired();
  socketLimiter.sweepExpired();
}, 60_000).unref();

let nextSocketId = 1;

function logInfo(event: string, details: Record<string, unknown> = {}): void {
  console.log(`[${new Date().toISOString()}] [info] ${event}`, details);
}

function logWarn(event: string, details: Record<string, unknown> = {}): void {
  console.warn(`[${new Date().toISOString()}] [warn] ${event}`, details);
}

function send(ws: Socket, message: ServerMessage): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // Socket is closing; nothing useful to do.
  }
}

function sendError(
  ws: Socket,
  code: Extract<ServerMessage, { type: "error" }>["code"],
  message: string,
): void {
  send(ws, { type: "error", code, message });
}

/**
 * Behind Render's proxy `requestIP` is the proxy, not the user, so prefer the
 * first `X-Forwarded-For` entry. (A client can spoof this to dodge the rate
 * limit, but that only weakens abuse protection - it never exposes sessions.)
 */
function clientIp(request: Request, server: Bun.Server<SocketData>): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  if (first) return first;
  return server.requestIP(request)?.address ?? "unknown";
}

function isOriginAllowed(request: Request): boolean {
  if (ALLOWED_ORIGINS.length === 0) return true;
  const origin = request.headers.get("origin");
  return origin !== null && ALLOWED_ORIGINS.includes(origin.replace(/\/$/, ""));
}

const server = Bun.serve<SocketData>({
  port: PORT,

  fetch(request, server) {
    const { pathname } = new URL(request.url);

    if (pathname === "/health") {
      // The web app pings this on page load to wake a sleeping free-tier
      // instance before the user presses "Create session".
      return new Response(JSON.stringify({ status: "ok" }), {
        headers: {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
          "cache-control": "no-store",
        },
      });
    }

    if (!isOriginAllowed(request)) {
      logWarn("origin-rejected", { origin: request.headers.get("origin") });
      return new Response("Origin not allowed", { status: 403 });
    }

    const data: SocketData = {
      id: nextSocketId++,
      ip: clientIp(request, server),
      sessionId: null,
      role: null,
      invalidCount: 0,
    };
    if (server.upgrade(request, { data })) return;

    return new Response("Retrievr signaling server: WebSocket endpoint only", {
      status: 400,
    });
  },

  websocket: {
    maxPayloadLength: MAX_MESSAGE_BYTES,
    // Clients ping every ~20s; this only reaps sockets that went silent.
    idleTimeout: 120,
    sendPings: true,

    message(ws, raw) {
      if (!socketLimiter.tryConsume(String(ws.data.id))) {
        logWarn("socket-rate-limited", { socketId: ws.data.id });
        ws.close(1008, "Too many messages");
        return;
      }

      if (typeof raw !== "string") {
        sendError(ws, "INVALID_MESSAGE", "Binary frames are not supported.");
        return;
      }

      const message = parseClientMessage(raw);
      if (!message) {
        ws.data.invalidCount += 1;
        sendError(ws, "INVALID_MESSAGE", "Invalid message.");
        if (ws.data.invalidCount >= MAX_INVALID_MESSAGES) {
          ws.close(1008, "Too many invalid messages");
        }
        return;
      }

      switch (message.type) {
        case "ping": {
          send(ws, { type: "pong" });
          return;
        }

        case "create-session": {
          if (ws.data.sessionId !== null) {
            sendError(ws, "INVALID_MESSAGE", "Already in a session.");
            return;
          }
          if (!createLimiter.tryConsume(ws.data.ip)) {
            sendError(ws, "RATE_LIMITED", "Too many sessions created. Try again shortly.");
            return;
          }

          const result = sessions.create(ws);
          if (!result.ok) {
            sendError(ws, result.code, "The server is busy. Try again shortly.");
            return;
          }

          ws.data.sessionId = result.sessionId;
          ws.data.role = "host";
          logInfo("session-created", { active: sessions.size });
          send(ws, {
            type: "session-created",
            sessionId: result.sessionId,
            token: result.token,
          });
          return;
        }

        case "join-session": {
          if (ws.data.sessionId !== null) {
            sendError(ws, "INVALID_MESSAGE", "Already in a session.");
            return;
          }
          if (!joinLimiter.tryConsume(ws.data.ip)) {
            sendError(ws, "RATE_LIMITED", "Too many attempts. Try again shortly.");
            return;
          }

          const result = sessions.join(message.sessionId, ws);
          if (!result.ok) {
            sendError(
              ws,
              result.code,
              result.code === "SESSION_FULL"
                ? "This session already has two devices."
                : "Session not found or expired.",
            );
            return;
          }

          ws.data.sessionId = message.sessionId;
          ws.data.role = "guest";
          logInfo("session-joined", { active: sessions.size });
          send(ws, {
            type: "session-joined",
            role: "guest",
            token: result.token,
            peerOnline: result.peerOnline,
          });
          return;
        }

        case "rejoin-session": {
          if (ws.data.sessionId !== null) {
            sendError(ws, "INVALID_MESSAGE", "Already in a session.");
            return;
          }
          if (!rejoinLimiter.tryConsume(ws.data.ip)) {
            sendError(ws, "RATE_LIMITED", "Too many attempts. Try again shortly.");
            return;
          }

          const result = sessions.rejoin(
            message.sessionId,
            message.token,
            ws,
            message.needsNegotiation,
          );
          if (!result.ok) {
            sendError(
              ws,
              result.code,
              result.code === "INVALID_TOKEN"
                ? "Could not verify this device for the session."
                : "Session not found or expired.",
            );
            return;
          }

          ws.data.sessionId = message.sessionId;
          ws.data.role = result.role;
          logInfo("session-rejoined", { role: result.role });
          send(ws, {
            type: "session-rejoined",
            role: result.role,
            peerPresent: result.peerPresent,
            peerOnline: result.peerOnline,
          });
          return;
        }

        case "leave-session": {
          const { sessionId, role } = ws.data;
          if (sessionId === null || role === null) return;
          sessions.leave(sessionId, role, ws);
          ws.data.sessionId = null;
          ws.data.role = null;
          logInfo("session-left", { role, active: sessions.size });
          return;
        }

        case "signal": {
          const { sessionId, role } = ws.data;
          if (sessionId === null || role === null) {
            sendError(ws, "NOT_IN_SESSION", "Join or create a session before signaling.");
            return;
          }
          sessions.relay(sessionId, role, ws, message.payload);
          return;
        }
      }
    },

    close(ws, code) {
      socketLimiter.forget(String(ws.data.id));

      const { sessionId, role } = ws.data;
      if (sessionId === null || role === null) return;

      sessions.disconnect(sessionId, role, ws);
      logInfo("ws-disconnected", { role, code, active: sessions.size });
    },
  },
});

logInfo("server-started", { url: `ws://localhost:${server.port}` });
