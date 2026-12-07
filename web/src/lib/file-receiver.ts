/**
 * Receives a batch of one or more files sent by `sendFiles` over an
 * `RTCDataChannel`, streaming each chunk straight to disk via the File
 * System Access API so the receiver never buffers a whole file in memory
 * either.
 *
 * Chrome only allows `showDirectoryPicker()` to be called while handling a
 * user gesture, so the picker can't be shown automatically the instant
 * `batch-info` arrives. Instead, the offer is surfaced via `onOffer` and
 * the caller must invoke `accept()` from a click handler; only then is the
 * picker shown and a `batch-accept` sent back so the sender starts
 * streaming files. Every file in the batch is then written under that one
 * chosen directory, recreating subfolders from each file's `relativePath`.
 *
 * Safety rules enforced here (the other device is untrusted input):
 *  - every announced size/chunk index is validated, so a buggy or hostile
 *    sender cannot write more than it announced or reorder data;
 *  - a transfer that fails never leaves a half-written file behind
 *    (`abort()`, not `close()`, so partial data is discarded);
 *  - files are never overwritten: an existing name gets a " (1)" suffix;
 *  - writes are serialized and the sender is asked to pause when the disk
 *    cannot keep up, so memory stays bounded.
 */
import {
  CHUNK_SIZE,
  RECEIVER_HIGH_WATER_MARK,
  RECEIVER_LOW_WATER_MARK,
  decodeChunkFrame,
  expectedChunkCount,
  parseControlMessage,
  splitRelativePath,
  type DeclineReason,
  type TransferControlMessage,
} from "./transfer-protocol";
import { logEvent } from "./diagnostics";

/**
 * Devices without `showDirectoryPicker` (iPhone/iPad and most Android
 * browsers) must hold each incoming file entirely in memory before
 * triggering a download, so any single file beyond this size is refused up
 * front rather than crashing the tab mid-transfer. iOS tabs are killed at a
 * much lower memory use than Android/desktop, hence the smaller limit.
 */
const MAX_FALLBACK_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_FALLBACK_FILE_BYTES_IOS = 400 * 1024 * 1024;

const WAITING_HEARTBEAT_MS = 5_000;
const DOWNLOAD_URL_LIFETIME_MS = 10 * 60_000;

function isIosDevice(): boolean {
  const { userAgent, maxTouchPoints } = navigator;
  return (
    /iPad|iPhone|iPod/.test(userAgent) ||
    // iPadOS reports itself as a Mac.
    (/Macintosh/.test(userAgent) && maxTouchPoints > 1)
  );
}

/** Largest single file this device can receive when it cannot stream to disk. */
export function getFallbackFileLimitBytes(): number {
  return isIosDevice() ? MAX_FALLBACK_FILE_BYTES_IOS : MAX_FALLBACK_FILE_BYTES;
}

/** Whether this browser can stream received files straight into a folder. */
export function canWriteToFolder(): boolean {
  return typeof window.showDirectoryPicker === "function";
}

function formatLimit(bytes: number): string {
  return bytes >= 1024 * 1024 * 1024
    ? `${(bytes / (1024 * 1024 * 1024)).toFixed(0)} GB`
    : `${Math.round(bytes / (1024 * 1024))} MB`;
}

/**
 * What `accept()` ended up doing: `accepted` (sender will start streaming),
 * `declined` (we told the sender no), `abandoned` (the sender went away while
 * the folder picker was open) or `ignored` (nothing to accept).
 */
export type AcceptOutcome = "accepted" | "declined" | "abandoned" | "ignored";

export interface FileReceiveProgress {
  bytesReceived: number;
  totalBytes: number;
}

export interface BatchOfferInfo {
  fileCount: number;
  totalBytes: number;
  maxFileBytes: number;
}

export interface ReceivingFileInfo {
  name: string;
  relativePath: string;
  size: number;
  fileIndex: number;
  fileCount: number;
}

