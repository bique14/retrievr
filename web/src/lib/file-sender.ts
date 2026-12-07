/**
 * Sends a batch of one or more files over an already-open `RTCDataChannel`,
 * chunked and flow-controlled so the DataChannel's internal send buffer
 * never grows unbounded (blueprint-1.0.md section 12). A single file is
 * simply a batch of one, so this is the only send path in the app.
 *
 * The receiver only agrees to the transfer once, for the whole batch
 * (`batch-accept`/`batch-decline`), because `showDirectoryPicker()` on the
 * other end can only be triggered by a user gesture - individual files
 * within an accepted batch stream straight through with no further
 * gating.
 *
 * One message listener stays attached for the whole send, so the receiver
 * can stop the transfer at any moment (cancel, disk full), ask the sender to
 * slow down, or confirm that everything was written.
 */
import { readFileInChunks } from "./file-chunk-reader";
import {
  CHUNK_SIZE,
  HIGH_WATER_MARK,
  LOW_WATER_MARK,
  MAX_FILES_PER_BATCH,
  encodeChunkFrame,
  expectedChunkCount,
  parseControlMessage,
  type DeclineReason,
  type TransferControlMessage,
} from "./transfer-protocol";

export interface BatchSendItem {
  file: File;
  /** Path relative to the transfer root; equal to `file.name` outside of folder transfers. */
  relativePath: string;
}

export interface FileSendProgress {
  bytesSent: number;
  totalBytes: number;
}

export interface BatchSendCallbacks {
  onBatchPreparing?(info: { fileCount: number; totalBytes: number }): void;
  onBatchOfferSent?(info: { fileCount: number; totalBytes: number }): void;
  onFileStart(item: BatchSendItem, fileIndex: number, fileCount: number): void;
  onFileProgress(progress: FileSendProgress): void;
  onFileComplete(
    item: BatchSendItem,
    fileIndex: number,
    fileCount: number,
  ): void;
}

export interface TransferRuntimeControls {
  isPaused(): boolean;
  isCancelled(): boolean;
}

/** Thrown when the receiver declines the transfer (or dismisses the destination picker). */
export class TransferDeclinedError extends Error {
  readonly reason: DeclineReason | undefined;

  constructor(reason?: DeclineReason) {
    super(
      reason === "busy"
        ? "The other device is busy sending files right now. Try again when it finishes."
        : reason === "too-large"
          ? "The other device cannot receive files this large. Try smaller files, or receive on a desktop browser."
          : "The other device declined the transfer.",
    );
    this.name = "TransferDeclinedError";
    this.reason = reason;
  }
}

/** Browser-only transfers this large are too fragile without resume/recovery. */
const DEFAULT_MAX_BATCH_BYTES = 20 * 1024 * 1024 * 1024;

function resolveMaxBatchBytes(): number {
  const rawBytes = import.meta.env.VITE_MAX_BATCH_BYTES;
  if (rawBytes) {
    const parsed = Number(rawBytes);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  const rawGigabytes = import.meta.env.VITE_MAX_BATCH_GB;
  if (rawGigabytes) {
    const parsed = Number(rawGigabytes);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed * 1024 * 1024 * 1024;
    }
  }

  return DEFAULT_MAX_BATCH_BYTES;
}

export const MAX_BATCH_BYTES = resolveMaxBatchBytes();

/** Receiver must show it is alive within this long after the offer... */
const FIRST_RESPONSE_TIMEOUT_MS = 45_000;
/** ...and, once seen, may stay silent for at most this long. */
const SILENCE_TIMEOUT_MS = 20_000;
/** Absolute cap on how long an offer may wait for a decision. */
const MAX_DECISION_WAIT_MS = 10 * 60_000;
/** How long to wait for the receiver to confirm the finished batch. */
const COMPLETION_ACK_TIMEOUT_MS = 120_000;

export class TransferTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(
      `Transfer is too large for the current browser-based flow. The limit is ${Math.round(maxBytes / (1024 * 1024 * 1024))} GB per batch.`,
    );
    this.name = "TransferTooLargeError";
  }
}

export class TransferTooManyFilesError extends Error {
  constructor() {
    super(
      `Too many files at once. The limit is ${MAX_FILES_PER_BATCH.toLocaleString()} files per transfer.`,
    );
    this.name = "TransferTooManyFilesError";
  }
}

export class TransferDecisionTimeoutError extends Error {
  constructor() {
    super(
      "The receiver did not respond in time. Ask them to keep this tab open and try again.",
    );
    this.name = "TransferDecisionTimeoutError";
  }
}

export class TransferCancelledError extends Error {
  constructor() {
    super("Transfer cancelled by sender.");
    this.name = "TransferCancelledError";
  }
}

/** Thrown when the DataChannel closes mid-transfer (peer disconnected, network drop). */
export class TransferConnectionLostError extends Error {
  constructor() {
    super("Connection to the other device was lost during the transfer.");
    this.name = "TransferConnectionLostError";
  }
}

