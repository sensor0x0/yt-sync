// Shared config and sync tuning constants.

export const APP_ID = 'yt-sync-p2p-v1';

export const ICE_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' }
];

export const NAME_STORAGE_KEY = 'yt-sync-display-name';

// 32 chars (no 0/O/1/I) so random bytes map evenly without modulo bias.
export const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const SCHEDULE_LEAD_MS = 350;
export const SEEK_LEAD_MS = 250;
export const MAX_BATCH_ADD = 200;

export const CLOCK_CONFIG = {
  windowSize: 16,
  burstCount: 8,
  burstIntervalMs: 150,
  steadyIntervalMs: 1500,
  outlierFactor: 1.35,
  outlierMarginMs: 4
};

export const SYNC_CONFIG = {
  deadbandMs: 45,
  hysteresisMs: 20,
  pulseMaxDriftMs: 600,
  seekCooldownMs: 1000,
  nudgeCooldownMs: 600,
  hostHeartbeatMs: 2000,
  cmdThrottleMs: 700,
  bufferSafetyTimeoutMs: 10000,
  telemetryRenderMs: 200,
  telemetrySendMs: 2000
};