export interface FileReceiverCallbacks {
  /** Called once a batch offer arrives; waits here until `accept()` or `decline()` is called. */
  onOffer(info: BatchOfferInfo): void;
  /** The pending offer disappeared without the user acting (sender cancelled). */
  onOfferWithdrawn(): void;
  /** Called once a given file within the (already-accepted) batch starts writing. */
  onFileStart(info: ReceivingFileInfo): void;
  onProgress(progress: FileReceiveProgress): void;
  onFileComplete(info: ReceivingFileInfo): void;
  onBatchComplete(): void;
  onError(message: string): void;
  /** Sender paused or resumed streaming mid-transfer. */
  onPauseChange?(paused: boolean): void;
  /** True while this device is itself sending (only one direction at a time). */
  isBusy(): boolean;
}

interface BatchState {
  fileCount: number;
  totalBytes: number;
  mode: "directory" | "download";
  directory: FileSystemDirectoryHandle | null;
  filesDone: number;
  /** Sum of the sizes announced by `file-info` so far. */
  bytesAnnounced: number;
}

interface FileState {
  info: ReceivingFileInfo;
  mimeType: string;
  totalChunks: number;
  expectedChunk: number;
  bytesReceived: number;
  /** Name used on disk / for the download (sanitized, de-duplicated). */
  fileName: string;
  parentDirectory: FileSystemDirectoryHandle | null;
  writable: FileSystemWritableFileStream | null;
  downloadChunks: ArrayBuffer[];
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function describeWriteError(error: unknown, fileName: string): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "QuotaExceededError":
        return `Not enough free space to save "${fileName}".`;
      case "NotAllowedError":
      case "SecurityError":
        return "Permission to write to the chosen folder was lost. Please try again and pick the folder again.";
      case "NoModificationAllowedError":
      case "InvalidStateError":
        return `"${fileName}" could not be written. It may be open in another program.`;
      case "NotFoundError":
        return "The chosen folder is no longer available. Please try again.";
    }
  }
  return error instanceof Error && error.message
    ? error.message
    : "Unknown transfer error.";
}

/** Splits `name.ext` into its stem and extension (extension includes the dot). */
function splitExtension(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || name.length - dot > 16) return { stem: name, extension: "" };
  return { stem: name.slice(0, dot), extension: name.slice(dot) };
}

/**
 * Picks a name that does not exist in `directory` yet: `photo.jpg`, then
 * `photo (1).jpg`, `photo (2).jpg`... so an existing file is never overwritten.
 */
async function pickUnusedFileName(
  directory: FileSystemDirectoryHandle,
  desiredName: string,
): Promise<string> {
  const { stem, extension } = splitExtension(desiredName);
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    const candidate =
      attempt === 0 ? desiredName : `${stem} (${attempt})${extension}`;
    try {
      await directory.getFileHandle(candidate);
      // It exists as a file: try the next suffix.
    } catch (error) {
      if (error instanceof DOMException) {
        if (error.name === "NotFoundError") return candidate;
        // A folder already uses this name; also unusable.
        if (error.name === "TypeMismatchError") continue;
      }
      throw error;
    }
  }
  throw new Error(`Could not find a free file name for "${desiredName}".`);
}

export class FileReceiver {
  private readonly channel: RTCDataChannel;
  private readonly callbacks: FileReceiverCallbacks;
  private pendingOffer: BatchOfferInfo | null = null;
  private acceptInFlight = false;
  private batch: BatchState | null = null;
  private file: FileState | null = null;
  private queue: Promise<void> = Promise.resolve();
  private queuedBytes = 0;
  private flowPaused = false;
  /** After a failure, stray in-flight frames are dropped until the next offer. */
  private discarding = false;
  private disposed = false;
  private waitingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(channel: RTCDataChannel, callbacks: FileReceiverCallbacks) {
    this.channel = channel;
    this.callbacks = callbacks;
    channel.binaryType = "arraybuffer";
    channel.addEventListener("message", this.handleMessageEvent);
  }