/** Thrown when the receiving device stopped the transfer. */
export class TransferReceiverCancelledError extends Error {
  constructor(message: string) {
    super(message || "The other device stopped the transfer.");
    this.name = "TransferReceiverCancelledError";
  }
}

/** Thrown when a file cannot be read any more (moved, deleted, revoked). */
export class TransferFileReadError extends Error {
  constructor(fileName: string) {
    super(
      `Could not read "${fileName}". It may have been moved, deleted or changed while sending.`,
    );
    this.name = "TransferFileReadError";
  }
}

type Decision = { accepted: true } | { accepted: false; reason?: DeclineReason };

/** Everything the single long-lived message listener learns about the receiver. */
interface SendContext {
  channel: RTCDataChannel;
  controls: TransferRuntimeControls | undefined;
  decision: Decision | null;
  heardFromReceiver: boolean;
  lastSignOfLife: number;
  remotePaused: boolean;
  receiverCancelMessage: string | null;
  batchReceived: boolean;
  channelClosed: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** Throws if the transfer can no longer continue, whatever the reason. */
function assertActive(ctx: SendContext): void {
  if (ctx.controls?.isCancelled()) throw new TransferCancelledError();
  if (ctx.receiverCancelMessage !== null) {
    throw new TransferReceiverCancelledError(ctx.receiverCancelMessage);
  }
  if (ctx.channelClosed || ctx.channel.readyState !== "open") {
    throw new TransferConnectionLostError();
  }
}

function sendOrThrow(ctx: SendContext, data: string | Uint8Array<ArrayBuffer>): void {
  assertActive(ctx);
  try {
    if (typeof data === "string") ctx.channel.send(data);
    else ctx.channel.send(data);
  } catch {
    // `send()` throws when the channel is closing or its queue is full.
    throw new TransferConnectionLostError();
  }
}

function sendControl(ctx: SendContext, message: TransferControlMessage): void {
  sendOrThrow(ctx, JSON.stringify(message));
}

/** Best-effort notification; never throws. */
function tryNotifyReceiver(channel: RTCDataChannel, message: string): void {
  try {
    if (channel.readyState === "open") {
      channel.send(JSON.stringify({ type: "transfer-error", message }));
    }
  } catch {
    // The receiver will notice the lost connection on its own.
  }
}

/**
 * Waits until the channel's buffered amount has drained to `threshold`.
 *
 * Uses the `bufferedamountlow` event (so a throttled background tab still
 * wakes promptly) plus a short poll that notices cancellation and a dead
 * channel - on abrupt network loss (common on mobile) the close event can
 * be delayed by many seconds.
 */
async function waitForBufferedAmountBelow(
  ctx: SendContext,
  threshold: number,
): Promise<void> {
  const { channel } = ctx;
  while (channel.bufferedAmount > threshold) {
    assertActive(ctx);
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        window.clearTimeout(timer);
        channel.removeEventListener("bufferedamountlow", finish);
        resolve();
      };
      const timer = window.setTimeout(finish, 250);
      channel.bufferedAmountLowThreshold = threshold;
      channel.addEventListener("bufferedamountlow", finish);
    });
  }
  assertActive(ctx);
}

/** Honors the user's Pause button and the receiver's flow-control request. */
async function waitUntilMayContinue(ctx: SendContext): Promise<void> {
  for (;;) {
    assertActive(ctx);
    if (!ctx.remotePaused && !ctx.controls?.isPaused()) return;
    await sleep(100);
  }
}

async function waitForDecision(ctx: SendContext): Promise<Decision> {
  const startedAt = Date.now();
  ctx.lastSignOfLife = startedAt;
  for (;;) {
    assertActive(ctx);
    if (ctx.decision) return ctx.decision;

    const now = Date.now();
    const silenceLimit = ctx.heardFromReceiver
      ? SILENCE_TIMEOUT_MS
      : FIRST_RESPONSE_TIMEOUT_MS;
    if (
      now - ctx.lastSignOfLife > silenceLimit ||
      now - startedAt > MAX_DECISION_WAIT_MS
    ) {
      throw new TransferDecisionTimeoutError();
    }
    await sleep(100);
  }
}

async function waitForCompletionAck(ctx: SendContext): Promise<void> {
  const startedAt = Date.now();
  while (!ctx.batchReceived) {
    assertActive(ctx);
    // The receiver may be on a slow disk; after a generous wait assume
    // success rather than report a failure for files that did arrive.
    if (Date.now() - startedAt > COMPLETION_ACK_TIMEOUT_MS) return;
    await sleep(100);
  }
}

