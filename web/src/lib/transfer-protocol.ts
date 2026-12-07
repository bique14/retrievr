/**
 * Binary chunk framing and control-message types for the file transfer
 * protocol that runs entirely over the WebRTC DataChannel established in
 * `session-connection.ts`. The signaling server never sees any of this -
 * these types exist only between the two browsers.
 *
 * A transfer always covers a "batch" of one or more files (a single file
 * is simply a batch of one), which keeps the protocol and the receiving
 * code path uniform whether the user picks one file, several files, or an
 * entire folder:
 *
 *  1. Sender sends `batch-info` (file count + total size).
 *  2. Receiver surfaces an accept/decline prompt, sending `batch-waiting`
 *     heartbeats while the person decides (they may take a while to choose a
 *     destination folder). Accepting calls `showDirectoryPicker()` - this
 *     must happen inside the click handler, since Chrome only allows the File
 *     System Access API's pickers to be shown while handling a user
 *     gesture - then replies `batch-accept` (or `batch-decline`).
 *  3. Once accepted, the sender streams each file in turn: `file-info`,
 *     then binary chunk frames, then `transfer-complete`.
 *  4. After the last file's `transfer-complete`, the sender sends
 *     `batch-complete`, and the receiver confirms with `batch-received`.
 *
 * Either side can stop things: the sender with `transfer-error`, the
 * receiver with `receive-cancelled`. The receiver can also ask the sender to
 * hold off with `flow-pause` / `flow-resume` when its disk cannot keep up.
 *
 * Wire format:
 *  - Control messages are sent as JSON text frames.
 *  - Chunk payloads are sent as binary frames: a 4-byte little-endian chunk
 *    index followed by the raw chunk bytes. Using a binary frame (instead of
 *    base64-in-JSON) avoids ~33% size/CPU overhead for what is the vast
 *    majority of bytes transferred.
 *  - The DataChannel is ordered and reliable by default, so control and
 *    chunk frames always arrive in the order they were sent.
 */

/** Chrome's default SCTP association max-message-size (bytes per `send()` call). */
const MAX_MESSAGE_BYTES = 256 * 1024;

export const CHUNK_HEADER_BYTES = 4;

/** Chunk payload size, kept under `MAX_MESSAGE_BYTES` once the frame header
 * is added - sending a frame larger than the negotiated max-message-size
 * throws `Failed to execute 'send' on 'RTCDataChannel'`. */
export const CHUNK_SIZE = MAX_MESSAGE_BYTES - CHUNK_HEADER_BYTES;

/** Pause sending once this many buffered bytes are queued, to avoid
 * unbounded memory growth in the browser's DataChannel send buffer. */
export const HIGH_WATER_MARK = CHUNK_SIZE * 16;

/** Resume sending once the buffered amount drops back to this level. */
export const LOW_WATER_MARK = CHUNK_SIZE * 4;

/** Receiver asks the sender to pause when this many bytes await writing... */
export const RECEIVER_HIGH_WATER_MARK = 24 * 1024 * 1024;
/** ...and to continue once the backlog has drained to this level. */
export const RECEIVER_LOW_WATER_MARK = 6 * 1024 * 1024;

/** Sanity limits for values that come from the other (untrusted) device. */
export const MAX_FILES_PER_BATCH = 100_000;
const MAX_PATH_CHARS = 1024;
const MAX_PATH_DEPTH = 32;
const MAX_NAME_CHARS = 180;
const MAX_TEXT_CHARS = 500;

export type DeclineReason = "busy" | "too-large" | "unsupported";

export interface BatchInfoMessage {
  type: "batch-info";
  fileCount: number;
  totalBytes: number;
  /** Size of the biggest single file (matters for in-memory receivers). */
  maxFileBytes: number;
}

export interface BatchAcceptMessage {
  type: "batch-accept";
}

export interface BatchDeclineMessage {
  type: "batch-decline";
  reason?: DeclineReason;
}

/** Receiver is alive and still deciding; keeps the sender's timeout from firing. */
export interface BatchWaitingMessage {
  type: "batch-waiting";
}

export interface BatchCompleteMessage {
  type: "batch-complete";
}

/** Receiver finished writing every file of the batch. */
export interface BatchReceivedMessage {
  type: "batch-received";
}

export interface FileInfoMessage {
  type: "file-info";
  name: string;
  size: number;
  mimeType: string;
  totalChunks: number;
  /** Path relative to the transfer root, e.g. `"photos/beach.jpg"` for a
   * folder transfer; equal to `name` for a plain (non-folder) file. */
  relativePath: string;
}

export interface TransferCompleteMessage {
  type: "transfer-complete";
}

/** Sender -> receiver: the transfer was stopped. */
export interface TransferErrorMessage {
  type: "transfer-error";
  message: string;
}

/** Receiver -> sender: the receiver stopped (cancelled, disk full, ...). */
export interface ReceiveCancelledMessage {
  type: "receive-cancelled";
  message: string;
}

/** Sender paused/resumed streaming; lets the receiver mirror the paused state in its UI. */
export interface TransferPausedMessage {
  type: "transfer-paused";
}

export interface TransferResumedMessage {
  type: "transfer-resumed";
}

/** Receiver -> sender: slow down, the write backlog is too large. */
export interface FlowPauseMessage {
  type: "flow-pause";
}

export interface FlowResumeMessage {
  type: "flow-resume";
}