  /**
   * Shows the destination-folder picker and, once chosen, tells the sender
   * to start streaming. Must be called synchronously from a user gesture
   * (e.g. a button's onClick), or Chrome rejects `showDirectoryPicker()`.
   */
  async accept(): Promise<AcceptOutcome> {
    const offer = this.pendingOffer;
    if (!offer || this.acceptInFlight || this.disposed) return "ignored";
    this.acceptInFlight = true;
    logEvent("receive", "accept-clicked");

    try {
      let mode: BatchState["mode"] = "download";
      let directory: FileSystemDirectoryHandle | null = null;

      if (canWriteToFolder()) {
        try {
          directory = await window.showDirectoryPicker({ mode: "readwrite" });
          mode = "directory";
          logEvent("receive", "directory-picker-resolved");
        } catch (error) {
          if (isAbortError(error)) {
            // User dismissed the picker; same as an explicit decline.
            logEvent("receive", "directory-picker-dismissed");
            if (this.pendingOffer === offer) this.decline();
            return "declined";
          }
          // Picker blocked (expired gesture, embedded page...): downloading
          // still works, so do not fail the transfer.
          logEvent("receive", "directory-picker-failed", {
            errorName: error instanceof Error ? error.name : typeof error,
          });
        }
      }

      // The sender may have cancelled, or the connection dropped, while the
      // picker was open (it can stay open for minutes).
      if (
        this.pendingOffer !== offer ||
        this.disposed ||
        this.channel.readyState !== "open"
      ) {
        logEvent("receive", "accept-abandoned");
        return "abandoned";
      }

      if (mode === "download") {
        const limit = getFallbackFileLimitBytes();
        if (offer.maxFileBytes > limit) {
          this.clearOffer();
          this.sendControl({ type: "batch-decline", reason: "too-large" });
          this.callbacks.onError(
            `This device can only receive files up to ${formatLimit(limit)} each. Send smaller files, or receive on a desktop browser.`,
          );
          return "declined";
        }
      }

      this.clearOffer();
      this.discarding = false;
      this.batch = {
        fileCount: offer.fileCount,
        totalBytes: offer.totalBytes,
        mode,
        directory,
        filesDone: 0,
        bytesAnnounced: 0,
      };
      this.sendControl({ type: "batch-accept" });
      logEvent("receive", "batch-accept-sent", { mode });
      return "accepted";
    } finally {
      this.acceptInFlight = false;
    }
  }

  /** Rejects the pending batch offer and tells the sender to stop. */
  decline(reason?: DeclineReason): void {
    if (!this.pendingOffer) return;
    this.clearOffer();
    this.sendControl({ type: "batch-decline", reason });
  }

  /** Stops a transfer that is already running, telling the sender. */
  cancel(): void {
    if (!this.batch) return;
    void this.failBatch(
      "You stopped receiving.",
      "The other device stopped receiving.",
    );
  }

