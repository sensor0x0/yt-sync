import { SYNC_CONFIG } from './config.js';
import { computeMediaTimeAt } from './state.js';

export const DEADBAND_MS = SYNC_CONFIG.deadbandMs;
export const MAX_ADAPTIVE_DEADBAND_MS = SYNC_CONFIG.maxAdaptiveDeadbandMs;
export const HYSTERESIS_MS = SYNC_CONFIG.hysteresisMs;
export const PULSE_MAX_DRIFT_MS = SYNC_CONFIG.pulseMaxDriftMs;
export const SUSTAINED_DRIFT_MS = SYNC_CONFIG.sustainedDriftMs;
export const POST_BUFFER_SETTLE_MS = SYNC_CONFIG.postBufferSettleMs;
export const SEEK_COOLDOWN_MS = SYNC_CONFIG.seekCooldownMs;
export const NUDGE_COOLDOWN_MS = SYNC_CONFIG.nudgeCooldownMs;
export const HOST_HEARTBEAT_MS = SYNC_CONFIG.hostHeartbeatMs;
export const CMD_THROTTLE_MS = SYNC_CONFIG.cmdThrottleMs;

// Tight (<80ms) on steady links; widens smoothly up to 200ms when network jitter rises.
export function computeEffectiveDeadband(jitterMs = 0) {
  const j = Number.isFinite(jitterMs) && jitterMs > 0 ? jitterMs : 0;
  return Math.min(MAX_ADAPTIVE_DEADBAND_MS, DEADBAND_MS + Math.round(j * 1.5));
}

export function pickNudgeRate(availableRates, baseRate, behind) {
  const rates = Array.isArray(availableRates) && availableRates.length > 0 ? availableRates : [1];
  const candidates = rates.filter((r) => (behind ? r > baseRate : r < baseRate));
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Math.abs(a - baseRate) - Math.abs(b - baseRate));
  return candidates[0];
}

// 3-zone drift control: deadband (hold 1.0x), speed pulse (<=1500ms), or hard seek (>1500ms).
export function chooseCorrectionAction({
  driftMs,
  deadbandMs = DEADBAND_MS,
  hysteresisMs = HYSTERESIS_MS,
  pulseMaxDriftMs = PULSE_MAX_DRIFT_MS,
  availableRates = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2],
  baseRate = 1,
  isPulsing = false,
  nowMs = 0,
  pulseEndMs = 0,
  nudgeCooldownUntilMs = 0,
  seekCooldownUntilMs = 0
}) {
  const absDrift = Math.abs(driftMs);

  if (isPulsing) {
    if (absDrift <= hysteresisMs || nowMs >= pulseEndMs) {
      return { action: 'stop_pulse', rate: baseRate, durationMs: 0 };
    }
    if (absDrift > pulseMaxDriftMs && nowMs >= seekCooldownUntilMs) {
      return { action: 'seek', rate: baseRate, durationMs: 0 };
    }
    return { action: 'continue_pulse', rate: null, durationMs: 0 };
  }

  if (absDrift <= deadbandMs) {
    return { action: 'hold', rate: baseRate, durationMs: 0 };
  }

  if (absDrift <= pulseMaxDriftMs) {
    if (nowMs < nudgeCooldownUntilMs) {
      return { action: 'hold', rate: baseRate, durationMs: 0 };
    }
    // driftMs = localTime - targetTime. Negative drift means viewer is behind.
    const behind = driftMs < 0;
    const nudgeRate = pickNudgeRate(availableRates, baseRate, behind);
    if (!nudgeRate) {
      return nowMs >= seekCooldownUntilMs
        ? { action: 'seek', rate: baseRate, durationMs: 0 }
        : { action: 'hold', rate: baseRate, durationMs: 0 };
    }
    const rateDelta = Math.abs(nudgeRate - baseRate);
    const rawDuration = absDrift / rateDelta;
    const durationMs = Math.max(80, Math.min(2500, Math.round(rawDuration)));
    return { action: 'pulse', rate: nudgeRate, durationMs };
  }

  if (nowMs >= seekCooldownUntilMs) {
    return { action: 'seek', rate: baseRate, durationMs: 0 };
  }
  return { action: 'hold', rate: baseRate, durationMs: 0 };
}

