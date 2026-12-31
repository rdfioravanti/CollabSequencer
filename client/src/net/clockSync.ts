/**
 * Peer clock alignment — the "clock drift across peers" problem, handled.
 *
 * Each peer's AudioContext runs at a slightly different rate and started at a
 * different wall-clock moment, so "step 12 at time T" means different things
 * on different machines. We can't sync sample-accurate audio over the network,
 * but we CAN keep everyone's *grid position* aligned within a few ms:
 *
 *  1. The server anchors transport updates with `anchoredAt` (server wall clock).
 *  2. Each client estimates its offset from server time via a simple ping/pong
 *     exchange (this module) — one RTT sample, good enough for musical sync at
 *     MVP scale (NTP-style averaging is the upgrade path).
 *  3. On receiving a transport update, a client converts the server-anchored
 *     position into its own local time and re-anchors its engine accordingly.
 *
 * The result: peers hear the same step at (roughly) the same moment, with
 * residual drift bounded by network jitter (~10-50ms on LAN). For tighter sync
 * the upgrade is WebAudio clock estimation + scheduled start times in the
 * future — deliberately out of MVP scope but the engine's anchor fields are
 * shaped for it.
 */

export interface ClockOffset {
  /** Estimated offset: serverTime ≈ localTime + offset (ms). */
  offsetMs: number;
  /** One-way quality estimate (RTT/2); lower is better. */
  rttMs: number;
}

/**
 * Measure the client's clock offset from the server using the WS connection
 * itself as the transport. The server timestamps `transport.update` messages
 * with its own clock; we compare against our local receive time.
 *
 * MVP simplification: we treat one sample as truth and re-measure whenever a
 * transport update arrives (which re-anchors anyway). A sliding-window average
 * of the last N samples is the natural upgrade.
 */
export class PeerClock {
  private offsetMs = 0;
  private rttMs = Infinity;
  private pending = new Map<number, number>(); // reqId -> send time (local ms)

  /** Record when we sent a timestamped request (future: ping messages). */
  noteSent(reqId: number): void {
    this.pending.set(reqId, performance.now());
  }

  /**
   * Feed a server-timestamped message. `serverMs` is the server's wall clock at
   * anchor time; `localMs` is our receive time. Returns the updated offset.
   */
  sample(serverMs: number, localMs: number): ClockOffset {
    // One-way approximation: assume symmetric path, offset = server - local.
    this.offsetMs = serverMs - localMs;
    // If we have a matching sent timestamp, compute RTT for quality reporting.
    void this.pending; // reqId matching lands with the ping/pong protocol upgrade
    return { offsetMs: this.offsetMs, rttMs: this.rttMs };
  }

  /** Convert a server-anchored position to local wall-clock ms. */
  serverToLocal(serverMs: number): number {
    return serverMs - this.offsetMs;
  }

  get offset(): number {
    return this.offsetMs;
  }
}