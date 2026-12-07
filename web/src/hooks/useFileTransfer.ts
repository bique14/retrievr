/**
 * React binding that wires `sendFiles`/`FileReceiver` to a given
 * `RTCDataChannel`. Exposes send/receive progress for the file currently in
 * flight, a batch offer awaiting accept/decline, a running history of
 * completed transfers, and any transfer-level error so `App.tsx` can
 * render them.
 *
 * Only one direction runs at a time: while this device is sending, an
 * incoming offer is refused as "busy", and while it is receiving, sending is
 * blocked (see `isReceiveBusy` / `isSending`).
 */
import { useEffect, useRef, useState } from "react";
import {
  FileReceiver,
  type BatchOfferInfo,
  type FileReceiveProgress,
  type ReceivingFileInfo,
} from "../lib/file-receiver";
import {
  sendFiles,
  type BatchSendItem,
  type FileSendProgress,
  TransferCancelledError,
} from "../lib/file-sender";
import { logEvent } from "../lib/diagnostics";

export interface TransferHistoryEntry {
  id: string;
  direction: "sent" | "received";
  name: string;
  relativePath: string;
  size: number;
  status: "complete" | "failed";
}

interface SendingFileState {
  name: string;
  relativePath: string;
  fileIndex: number;
  fileCount: number;
  progress: FileSendProgress;
}

interface ReceivingFileState extends ReceivingFileInfo {
  progress: FileReceiveProgress;
}

export interface OutgoingOfferState {
  fileCount: number;
  totalBytes: number;
  stage: "preparing" | "waiting-for-accept";
}

export interface TransferTelemetry {
  bytesPerSecond: number;
  etaSeconds: number | null;
}

/** A short, human-readable result worth announcing (e.g. "Sent 3 files"). */
export interface TransferNotice {
  id: number;
  text: string;
}

interface OutgoingRuntimeControls {
  paused: boolean;
  cancelled: boolean;
}

/** Progress events can arrive hundreds of times a second; repaint at ~10 Hz. */
const PROGRESS_INTERVAL_MS = 100;

function toTelemetry(
  startedAt: number | null,
  bytesDone: number,
  totalBytes: number,
): TransferTelemetry | null {
  if (startedAt === null) return null;
  const elapsedSeconds = Math.max((Date.now() - startedAt) / 1000, 0.001);
  const bytesPerSecond = bytesDone / elapsedSeconds;
  const remainingBytes = Math.max(totalBytes - bytesDone, 0);
  const etaSeconds =
    bytesPerSecond > 0 ? remainingBytes / bytesPerSecond : null;
  return { bytesPerSecond, etaSeconds };
}

function describeFiles(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}

let nextHistoryId = 0;
let nextNoticeId = 0;

/**
 * @param dataChannel the open channel to the other device (or null)
 * @param sessionKey identifies the session; history is cleared when it changes
 */