export type TransferControlMessage =
  | BatchInfoMessage
  | BatchAcceptMessage
  | BatchDeclineMessage
  | BatchWaitingMessage
  | BatchCompleteMessage
  | BatchReceivedMessage
  | FileInfoMessage
  | TransferCompleteMessage
  | TransferErrorMessage
  | ReceiveCancelledMessage
  | TransferPausedMessage
  | TransferResumedMessage
  | FlowPauseMessage
  | FlowResumeMessage;

/** Prepends a chunk index header to a payload, producing a single binary frame. */
export function encodeChunkFrame(
  chunkIndex: number,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(CHUNK_HEADER_BYTES + payload.length);
  new DataView(frame.buffer).setUint32(0, chunkIndex, true);
  frame.set(payload, CHUNK_HEADER_BYTES);
  return frame;
}

/**
 * Splits a received binary frame back into its chunk index and payload.
 * Returns `null` for frames too short to hold a header.
 */
export function decodeChunkFrame(frame: ArrayBuffer): {
  chunkIndex: number;
  payload: Uint8Array<ArrayBuffer>;
} | null {
  if (frame.byteLength < CHUNK_HEADER_BYTES) return null;
  const chunkIndex = new DataView(frame).getUint32(0, true);
  return { chunkIndex, payload: new Uint8Array(frame, CHUNK_HEADER_BYTES) };
}

/** Number of chunks `size` bytes are split into (an empty file still has one). */
export function expectedChunkCount(size: number): number {
  return Math.max(1, Math.ceil(size / CHUNK_SIZE));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCount(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

/**
 * Makes one path segment safe to create on Windows, macOS, Linux and Android:
 * strips characters those systems reject, bidi-spoofing characters, trailing
 * dots/spaces, reserved device names, and over-long names (keeping the
 * extension).
 */
export function sanitizeFileName(name: string): string {
  let safe = name.replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f<>:"/\\|?*\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    "_",
  );
  safe = safe.replace(/[. ]+$/, "");
  if (safe === "") safe = "_";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(safe)) {
    safe = `_${safe}`;
  }

  const characters = Array.from(safe);
  if (characters.length > MAX_NAME_CHARS) {
    const dot = safe.lastIndexOf(".");
    const extension =
      dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : "";
    const extensionLength = Array.from(extension).length;
    safe =
      characters.slice(0, MAX_NAME_CHARS - extensionLength).join("") +
      extension;
  }
  return safe;
}

/**
 * Splits a `relativePath` from an untrusted peer into safe path segments,
 * rejecting `.`/`..`/empty segments so a malicious peer can't use a crafted
 * path (e.g. `"../../etc/passwd"`) to escape the destination directory
 * chosen via `showDirectoryPicker()`, then sanitizes every segment.
 * Returns `null` if the path is unsafe.
 */
export function splitRelativePath(relativePath: string): string[] | null {
  if (relativePath.length === 0 || relativePath.length > MAX_PATH_CHARS) {
    return null;
  }
  const rawSegments = relativePath.split("/");
  if (rawSegments.length > MAX_PATH_DEPTH) return null;
  for (const segment of rawSegments) {
    if (segment === "" || segment === "." || segment === "..") return null;
  }
  return rawSegments.map(sanitizeFileName);
}

/** Validates untrusted JSON from the peer before treating it as a control message. */
export function parseControlMessage(
  raw: string,
): TransferControlMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(value)) return null;

  switch (value.type) {
    case "batch-info": {
      const { fileCount, totalBytes, maxFileBytes } = value;
      if (!isCount(fileCount, 1) || fileCount > MAX_FILES_PER_BATCH) return null;
      if (!isCount(totalBytes)) return null;
      // Older peers did not send this field; treat the batch as one blob.
      const largest = maxFileBytes === undefined ? totalBytes : maxFileBytes;
      if (!isCount(largest)) return null;
      return {
        type: "batch-info",
        fileCount,
        totalBytes,
        maxFileBytes: largest,
      };
    }
    case "batch-accept":
      return { type: "batch-accept" };
    case "batch-decline": {
      const reason = value.reason;
      return {
        type: "batch-decline",
        reason:
          reason === "busy" || reason === "too-large" || reason === "unsupported"
            ? reason
            : undefined,
      };
    }
    case "batch-waiting":
      return { type: "batch-waiting" };
    case "batch-complete":
      return { type: "batch-complete" };
    case "batch-received":
      return { type: "batch-received" };
    case "file-info": {
      const { name, size, mimeType, totalChunks, relativePath } = value;
      if (typeof name !== "string" || name.length > MAX_PATH_CHARS) return null;
      if (!isCount(size) || !isCount(totalChunks, 1)) return null;
      if (typeof mimeType !== "string" || mimeType.length > 255) return null;
      if (typeof relativePath !== "string") return null;
      return {
        type: "file-info",
        name,
        size,
        mimeType,
        totalChunks,
        relativePath,
      };
    }
    case "transfer-complete":
      return { type: "transfer-complete" };
    case "transfer-error":
      return typeof value.message === "string"
        ? {
            type: "transfer-error",
            message: value.message.slice(0, MAX_TEXT_CHARS),
          }
        : null;
    case "receive-cancelled":
      return typeof value.message === "string"
        ? {
            type: "receive-cancelled",
            message: value.message.slice(0, MAX_TEXT_CHARS),
          }
        : null;
    case "transfer-paused":
      return { type: "transfer-paused" };
    case "transfer-resumed":
      return { type: "transfer-resumed" };
    case "flow-pause":
      return { type: "flow-pause" };
    case "flow-resume":
      return { type: "flow-resume" };
    default:
      return null;
  }
}