  /** Detaches from the channel and discards any in-progress file/batch state. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.channel.removeEventListener("message", this.handleMessageEvent);
    this.stopWaitingHeartbeat();
    this.pendingOffer = null;
    // Chain onto the write queue so an in-flight write finishes before the
    // writable is aborted; otherwise a mid-receive unmount (e.g. the data
    // channel being replaced) leaks an open FileSystemWritableFileStream.
    this.queue = this.queue.then(() => this.discardBatch()).catch(() => {});
  }

  // ─── Message plumbing ──────────────────────────────────────────────────

  private sendControl(message: TransferControlMessage): void {
    try {
      if (this.channel.readyState === "open") {
        this.channel.send(JSON.stringify(message));
      }
    } catch {
      // The connection is going away; the sender notices on its own.
    }
  }

  private readonly handleMessageEvent = (
    event: MessageEvent<string | ArrayBuffer>,
  ): void => {
    const data = event.data;
    if (typeof data !== "string" && !(data instanceof ArrayBuffer)) return;
    const size = typeof data === "string" ? 0 : data.byteLength;

    this.queuedBytes += size;
    this.updateFlowControl();

    // Chain onto the queue so writes are always processed strictly in
    // arrival order, even if disk I/O is slower than message delivery.
    this.queue = this.queue
      .then(() => this.handleMessage(data))
      .catch(async (error: unknown) => {
        logEvent("receive", "message-failed", {
          errorName: error instanceof Error ? error.name : typeof error,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        const fileName = this.file?.info.relativePath ?? "the file";
        try {
          await this.failBatch(
            describeWriteError(error, fileName),
            `The other device could not save "${fileName}".`,
          );
        } catch {
          // Nothing more can be done.
        }
      })
      .then(() => {
        this.queuedBytes -= size;
        this.updateFlowControl();
      });
  };

  /** Asks the sender to hold off while we have too much unwritten data. */
  private updateFlowControl(): void {
    if (!this.flowPaused && this.queuedBytes > RECEIVER_HIGH_WATER_MARK) {
      this.flowPaused = true;
      this.sendControl({ type: "flow-pause" });
    } else if (this.flowPaused && this.queuedBytes < RECEIVER_LOW_WATER_MARK) {
      this.flowPaused = false;
      this.sendControl({ type: "flow-resume" });
    }
  }

  private async handleMessage(data: string | ArrayBuffer): Promise<void> {
    if (this.disposed) return;
    if (typeof data === "string") {
      await this.handleControlMessage(data);
      return;
    }
    await this.handleChunk(data);
  }

  // ─── Offer bookkeeping ─────────────────────────────────────────────────

  private clearOffer(): void {
    this.pendingOffer = null;
    this.stopWaitingHeartbeat();
  }

  /** Tells the sender we are alive while the person decides (can take minutes). */
  private startWaitingHeartbeat(): void {
    this.stopWaitingHeartbeat();
    this.sendControl({ type: "batch-waiting" });
    this.waitingTimer = setInterval(() => {
      if (!this.pendingOffer && !this.acceptInFlight) {
        this.stopWaitingHeartbeat();
        return;
      }
      this.sendControl({ type: "batch-waiting" });
    }, WAITING_HEARTBEAT_MS);
  }

  private stopWaitingHeartbeat(): void {
    if (this.waitingTimer !== null) {
      clearInterval(this.waitingTimer);
      this.waitingTimer = null;
    }
  }

  // ─── Failure / cleanup ─────────────────────────────────────────────────

  /**
   * Stops everything, deletes the partial file, tells the sender why, and
   * reports to the UI. Frames still in flight are dropped until the next offer.
   */
  private async failBatch(
    userMessage: string,
    senderMessage: string = userMessage,
  ): Promise<void> {
    this.discarding = true;
    this.sendControl({ type: "receive-cancelled", message: senderMessage });
    const hadOffer = this.pendingOffer !== null;
    this.clearOffer();
    await this.discardBatch();
    this.callbacks.onPauseChange?.(false);
    if (hadOffer) this.callbacks.onOfferWithdrawn();
    this.callbacks.onError(userMessage);
  }

  /** Aborts the file being written (removing it) and forgets the batch. */
  private async discardBatch(): Promise<void> {
    const file = this.file;
    this.file = null;
    this.batch = null;

    if (file?.writable) {
      await file.writable.abort().catch(() => {
        // Already closed/aborted.
      });
      // `getFileHandle(create)` left an empty placeholder behind.
      await file.parentDirectory?.removeEntry(file.fileName).catch(() => {});
    }
  }

  // ─── Control messages ──────────────────────────────────────────────────