async function sendOneFile(
  item: BatchSendItem,
  ctx: SendContext,
  onProgress: (progress: FileSendProgress) => void,
): Promise<void> {
  const { file, relativePath } = item;
  const totalChunks = expectedChunkCount(file.size);

  sendControl(ctx, {
    type: "file-info",
    name: file.name,
    size: file.size,
    mimeType: file.type || "application/octet-stream",
    totalChunks,
    relativePath,
  });

  let bytesSent = 0;
  let chunkIndex = 0;

  try {
    for await (const payload of readFileInChunks(file, CHUNK_SIZE)) {
      await waitUntilMayContinue(ctx);

      if (ctx.channel.bufferedAmount > HIGH_WATER_MARK) {
        await waitForBufferedAmountBelow(ctx, LOW_WATER_MARK);
      }

      sendOrThrow(ctx, encodeChunkFrame(chunkIndex, payload));
      bytesSent += payload.length;
      chunkIndex += 1;
      onProgress({ bytesSent, totalBytes: file.size });
    }
  } catch (error) {
    // Reading can fail if the file vanishes or its permission is revoked.
    if (
      error instanceof DOMException &&
      (error.name === "NotFoundError" ||
        error.name === "NotReadableError" ||
        error.name === "SecurityError")
    ) {
      throw new TransferFileReadError(file.name);
    }
    throw error;
  }

  // A file edited while it was being sent would arrive corrupt.
  if (bytesSent !== file.size) throw new TransferFileReadError(file.name);

  sendControl(ctx, { type: "transfer-complete" });
}

/** Sends a batch of files/folder entries, waiting for the receiver's acceptance first. */
export async function sendFiles(
  items: BatchSendItem[],
  channel: RTCDataChannel,
  callbacks: BatchSendCallbacks,
  controls?: TransferRuntimeControls,
): Promise<void> {
  if (items.length === 0) throw new Error("No files selected.");
  if (items.length > MAX_FILES_PER_BATCH) throw new TransferTooManyFilesError();

  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0);
  const maxFileBytes = items.reduce(
    (largest, item) => Math.max(largest, item.file.size),
    0,
  );

  if (totalBytes > MAX_BATCH_BYTES) {
    throw new TransferTooLargeError(MAX_BATCH_BYTES);
  }

  const ctx: SendContext = {
    channel,
    controls,
    decision: null,
    heardFromReceiver: false,
    lastSignOfLife: Date.now(),
    remotePaused: false,
    receiverCancelMessage: null,
    batchReceived: false,
    channelClosed: false,
  };

  const handleMessage = (event: MessageEvent<string | ArrayBuffer>): void => {
    if (typeof event.data !== "string") return;
    const message = parseControlMessage(event.data);
    if (!message) return;

    ctx.lastSignOfLife = Date.now();
    switch (message.type) {
      case "batch-accept":
        ctx.decision = { accepted: true };
        return;
      case "batch-decline":
        ctx.decision = { accepted: false, reason: message.reason };
        return;
      case "batch-waiting":
        ctx.heardFromReceiver = true;
        return;
      case "flow-pause":
        ctx.remotePaused = true;
        return;
      case "flow-resume":
        ctx.remotePaused = false;
        return;
      case "receive-cancelled":
        ctx.receiverCancelMessage = message.message;
        return;
      case "batch-received":
        ctx.batchReceived = true;
        return;
      default:
        return;
    }
  };
  const handleClosed = (): void => {
    ctx.channelClosed = true;
  };
  channel.addEventListener("message", handleMessage);
  channel.addEventListener("close", handleClosed);
  channel.addEventListener("error", handleClosed);

  let batchInfoSent = false;
  try {
    assertActive(ctx);
    callbacks.onBatchPreparing?.({ fileCount: items.length, totalBytes });

    sendControl(ctx, {
      type: "batch-info",
      fileCount: items.length,
      totalBytes,
      maxFileBytes,
    });
    batchInfoSent = true;
    callbacks.onBatchOfferSent?.({ fileCount: items.length, totalBytes });

    const decision = await waitForDecision(ctx);
    if (!decision.accepted) throw new TransferDeclinedError(decision.reason);

    for (const [index, item] of items.entries()) {
      await waitUntilMayContinue(ctx);

      callbacks.onFileStart(item, index, items.length);
      await sendOneFile(item, ctx, callbacks.onFileProgress);
      callbacks.onFileComplete(item, index, items.length);
    }

    // Everything must actually leave the browser before we report success;
    // otherwise closing the tab right now would silently truncate the file.
    await waitForBufferedAmountBelow(ctx, 0);
    sendControl(ctx, { type: "batch-complete" });
    await waitForBufferedAmountBelow(ctx, 0);
    await waitForCompletionAck(ctx);
  } catch (error) {
    // Tell the receiver to clean up its offer/partial file, unless it was
    // the receiver (or the network) that ended things.
    if (
      batchInfoSent &&
      (error instanceof TransferCancelledError ||
        error instanceof TransferDecisionTimeoutError ||
        error instanceof TransferFileReadError)
    ) {
      tryNotifyReceiver(channel, error.message);
    }
    throw error;
  } finally {
    channel.removeEventListener("message", handleMessage);
    channel.removeEventListener("close", handleClosed);
    channel.removeEventListener("error", handleClosed);
  }
}