export function useFileTransfer(
  dataChannel: RTCDataChannel | null,
  sessionKey: string | null,
) {
  const [sendingFile, setSendingFile] = useState<SendingFileState | null>(null);
  const [outgoingOffer, setOutgoingOffer] = useState<OutgoingOfferState | null>(
    null,
  );
  const [isSending, setIsSending] = useState(false);
  const [incomingOffer, setIncomingOffer] = useState<BatchOfferInfo | null>(
    null,
  );
  /** True from pressing Accept until the batch finishes or fails. */
  const [incomingAccepted, setIncomingAccepted] = useState(false);
  const [receivingFile, setReceivingFile] = useState<ReceivingFileState | null>(
    null,
  );
  const [isOutgoingPaused, setIsOutgoingPaused] = useState(false);
  const [isIncomingPaused, setIsIncomingPaused] = useState(false);
  const [sendingTelemetry, setSendingTelemetry] =
    useState<TransferTelemetry | null>(null);
  const [receivingTelemetry, setReceivingTelemetry] =
    useState<TransferTelemetry | null>(null);
  const [history, setHistory] = useState<TransferHistoryEntry[]>([]);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [transferNotice, setTransferNotice] = useState<TransferNotice | null>(
    null,
  );

  const receiverRef = useRef<FileReceiver | null>(null);
  const sendInProgressRef = useRef(false);
  const receiveActiveRef = useRef(false);
  const receivedCountRef = useRef(0);
  const outgoingControlsRef = useRef<OutgoingRuntimeControls>({
    paused: false,
    cancelled: false,
  });
  const sendingStartedAtRef = useRef<number | null>(null);
  const receivingStartedAtRef = useRef<number | null>(null);
  const lastSendPaintRef = useRef(0);
  const lastReceivePaintRef = useRef(0);

  function addHistoryEntry(entry: Omit<TransferHistoryEntry, "id">): void {
    nextHistoryId += 1;
    setHistory((previous) => [
      ...previous,
      { ...entry, id: String(nextHistoryId) },
    ]);
  }

  function announce(text: string): void {
    nextNoticeId += 1;
    setTransferNotice({ id: nextNoticeId, text });
  }

  // A different session means a different pair of devices: start a clean log.
  useEffect(() => {
    setHistory([]);
  }, [sessionKey]);

  useEffect(() => {
    if (!dataChannel) return;
    const channel = dataChannel;

    // Deliberately keep any transfer error: when a link drops mid-transfer
    // the rebuilt channel usually arrives within a second, and the person
    // still needs to learn why their transfer stopped.
    setIsIncomingPaused(false);

    function resetReceiveUi(): void {
      receiveActiveRef.current = false;
      setIncomingOffer(null);
      setIncomingAccepted(false);
      setReceivingFile(null);
      setReceivingTelemetry(null);
      setIsIncomingPaused(false);
      receivingStartedAtRef.current = null;
    }

    const receiver = new FileReceiver(channel, {
      onOffer: (offer) => {
        receiveActiveRef.current = true;
        setIncomingOffer(offer);
      },
      onOfferWithdrawn: () => {
        resetReceiveUi();
      },
      onFileStart: (info) => {
        receivingStartedAtRef.current = Date.now();
        lastReceivePaintRef.current = 0;
        setReceivingFile({
          ...info,
          progress: { bytesReceived: 0, totalBytes: info.size },
        });
        setReceivingTelemetry({ bytesPerSecond: 0, etaSeconds: null });
      },
      onProgress: (progress) => {
        const now = Date.now();
        const isLast = progress.bytesReceived >= progress.totalBytes;
        if (!isLast && now - lastReceivePaintRef.current < PROGRESS_INTERVAL_MS) {
          return;
        }
        lastReceivePaintRef.current = now;

        const telemetry = toTelemetry(
          receivingStartedAtRef.current,
          progress.bytesReceived,
          progress.totalBytes,
        );
        if (telemetry) setReceivingTelemetry(telemetry);

        setReceivingFile((current) =>
          current ? { ...current, progress } : current,
        );
      },
      onFileComplete: (info) => {
        receivedCountRef.current += 1;
        addHistoryEntry({
          direction: "received",
          name: info.name,
          relativePath: info.relativePath,
          size: info.size,
          status: "complete",
        });
        setReceivingFile(null);
        setReceivingTelemetry(null);
        receivingStartedAtRef.current = null;
      },
      onBatchComplete: () => {
        const count = receivedCountRef.current;
        receivedCountRef.current = 0;
        resetReceiveUi();
        announce(`Received ${describeFiles(count)}`);
      },
      onError: (message) => {
        receivedCountRef.current = 0;
        // Clear any in-progress receiver UI (offer/progress/telemetry) so a
        // sender-side cancel or error doesn't leave the receiver's panel
        // stuck showing a transfer that will never complete.
        resetReceiveUi();
        setTransferError(message);
      },
      onPauseChange: setIsIncomingPaused,
      isBusy: () => sendInProgressRef.current,
    });
    receiverRef.current = receiver;

    const handleChannelClosed = (): void => {
      if (receiveActiveRef.current) {
        setTransferError(
          "Connection lost while receiving. The unfinished file was discarded.",
        );
      }
      resetReceiveUi();
    };
    channel.addEventListener("close", handleChannelClosed);

    return () => {
      channel.removeEventListener("close", handleChannelClosed);
      // The link can be torn down without the channel's own close event
      // reaching us first; make sure an interrupted receive is reported.
      if (receiveActiveRef.current) {
        setTransferError(
          "Connection lost while receiving. The unfinished file was discarded.",
        );
      }
      receiver.dispose();
      receiverRef.current = null;
      resetReceiveUi();
    };
  }, [dataChannel]);

  async function send(items: BatchSendItem[]): Promise<void> {
    if (!dataChannel || items.length === 0) return;
    if (dataChannel.readyState !== "open") {
      setTransferError("Not connected to the other device right now.");
      return;
    }
    if (sendInProgressRef.current) {
      setTransferError(
        "The previous transfer is still finishing. Try again in a moment.",
      );
      return;
    }
    if (receiveActiveRef.current) {
      setTransferError(
        "Wait until the incoming transfer finishes before sending.",
      );
      return;
    }

    logEvent("send", "send-called", {
      itemCount: items.length,
      channelState: dataChannel.readyState,
    });
    sendInProgressRef.current = true;
    setIsSending(true);
    setTransferError(null);
    setSendingTelemetry(null);

    outgoingControlsRef.current = { paused: false, cancelled: false };
    setIsOutgoingPaused(false);

    const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0);
    setOutgoingOffer({
      fileCount: items.length,
      totalBytes,
      stage: "preparing",
    });

    // Yield one microtask so the UI can paint "Preparing transfer..." without
    // depending on requestAnimationFrame (which can be heavily throttled or
    // paused when the tab isn't foregrounded).
    await Promise.resolve();
    logEvent("send", "preparing-state-painted");

    try {
      await sendFiles(
        items,
        dataChannel,
        {
          onBatchPreparing: (info) => {
            logEvent("send", "batch-preparing", info);
            setOutgoingOffer({ ...info, stage: "preparing" });
          },
          onBatchOfferSent: (info) => {
            logEvent("send", "batch-offer-sent", info);
            setOutgoingOffer({ ...info, stage: "waiting-for-accept" });
          },
          onFileStart: (item, fileIndex, fileCount) => {
            if (fileIndex === 0) logEvent("send", "batch-accepted");
            setOutgoingOffer(null);
            sendingStartedAtRef.current = Date.now();
            lastSendPaintRef.current = 0;
            setSendingTelemetry({ bytesPerSecond: 0, etaSeconds: null });
            setSendingFile({
              name: item.file.name,
              relativePath: item.relativePath,
              fileIndex,
              fileCount,
              progress: { bytesSent: 0, totalBytes: item.file.size },
            });
          },
          onFileProgress: (progress) => {
            const now = Date.now();
            const isLast = progress.bytesSent >= progress.totalBytes;
            if (!isLast && now - lastSendPaintRef.current < PROGRESS_INTERVAL_MS) {
              return;
            }
            lastSendPaintRef.current = now;

            const telemetry = toTelemetry(
              sendingStartedAtRef.current,
              progress.bytesSent,
              progress.totalBytes,
            );
            if (telemetry) setSendingTelemetry(telemetry);

            setSendingFile((current) =>
              current ? { ...current, progress } : current,
            );
          },
          onFileComplete: (item) => {
            addHistoryEntry({
              direction: "sent",
              name: item.file.name,
              relativePath: item.relativePath,
              size: item.file.size,
              status: "complete",
            });
          },
        },
        {
          isPaused: () => outgoingControlsRef.current.paused,
          isCancelled: () => outgoingControlsRef.current.cancelled,
        },
      );
      announce(`Sent ${describeFiles(items.length)}`);
    } catch (error) {
      logEvent("send", "send-failed", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      // `sendFiles` already told the receiver when that was needed.
      if (error instanceof TransferCancelledError) {
        announce("Transfer cancelled");
      } else {
        setTransferError(
          error instanceof Error ? error.message : "Failed to send files.",
        );
      }
    } finally {
      outgoingControlsRef.current.cancelled = true;
      sendInProgressRef.current = false;
      setIsSending(false);
      setIsOutgoingPaused(false);
      setOutgoingOffer(null);
      setSendingFile(null);
      setSendingTelemetry(null);
      sendingStartedAtRef.current = null;
    }
  }

  /** Best-effort notification so the receiver's UI can mirror pause state. */
  function notifyPauseState(paused: boolean): void {
    if (dataChannel?.readyState !== "open") return;
    try {
      dataChannel.send(
        JSON.stringify({
          type: paused ? "transfer-paused" : "transfer-resumed",
        }),
      );
    } catch {
      // The channel may be closing mid-send; the receiver will find out
      // via the channel's own close handling instead.
    }
  }

  function pauseOutgoing(): void {
    if (!sendingFile) return;
    outgoingControlsRef.current.paused = true;
    setIsOutgoingPaused(true);
    notifyPauseState(true);
  }

  function resumeOutgoing(): void {
    outgoingControlsRef.current.paused = false;
    setIsOutgoingPaused(false);
    notifyPauseState(false);
  }

  function cancelOutgoing(): void {
    outgoingControlsRef.current.cancelled = true;
  }

  function clearTransferError(): void {
    setTransferError(null);
  }

  function acceptIncoming(): void {
    const receiver = receiverRef.current;
    if (!receiver) return;
    setIncomingOffer(null);
    setIncomingAccepted(true);
    // `accept()` must start inside this click handler (user gesture), so it
    // is called synchronously; only its outcome is awaited.
    void receiver.accept().then((outcome) => {
      if (outcome !== "accepted") {
        receiveActiveRef.current = false;
        setIncomingAccepted(false);
      }
    });
  }

  function declineIncoming(): void {
    receiverRef.current?.decline();
    receiveActiveRef.current = false;
    setIncomingOffer(null);
    setIncomingAccepted(false);
  }

  /** Stops a transfer that is being received. */
  function cancelIncoming(): void {
    receiverRef.current?.cancel();
  }

  return {
    send,
    isSending,
    sendingFile,
    outgoingOffer,
    isOutgoingPaused,
    isIncomingPaused,
    sendingTelemetry,
    receivingTelemetry,
    pauseOutgoing,
    resumeOutgoing,
    cancelOutgoing,
    clearTransferError,
    incomingOffer,
    isReceiveBusy:
      incomingOffer !== null || incomingAccepted || receivingFile !== null,
    acceptIncoming,
    declineIncoming,
    cancelIncoming,
    receivingFile,
    history,
    transferError,
    transferNotice,
  };
}