  private async handleControlMessage(raw: string): Promise<void> {
    const message = parseControlMessage(raw);
    if (!message) return; // ignore malformed frames rather than crashing the session

    switch (message.type) {
      case "batch-info": {
        logEvent("receive", "batch-info-received", {
          fileCount: message.fileCount,
          totalBytes: message.totalBytes,
        });
        this.discarding = false;

        // One direction at a time: refuse while we are sending ourselves, or
        // while we are still setting up another accepted transfer.
        if (this.callbacks.isBusy() || this.acceptInFlight) {
          this.sendControl({ type: "batch-decline", reason: "busy" });
          return;
        }

        // The sender abandoned an earlier offer/transfer without telling us:
        // start over with the new one instead of refusing forever.
        const hadOffer = this.pendingOffer !== null;
        if (this.batch) await this.discardBatch();
        if (hadOffer) this.callbacks.onOfferWithdrawn();

        this.pendingOffer = {
          fileCount: message.fileCount,
          totalBytes: message.totalBytes,
          maxFileBytes: message.maxFileBytes,
        };
        this.startWaitingHeartbeat();
        this.callbacks.onOffer(this.pendingOffer);
        return;
      }

      case "file-info":
        await this.handleFileInfo(message);
        return;

      case "transfer-complete":
        await this.handleTransferComplete();
        return;

      case "batch-complete": {
        if (this.discarding || !this.batch) return;
        const batch = this.batch;
        if (this.file || batch.filesDone !== batch.fileCount) {
          await this.failBatch(
            `Only ${batch.filesDone} of ${batch.fileCount} files arrived. Ask the sender to try again.`,
            "The other device did not receive every file.",
          );
          return;
        }
        this.batch = null;
        this.sendControl({ type: "batch-received" });
        this.callbacks.onPauseChange?.(false);
        this.callbacks.onBatchComplete();
        return;
      }

      case "transfer-error": {
        // The sender stopped (cancelled, timed out, or could not read a file).
        this.discarding = true;
        const hadOffer = this.pendingOffer !== null;
        this.clearOffer();
        await this.discardBatch();
        this.callbacks.onPauseChange?.(false);
        if (hadOffer) this.callbacks.onOfferWithdrawn();
        this.callbacks.onError(message.message);
        return;
      }

      case "transfer-paused":
        this.callbacks.onPauseChange?.(true);
        return;

      case "transfer-resumed":
        this.callbacks.onPauseChange?.(false);
        return;

      // Messages that only a sender consumes (see `sendFiles`).
      case "batch-accept":
      case "batch-decline":
      case "batch-waiting":
      case "batch-received":
      case "receive-cancelled":
      case "flow-pause":
      case "flow-resume":
        return;
    }
  }

  private async handleFileInfo(
    message: Extract<TransferControlMessage, { type: "file-info" }>,
  ): Promise<void> {
    if (this.discarding) return;
    const batch = this.batch;
    if (!batch) {
      await this.failBatch(
        "Received file data before the transfer was accepted.",
        "The transfer was not accepted yet.",
      );
      return;
    }
    if (this.file) {
      await this.failBatch(
        "The sender started a new file before finishing the last one.",
      );
      return;
    }
    if (batch.filesDone >= batch.fileCount) {
      await this.failBatch("The sender sent more files than announced.");
      return;
    }
    if (
      message.totalChunks !== expectedChunkCount(message.size) ||
      batch.bytesAnnounced + message.size > batch.totalBytes
    ) {
      await this.failBatch(
        "The file details from the sender were inconsistent. Ask the sender to try again.",
      );
      return;
    }

    const segments = splitRelativePath(message.relativePath);
    if (!segments) {
      await this.failBatch(
        `Refusing unsafe file path: "${message.relativePath}".`,
        "The other device refused an unsafe file path.",
      );
      return;
    }

    const info: ReceivingFileInfo = {
      name: message.name,
      relativePath: message.relativePath,
      size: message.size,
      fileIndex: batch.filesDone,
      fileCount: batch.fileCount,
    };
    const baseName = segments[segments.length - 1] ?? "file";
    const file: FileState = {
      info,
      mimeType: message.mimeType || "application/octet-stream",
      totalChunks: message.totalChunks,
      expectedChunk: 0,
      bytesReceived: 0,
      fileName: baseName,
      parentDirectory: null,
      writable: null,
      downloadChunks: [],
    };

    if (batch.mode === "download") {
      if (segments.length !== 1) {
        await this.failBatch(
          "This browser can only receive plain files right now. Folder transfers need a desktop browser.",
          "The other device cannot receive folders.",
        );
        return;
      }
      if (message.size > getFallbackFileLimitBytes()) {
        await this.failBatch(
          `"${message.relativePath}" is too large for this device to receive.`,
          "The file is too large for the other device.",
        );
        return;
      }
    } else {
      const root = batch.directory;
      if (!root) {
        await this.failBatch("The destination folder is no longer available.");
        return;
      }
      let directory = root;
      for (const segment of segments.slice(0, -1)) {
        directory = await directory.getDirectoryHandle(segment, { create: true });
      }
      file.fileName = await pickUnusedFileName(directory, baseName);
      const handle = await directory.getFileHandle(file.fileName, {
        create: true,
      });
      file.parentDirectory = directory;
      try {
        file.writable = await handle.createWritable();
      } catch (error) {
        // Do not leave an empty placeholder behind.
        await directory.removeEntry(file.fileName).catch(() => {});
        throw error;
      }
    }

    batch.bytesAnnounced += message.size;
    this.file = file;
    this.callbacks.onFileStart(info);
  }