export class SyncEngine {
  constructor({
    player,
    clock,
    nowFn = () => performance.now(),
    onHostHeartbeat = null,
    onNativeSeek = null,
    onHostTime = null
  }) {
    this.player = player;
    this.clock = clock;
    this.nowFn = nowFn;
    this.onHostHeartbeat = onHostHeartbeat;
    this.onNativeSeek = onNativeSeek;
    this.onHostTime = onHostTime;

    this.role = 'viewer'; // 'host' | 'viewer'
    this.canNativeSeek = false;
    this.timeline = null;
    this.loadedVideoId = null;

    // Tick-edge interpolation state
    this.lastRawTime = 0;
    this.lastTickMediaTime = 0;
    this.lastTickLocalMs = 0;
    this.hasTick = false;

    // Adaptive seek latency estimator (EMA)
    this.estimatedSeekLatencyMs = 200;
    this.pendingSeek = null;

    // Drift correction state
    this.activeRate = 1;
    this.isPulsing = false;
    this.pulseEndMs = 0;
    this.nudgeCooldownUntilMs = 0;
    this.seekCooldownUntilMs = 0;
    this.lastPlayCmdAtMs = 0;
    this.lastPauseCmdAtMs = 0;
    this.driftExceedStartMs = null;
    this.wasBuffering = false;
    this.postBufferCheckAtMs = 0;
    this.smoothedDriftMs = 0;
    this.syncState = 'Idle';
    this.lastTargetTime = 0;
    this.lastEstLocalTime = 0;

    // Host heartbeat tracking
    this.lastHeartbeatAtMs = 0;
    this.rafId = null;
  }

  setPermissions({ canNativeSeek = false } = {}) {
    this.canNativeSeek = Boolean(canNativeSeek);
  }

  _issuePlay(nowMs) {
    if (nowMs - this.lastPlayCmdAtMs < CMD_THROTTLE_MS) return false;
    this.lastPlayCmdAtMs = nowMs;
    this.player.play();
    return true;
  }

  _issuePause(nowMs) {
    if (nowMs - this.lastPauseCmdAtMs < CMD_THROTTLE_MS) return false;
    this.lastPauseCmdAtMs = nowMs;
    this.player.pause();
    return true;
  }

  setRole(role) {
    this.role = role;
    if (role === 'host') {
      this.isPulsing = false;
      this.activeRate = this.timeline?.playbackRate || 1;
      this.player.setPlaybackRate(this.activeRate);
      this.smoothedDriftMs = 0;
      this.driftExceedStartMs = null;
      this.syncState = this.timeline?.videoId ? 'Hosting' : 'Idle';
    }
  }

  applyTimeline(timeline, role = this.role) {
    this.role = role;
    const prev = this.timeline;
    this.timeline = timeline ? { ...timeline } : null;
    if (!this.timeline || !this.timeline.videoId) {
      if (this.loadedVideoId) {
        this.loadedVideoId = null;
        this.player.stop();
      }
      this.syncState = 'Idle';
      this.smoothedDriftMs = 0;
      this.driftExceedStartMs = null;
      this.isPulsing = false;
      return;
    }

    const nowMs = this.nowFn();
    const videoChanged = this.loadedVideoId !== this.timeline.videoId;
    if (videoChanged) {
      this.loadedVideoId = this.timeline.videoId;
      this.hasTick = false;
      this.isPulsing = false;
      this.pendingSeek = null;
      this.driftExceedStartMs = null;
      this.wasBuffering = false;
      this.postBufferCheckAtMs = 0;
      const startSec = this.role === 'host'
        ? this.timeline.mediaTime
        : computeMediaTimeAt(this.timeline, this.clock.hostNow(nowMs));

      this.player.loadVideo(this.timeline.videoId, startSec, this.timeline.playing);
      this.lastRawTime = startSec;
      this.lastTickMediaTime = startSec;
      this.lastTickLocalMs = nowMs;
      return;
    }

    if (!prev || prev.seq !== this.timeline.seq) {
      this.driftExceedStartMs = null;
      if (!this.timeline.playing) {
        this._endPulse();
        this._issuePause(nowMs);
        const frozen = Math.max(0, this.timeline.mediaTime || 0);
        if (Math.abs(this.player.getCurrentTime() - frozen) > 0.08) {
          this.player.seekTo(frozen);
          this.lastRawTime = frozen;
          this.lastTickMediaTime = frozen;
          this.lastTickLocalMs = nowMs;
        }
        this.syncState = 'Paused';
        this.smoothedDriftMs = 0;
      } else if (this.role === 'host') {
        // Host stays hands-off on play; only jump if an admin or SponsorBlock moved the timeline.
        const expected = computeMediaTimeAt(this.timeline, nowMs);
        if (Math.abs(this.player.getCurrentTime() - expected) > 0.4) {
          this.player.seekTo(expected);
          this.lastRawTime = expected;
          this.lastTickMediaTime = expected;
          this.lastTickLocalMs = nowMs;
        }
        const pState = this.player.getPlayerState();
        if (pState !== 1 && pState !== 3) {
          this._issuePlay(nowMs);
        }
      } else {
        const target = computeMediaTimeAt(this.timeline, this.clock.hostNow(nowMs));
        const baseRate = this.timeline.playbackRate || 1;
        if (Math.abs(this.player.getCurrentTime() - target) > 0.5) {
          const compensated = Math.max(0, target + (this.estimatedSeekLatencyMs / 1000) * baseRate);
          this.pendingSeek = { startedAtMs: nowMs };
          this.player.seekTo(compensated);
          this.lastRawTime = compensated;
          this.lastTickMediaTime = compensated;
          this.lastTickLocalMs = nowMs;
          this.seekCooldownUntilMs = nowMs + SEEK_COOLDOWN_MS;
        }
        const pState = this.player.getPlayerState();
        if (pState !== 1 && pState !== 3) {
          this._issuePlay(nowMs);
        }
      }
    }
  }

