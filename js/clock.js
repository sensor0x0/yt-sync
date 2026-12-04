import { CLOCK_CONFIG } from './config.js';

// Estimates hostTime ≈ localTime + offsetMs via min-RTT filtered ping/pong samples.
export class ClockSync {
  constructor({ nowFn = () => performance.now(), windowSize = CLOCK_CONFIG.windowSize } = {}) {
    this.nowFn = nowFn;
    this.windowSize = windowSize;
    this.seq = 0;
    this.pending = new Map();
    this.samples = [];
    this.samplesCount = 0;
    this.offsetMs = 0;
    this.lastRttMs = null;
    this.minRttMs = null;
    this.jitterMs = null;
    this.synced = false;
  }

  createPing() {
    this.seq += 1;
    const id = this.seq;
    const t0 = this.nowFn();
    this.pending.set(id, t0);
    // Keep pending map bounded if pings are dropped.
    if (this.pending.size > 64) {
      const oldestKey = this.pending.keys().next().value;
      this.pending.delete(oldestKey);
    }
    return { id, t0 };
  }

  // Record receive (t1) and send (t2) so viewer can subtract host processing time.
  handlePing(msg) {
    const t1 = this.nowFn();
    return {
      id: msg.id,
      t0: msg.t0,
      t1,
      t2: this.nowFn()
    };
  }

  handlePong(msg) {
    const t3 = this.nowFn();
    if (!msg || typeof msg.t0 !== 'number' || typeof msg.t1 !== 'number' || typeof msg.t2 !== 'number') {
      return null;
    }

    // Reject unsolicited or duplicate pongs so only our active pings update the offset.
    if (!this.pending.delete(msg.id)) {
      return null;
    }

    const rtt = Math.max(0, (t3 - msg.t0) - (msg.t2 - msg.t1));
    const offset = ((msg.t1 - msg.t0) + (msg.t2 - t3)) / 2;

    this.samples.push({ rtt, offset, t3 });
    if (this.samples.length > this.windowSize) {
      this.samples.shift();
    }
    this.samplesCount += 1;
    this.lastRttMs = rtt;

    let minRtt = Infinity;
    for (const s of this.samples) {
      if (s.rtt < minRtt) minRtt = s.rtt;
    }
    this.minRttMs = minRtt;

    // Keep low-latency inliers and reject asymmetric queueing-delay spikes.
    const cutoff = minRtt * CLOCK_CONFIG.outlierFactor + CLOCK_CONFIG.outlierMarginMs;
    const inliers = this.samples
      .filter((s) => s.rtt <= cutoff)
      .sort((a, b) => a.rtt - b.rtt);

    const bestCount = Math.max(3, Math.ceil(this.samples.length * 0.25));
    const selected = (inliers.length > 0 ? inliers : [...this.samples].sort((a, b) => a.rtt - b.rtt))
      .slice(0, bestCount);

    let weightedSum = 0;
    let totalWeight = 0;
    for (const s of selected) {
      const w = 1 / (s.rtt + 1);
      weightedSum += s.offset * w;
      totalWeight += w;
    }
    const filteredOffset = totalWeight > 0 ? weightedSum / totalWeight : offset;

    if (this.samplesCount === 1) {
      this.offsetMs = filteredOffset;
    } else if (this.samplesCount <= 6) {
      this.offsetMs = this.offsetMs * 0.5 + filteredOffset * 0.5;
    } else {
      this.offsetMs = this.offsetMs * 0.75 + filteredOffset * 0.25;
    }

    let sqDiff = 0;
    for (const s of this.samples) {
      const d = s.rtt - minRtt;
      sqDiff += d * d;
    }
    this.jitterMs = Math.sqrt(sqDiff / this.samples.length);
    this.synced = true;

    return { rtt, offset, filteredOffset: this.offsetMs };
  }

  hostNow(localNow = this.nowFn()) {
    return localNow + this.offsetMs;
  }

  localForHost(hostMs) {
    return hostMs - this.offsetMs;
  }

  reset() {
    this.pending.clear();
    this.samples = [];
    this.samplesCount = 0;
    this.offsetMs = 0;
    this.lastRttMs = null;
    this.minRttMs = null;
    this.jitterMs = null;
    this.synced = false;
  }

  getTelemetry() {
    return {
      rttMs: this.lastRttMs,
      minRttMs: this.minRttMs,
      offsetMs: this.offsetMs,
      jitterMs: this.jitterMs,
      samplesCount: this.samplesCount,
      synced: this.synced
    };
  }
}