  private async handleTransferComplete(): Promise<void> {
    if (this.discarding) return;
    const file = this.file;
    const batch = this.batch;
    if (!file || !batch) return;

    const expectedChunks = file.info.size === 0 ? 0 : file.totalChunks;
    if (
      file.bytesReceived !== file.info.size ||
      file.expectedChunk !== expectedChunks
    ) {
      // The channel is ordered+reliable, so a mismatch means sender-side
      // truncation or protocol corruption - never silently keep a partial file.
      logEvent("receive", "size-mismatch", {
        relativePath: file.info.relativePath,
        expected: file.info.size,
        received: file.bytesReceived,
      });
      await this.failBatch(
        `"${file.info.relativePath}" arrived incomplete (${file.bytesReceived} of ${file.info.size} bytes). Ask the sender to try again.`,
        "The file arrived incomplete.",
      );
      return;
    }

    if (file.writable) {
      const { writable } = file;
      await writable.close();
      file.writable = null; // committed: nothing left to clean up
    } else {
      this.downloadFile(file);
    }

    this.file = null;
    batch.filesDone += 1;
    this.callbacks.onFileComplete(file.info);
  }

  private async handleChunk(frameBuffer: ArrayBuffer): Promise<void> {
    if (this.discarding) return;
    const file = this.file;
    if (!file) return; // stray chunk before file-info or after completion

    const frame = decodeChunkFrame(frameBuffer);
    if (
      !frame ||
      frame.payload.length === 0 ||
      frame.payload.length > CHUNK_SIZE ||
      frame.chunkIndex !== file.expectedChunk ||
      file.expectedChunk >= file.totalChunks ||
      file.bytesReceived + frame.payload.length > file.info.size
    ) {
      await this.failBatch(
        `"${file.info.relativePath}" arrived corrupted. Ask the sender to try again.`,
        "The file arrived corrupted.",
      );
      return;
    }

    if (file.writable) {
      await file.writable.write(frame.payload);
    } else {
      file.downloadChunks.push(frame.payload.slice().buffer);
    }

    file.expectedChunk += 1;
    file.bytesReceived += frame.payload.length;
    this.callbacks.onProgress({
      bytesReceived: file.bytesReceived,
      totalBytes: file.info.size,
    });
  }

  /** Hands an in-memory file to the browser as a download (no folder access). */
  private downloadFile(file: FileState): void {
    const blob = new Blob(file.downloadChunks, { type: file.mimeType });
    file.downloadChunks = [];
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.fileName;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS);
  }
}
