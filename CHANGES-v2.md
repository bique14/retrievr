# v2 – reliability pass

## Deploy settings (all free tiers)

| Where | Setting | Value |
|---|---|---|
| Vercel (web) | `VITE_SIGNALING_URL` | `wss://<your-service>.onrender.com` (an `https://` URL also works) |
| Render (server) | `ALLOWED_ORIGINS` *(optional)* | `https://<your-app>.vercel.app` – stops other sites using your server |
| Render (server) | `MAX_SESSIONS` *(optional)* | default `5000` |

Re-deploy **both** sides: the signaling protocol changed (sessions now have a
secret token and `rejoin-session`), so an old client cannot talk to the new server.

## What changed

**Sessions survive drops** – the session now lives on the server, not in the
WebSocket. A dropped socket keeps the device's seat for 5 minutes and the device
re-attaches with a secret token (also saved in `sessionStorage`, so a reloaded or
OS-discarded tab resumes by itself). If only the WebSocket dropped, the transfer
link is untouched; if the WebRTC link died, the host builds a new one
automatically. Heartbeats (ping/pong) detect half-open sockets; returning to the
foreground checks the link immediately.

**Transfers** – receiver validates every size/chunk index, never commits a
half-written file (`abort()` + removes the placeholder), never overwrites
(`name (1).ext`), sanitizes file names, applies back-pressure (`flow-pause`),
and the sender waits for the receiver's confirmation before saying "done".
Either side can stop a transfer; one direction at a time (the other side gets a
clear "busy" message). The 60 s accept timeout is replaced by receiver
heartbeats, so choosing a destination folder can take as long as needed.

**Mobile UI** – safe-area insets, `dvh` layout, 16 px inputs (no iOS zoom),
44 px tap targets, wrapping toasts, pull-to-refresh disabled, "Leave session"
button, reconnect panel, Share / Copy link, `beforeunload` guard during transfers.

**QR / links** – QR now holds `https://<app>/?s=<id>`: any phone camera opens the
app and joins automatically. Pasting a bare ID or a full link both work.

**Free-hosting friendliness** – the page pings `/health` on load to wake a
sleeping Render instance, retries connecting for ~75 s, and shows
"Waking up the server…".

## Limits (unchanged by design)
- No TURN: some networks (VPN, strict Wi-Fi, some mobile carriers) cannot form a
  direct link; the app now says so clearly after ~2 minutes instead of hanging.
- Devices without `showDirectoryPicker` (iOS, most Android) buffer one file in
  RAM: max 1 GB per file (400 MB on iOS). Batch size cap stays 20 GB.
- No resume of a half-sent file (out of scope for this pass).