  _endPulse() {
    const baseRate = this.timeline?.playbackRate || 1;
    if (this.isPulsing || this.activeRate !== baseRate) {
      this.isPulsing = false;
      this.activeRate = baseRate;
      this.player.setPlaybackRate(baseRate);
    }
  }

  _samplePlayerTime(nowMs, playing) {
    const rawTime = this.player.getCurrentTime();
    const freshTick = Math.abs(rawTime - this.lastRawTime) > 0.0005;
    if (freshTick || !this.hasTick) {
      this.lastRawTime = rawTime;
      this.lastTickMediaTime = rawTime;
      this.lastTickLocalMs = nowMs;
      this.hasTick = true;

      if (this.pendingSeek && playing) {
        const settleMs = nowMs - this.pendingSeek.startedAtMs;
        if (settleMs >= 30 && settleMs <= 1500) {
          this.estimatedSeekLatencyMs = Math.max(
            50,
            Math.min(800, this.estimatedSeekLatencyMs * 0.7 + settleMs * 0.3)
          );
        }
        this.pendingSeek = null;
      }
    }

    const est = playing
      ? this.lastTickMediaTime + ((nowMs - this.lastTickLocalMs) / 1000) * this.activeRate
      : rawTime;
    return { rawTime, freshTick, estMediaTime: est };
  }

  tick(nowMs = this.nowFn()) {
    if (!this.timeline || !this.timeline.videoId) {
      this.syncState = 'Idle';
      return;
    }

    if (this.role === 'host') {
      this._tickHost(nowMs);
    } else {
      this._tickViewer(nowMs);
    }
  }

  _tickHost(nowMs) {
    const t = this.timeline;
    if (!t.playing) {
      const pState = this.player.getPlayerState();
      if (pState === 1) this._issuePause(nowMs);
      const cur = this.player.getCurrentTime();
      if (
        !this.player.isSuppressed(nowMs) &&
        Math.abs(cur - t.mediaTime) > 0.5 &&
        nowMs >= this.seekCooldownUntilMs
      ) {
        this.seekCooldownUntilMs = nowMs + 600;
        this.lastRawTime = cur;
        this.lastTickMediaTime = cur;
        this.lastTickLocalMs = nowMs;
        this.onNativeSeek?.(cur, nowMs);
        return;
      }
      this.lastTargetTime = t.mediaTime;
      this.lastEstLocalTime = cur;
      this.syncState = 'Paused';
      return;
    }

    const pState = this.player.getPlayerState();
    if (pState !== 1 && pState !== 3) {
      this._issuePlay(nowMs);
    }

    const expected = computeMediaTimeAt(t, nowMs);
    const { rawTime, freshTick, estMediaTime } = this._samplePlayerTime(nowMs, pState === 1);
    this.lastTargetTime = expected;
    this.lastEstLocalTime = estMediaTime;
    this.syncState = pState === 3 ? 'Buffering' : 'Hosting';

    // Detect native YouTube scrubbing bar drags by Host.
    if (freshTick && !this.player.isSuppressed(nowMs) && pState === 1) {
      if (Math.abs(rawTime - expected) > 1.2) {
        this.onNativeSeek?.(rawTime, nowMs);
        this.lastHeartbeatAtMs = nowMs;
        return;
      }
    }

    if (nowMs - this.lastHeartbeatAtMs >= HOST_HEARTBEAT_MS && pState === 1) {
      this.lastHeartbeatAtMs = nowMs;
      this.onHostHeartbeat?.(estMediaTime, nowMs);
    }

    if (pState === 1) {
      this.onHostTime?.(estMediaTime, nowMs);
    }
  }

