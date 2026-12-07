/**
 * Wraps a single `RTCPeerConnection` configured for STUN-only connectivity
 * (no TURN relay, so the project stays free - see blueprint-1.0.md section 21
 * for the trade-off this implies for peers behind restrictive NATs).
 *
 * One instance == one negotiation attempt. When a connection dies the owner
 * discards the instance and builds a new one rather than trying to repair it.
 */
import type { IceCandidateData, SdpDescription } from "../protocol";
import { logEvent } from "./diagnostics";

/**
 * Several free public STUN servers from different operators, so a single
 * unreachable server does not prevent candidate gathering.
 */
const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:global.stun.twilio.com:3478" },
];

export interface WebrtcConnectionCallbacks {
  onIceCandidate(candidate: IceCandidateData): void;
  onDataChannel(channel: RTCDataChannel): void;
  onConnectionStateChange(state: RTCPeerConnectionState): void;
}

/** Best-effort candidate type extraction (host/srflx/prflx/relay) for diagnostics only. */
function candidateType(candidate: string): string {
  const match = /typ (\w+)/.exec(candidate);
  return match?.[1] ?? "unknown";
}

export class WebrtcConnection {
  private readonly peer: RTCPeerConnection;
  private remoteDescriptionSet = false;
  private closed = false;
  /**
   * ICE candidates can arrive over signaling before `setRemoteDescription`
   * has completed (common when the other peer is a phone whose SDP answer
   * is slower than its candidate trickle). Calling `addIceCandidate` in
   * that window throws and silently loses the candidate, so they are
   * queued here and flushed once the remote description is in place.
   */
  private readonly pendingRemoteCandidates: IceCandidateData[] = [];

  private log(event: string, details: Record<string, unknown> = {}): void {
    logEvent("webrtc", event, details);
  }

  constructor(callbacks: WebrtcConnectionCallbacks) {
    this.peer = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.log("peerconnection-created");

    this.peer.addEventListener("icecandidate", (event) => {
      if (this.closed) return;
      if (!event.candidate) {
        this.log("ice-gathering-finished (null candidate)");
        return;
      }
      this.log("ice-candidate", {
        type: candidateType(event.candidate.candidate),
        protocol: event.candidate.protocol,
      });
      callbacks.onIceCandidate({
        candidate: event.candidate.candidate,
        sdpMid: event.candidate.sdpMid,
        sdpMLineIndex: event.candidate.sdpMLineIndex,
      });
    });

    this.peer.addEventListener("icegatheringstatechange", () => {
      this.log("ice-gathering-state", { state: this.peer.iceGatheringState });
    });

    this.peer.addEventListener("iceconnectionstatechange", () => {
      this.log("ice-connection-state", { state: this.peer.iceConnectionState });
    });

    this.peer.addEventListener("datachannel", (event) => {
      if (this.closed) return;
      this.log("datachannel-received");
      callbacks.onDataChannel(event.channel);
    });

    this.peer.addEventListener("connectionstatechange", () => {
      if (this.closed) return;
      this.log("connection-state", { state: this.peer.connectionState });
      callbacks.onConnectionStateChange(this.peer.connectionState);
    });
  }

  createDataChannel(label: string): RTCDataChannel {
    return this.peer.createDataChannel(label, { ordered: true });
  }

  async createOffer(): Promise<SdpDescription> {
    const offer = await this.peer.createOffer();
    await this.peer.setLocalDescription(offer);
    return { type: "offer", sdp: offer.sdp ?? "" };
  }

  async createAnswer(remoteOffer: SdpDescription): Promise<SdpDescription> {
    await this.peer.setRemoteDescription(remoteOffer);
    await this.drainPendingCandidates();
    const answer = await this.peer.createAnswer();
    await this.peer.setLocalDescription(answer);
    return { type: "answer", sdp: answer.sdp ?? "" };
  }

  async acceptAnswer(remoteAnswer: SdpDescription): Promise<void> {
    await this.peer.setRemoteDescription(remoteAnswer);
    await this.drainPendingCandidates();
  }

  async addRemoteIceCandidate(candidate: IceCandidateData): Promise<void> {
    if (this.closed) return;
    if (!this.remoteDescriptionSet) {
      this.pendingRemoteCandidates.push(candidate);
      this.log("ice-candidate-queued", {
        queued: this.pendingRemoteCandidates.length,
      });
      return;
    }
    await this.tryAddCandidate(candidate);
  }

  private async drainPendingCandidates(): Promise<void> {
    this.remoteDescriptionSet = true;
    const queued = this.pendingRemoteCandidates.splice(0);
    if (queued.length > 0) {
      this.log("ice-candidate-queue-drain", { count: queued.length });
    }
    for (const candidate of queued) {
      await this.tryAddCandidate(candidate);
    }
  }

  /**
   * A single bad or late candidate must never abort the whole negotiation:
   * other candidates can still produce a working path.
   */
  private async tryAddCandidate(candidate: IceCandidateData): Promise<void> {
    if (this.closed) return;
    try {
      await this.peer.addIceCandidate(candidate);
    } catch (error) {
      this.log("ice-candidate-rejected", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingRemoteCandidates.length = 0;
    try {
      this.peer.close();
    } catch {
      // Already closed.
    }
  }
}