  _tickViewer(nowMs) {
    const t = this.timeline;
    const hostNow = this.clock.hostNow(nowMs);
    const targetTime = computeMediaTimeAt(t, hostNow);
    this.lastTargetTime = targetTime;

    if (!t.playing) {
      this._endPulse();
      const pState = this.player.getPlayerState();
      if (pState === 1) this._issuePause(nowMs);
      const cur = this.player.getCurrentTime();
      this.lastEstLocalTime = cur;
      if (
        this.canNativeSeek &&
        !this.player.isSuppressed(nowMs) &&
        Math.abs(cur - t.mediaTime) > 0.5 &&
        nowMs >= this.seekCooldownUntilMs
      ) {
        this.seekCooldownUntilMs = nowMs + 600;
        this.lastRawTime = cur;
        this.lastTickMediaTime = cur;
        this.lastTickLocalMs = nowMs;
        this.onNativeSeek?.(cur, nowMs);
        return;
      }
      if (Math.abs(cur - t.mediaTime) > 0.08 && nowMs >= this.seekCooldownUntilMs) {
        this.player.seekTo(t.mediaTime);
        this.seekCooldownUntilMs = nowMs + 600;
      }
      this.smoothedDriftMs = 0;
      this.driftExceedStartMs = null;
      this.syncState = 'Paused';
      return;
    }

    const pState = this.player.getPlayerState();
    if (pState !== 1 && pState !== 3) {
      this._issuePlay(nowMs);
    }

    // Never seek while buffering; let YouTube finish loading and catch up once playing.
    if (pState === 3) {
      this.wasBuffering = true;
      this.driftExceedStartMs = null;
      this._endPulse();
      this.syncState = 'Buffering';
      this.lastEstLocalTime = this.player.getCurrentTime();
      return;
    }

    if (pState === 1 && this.wasBuffering) {
      this.wasBuffering = false;
      this.postBufferCheckAtMs = nowMs + POST_BUFFER_SETTLE_MS;
    }

    const prevTickMedia = this.lastTickMediaTime;
    const prevTickLocal = this.lastTickLocalMs;
    const hadTick = this.hasTick;
    const { rawTime, freshTick, estMediaTime } = this._samplePlayerTime(nowMs, pState === 1);
    this.lastEstLocalTime = estMediaTime;

    if (
      this.canNativeSeek &&
      hadTick &&
      freshTick &&
      !this.player.isSuppressed(nowMs) &&
      pState === 1 &&
      nowMs >= this.seekCooldownUntilMs
    ) {
      const expectedLocal = prevTickMedia + ((nowMs - prevTickLocal) / 1000) * this.activeRate;
      if (Math.abs(rawTime - expectedLocal) > 1.5) {
        this.seekCooldownUntilMs = nowMs + 800;
        this.onNativeSeek?.(rawTime, nowMs);
        return;
      }
    }

    const rawDriftMs = (estMediaTime - targetTime) * 1000;
    this.smoothedDriftMs = freshTick
      ? this.smoothedDriftMs * 0.4 + rawDriftMs * 0.6
      : this.smoothedDriftMs * 0.85 + rawDriftMs * 0.15;

    if (pState !== 1) return;

    const effectiveDeadband = computeEffectiveDeadband(this.clock.jitterMs);
    if (Math.abs(this.smoothedDriftMs) <= effectiveDeadband) {
      this.driftExceedStartMs = null;
    } else if (this.driftExceedStartMs == null) {
      this.driftExceedStartMs = nowMs;
    }

    // Client-side prediction: let playback run at 1.0x unless drift persists or a buffer just ended.
    const postBufferReady = this.postBufferCheckAtMs > 0 && nowMs >= this.postBufferCheckAtMs;
    const sustained = this.driftExceedStartMs != null && (nowMs - this.driftExceedStartMs) >= SUSTAINED_DRIFT_MS;
    if (!this.isPulsing && !postBufferReady && !sustained) {
      this.syncState = 'Locked';
      return;
    }
    if (postBufferReady) {
      this.postBufferCheckAtMs = 0;
    }

    const decision = chooseCorrectionAction({
      driftMs: this.smoothedDriftMs,
      deadbandMs: effectiveDeadband,
      availableRates: this.player.getAvailablePlaybackRates(),
      baseRate: t.playbackRate || 1,
      isPulsing: this.isPulsing,
      nowMs,
      pulseEndMs: this.pulseEndMs,
      nudgeCooldownUntilMs: this.nudgeCooldownUntilMs,
      seekCooldownUntilMs: this.seekCooldownUntilMs
    });

    if (decision.action === 'stop_pulse') {
      this._endPulse();
      this.driftExceedStartMs = null;
      this.nudgeCooldownUntilMs = nowMs + NUDGE_COOLDOWN_MS;
      this.syncState = 'Locked';
    } else if (decision.action === 'pulse') {
      this.isPulsing = true;
      this.activeRate = decision.rate;
      this.pulseEndMs = nowMs + decision.durationMs;
      this.player.setPlaybackRate(decision.rate);
      this.syncState = 'Nudging';
    } else if (decision.action === 'continue_pulse') {
      this.syncState = 'Nudging';
    } else if (decision.action === 'seek') {
      this._endPulse();
      this.driftExceedStartMs = null;
      const baseRate = t.playbackRate || 1;
      const compensated = Math.max(0, targetTime + (this.estimatedSeekLatencyMs / 1000) * baseRate);
      this.pendingSeek = { startedAtMs: nowMs };
      this.player.seekTo(compensated);
      this.lastRawTime = compensated;
      this.lastTickMediaTime = compensated;
      this.lastTickLocalMs = nowMs;
      this.smoothedDriftMs = 0;
      this.seekCooldownUntilMs = nowMs + SEEK_COOLDOWN_MS;
      this.syncState = 'Seeking';
    } else {
      this.syncState = 'Locked';
    }
  }

  forceResync() {
    if (!this.timeline || !this.timeline.videoId) return;
    const nowMs = this.nowFn();
    this._endPulse();
    this.driftExceedStartMs = null;
    this.postBufferCheckAtMs = 0;
    this.seekCooldownUntilMs = 0;
    this.nudgeCooldownUntilMs = 0;

    if (this.role === 'host') {
      const expected = computeMediaTimeAt(this.timeline, nowMs);
      this.player.seekTo(expected);
      if (this.timeline.playing) this.player.play();
      else this.player.pause();
      return;
    }

    const hostNow = this.clock.hostNow(nowMs);
    const target = computeMediaTimeAt(this.timeline, hostNow);
    const baseRate = this.timeline.playbackRate || 1;
    const compensated = this.timeline.playing
      ? Math.max(0, target + (this.estimatedSeekLatencyMs / 1000) * baseRate)
      : target;

    this.pendingSeek = this.timeline.playing ? { startedAtMs: nowMs } : null;
    this.player.seekTo(compensated);
    this.lastRawTime = compensated;
    this.lastTickMediaTime = compensated;
    this.lastTickLocalMs = nowMs;
    this.smoothedDriftMs = 0;
    this.seekCooldownUntilMs = nowMs + SEEK_COOLDOWN_MS;
    if (this.timeline.playing) this.player.play();
    else this.player.pause();
  }

  start() {
    if (this.rafId != null) return;
    const step = () => {
      this.tick(this.nowFn());
      this.rafId = requestAnimationFrame(step);
    };
    this.rafId = requestAnimationFrame(step);
  }

  stop() {
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  getTelemetry() {
    return {
      driftMs: this.smoothedDriftMs,
      syncState: this.syncState,
      targetTime: this.lastTargetTime,
      localTime: this.lastEstLocalTime,
      seekLatencyMs: this.estimatedSeekLatencyMs,
      activeRate: this.activeRate
    };
  }
}
