import { APP_ID, ICE_SERVERS, SYNC_CONFIG } from '../js/config.js';
import {
  ROOM_ALPHABET,
  generateRoomCode,
  normalizeRoomCode,
  getRoomCodeFromSearch,
  buildInviteUrl
} from '../js/roomCode.js';
import { ClockSync } from '../js/clock.js';
import {
  RoomState,
  computeMediaTimeAt,
  electNextHost,
  resolveHostConflict
} from '../js/state.js';
import { parseYouTubeInput } from '../js/youtube.js';
import {
  clearSponsorCache,
  sha256Prefix,
  fetchSponsorSegments,
  findActiveSegment
} from '../js/sponsorblock.js';
import {
  computeEffectiveDeadband,
  chooseCorrectionAction,
  SyncEngine,
  DEADBAND_MS,
  SUSTAINED_DRIFT_MS,
  POST_BUFFER_SETTLE_MS
} from '../js/syncEngine.js';

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

const assert = {
  ok(val, msg = 'Expected truthy value') {
    if (!val) throw new Error(msg);
  },
  equal(actual, expected, msg) {
    if (!Object.is(actual, expected)) {
      throw new Error(msg || `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  },
  deepEqual(actual, expected, msg) {
    if (!deepEqual(actual, expected)) {
      throw new Error(msg || `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  },
  match(str, regex, msg) {
    if (!regex.test(String(str))) {
      throw new Error(msg || `Expected ${JSON.stringify(str)} to match ${regex}`);
    }
  }
};

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// config.js
test('config: exports valid appId, Cloudflare STUN, and sync constants', () => {
  assert.ok(typeof APP_ID === 'string' && APP_ID.length > 0);
  assert.ok(ICE_SERVERS.some((s) => String(s.urls).includes('stun.cloudflare.com:3478')));
  assert.equal(SYNC_CONFIG.deadbandMs, DEADBAND_MS);
});

// roomCode.js
test('roomCode: generates valid XXXX-XXXX codes from unambiguous alphabet', () => {
  const code = generateRoomCode();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  for (const ch of code.replace('-', '')) {
    assert.ok(ROOM_ALPHABET.includes(ch), `Unexpected char ${ch}`);
    assert.ok(!'0O1I'.includes(ch), `Ambiguous char ${ch} should not appear`);
  }
});

test('roomCode: normalizeRoomCode handles case/whitespace/hyphens and rejects invalid', () => {
  assert.equal(normalizeRoomCode(' abcd efgh '), 'ABCD-EFGH');
  assert.equal(normalizeRoomCode('k9m2-p7xq'), 'K9M2-P7XQ');
  assert.equal(normalizeRoomCode('0000-1111'), null);
  assert.equal(normalizeRoomCode('ABC'), null);
  assert.equal(normalizeRoomCode(null), null);
});

test('roomCode: getRoomCodeFromSearch and buildInviteUrl round-trip', () => {
  const url = buildInviteUrl('https://user.github.io/yt-sync/?foo=bar#hash', 'k9m2p7xq');
  assert.equal(url, 'https://user.github.io/yt-sync/?room=K9M2-P7XQ');
  assert.equal(getRoomCodeFromSearch(new URL(url).search), 'K9M2-P7XQ');
  assert.equal(getRoomCodeFromSearch('?room=invalid'), null);
});

// clock.js
test('clock: min-RTT filter converges accurately despite queueing spikes and host processing delay', () => {
  let viewerNow = 1000;
  const trueOffset = 1250;
  const viewerClock = new ClockSync({ nowFn: () => viewerNow });
  const hostClock = new ClockSync({ nowFn: () => viewerNow + trueOffset });

  for (let i = 0; i < 16; i += 1) {
    const ping = viewerClock.createPing();
    const isSpike = i === 3 || i === 7 || i === 12;
    const forwardMs = isSpike ? 220 : 20;
    const reverseMs = 20;
    const hostWorkMs = 15;

    viewerNow += forwardMs;
    const t1 = viewerNow + trueOffset;
    viewerNow += hostWorkMs;
    const t2 = viewerNow + trueOffset;
    const pong = { id: ping.id, t0: ping.t0, t1, t2 };

    viewerNow += reverseMs;
    const res = viewerClock.handlePong(pong);
    if (!isSpike) {
      assert.ok(Math.abs(res.rtt - 40) < 0.001, `Host CPU work should be excluded from RTT, got ${res.rtt}`);
    }
    viewerNow += 100;
  }

  const tel = viewerClock.getTelemetry();
  assert.equal(tel.synced, true);
  assert.ok(Math.abs(tel.offsetMs - trueOffset) <= 2.0, `Expected offset ~${trueOffset}, got ${tel.offsetMs}`);
  assert.ok(Math.abs(tel.minRttMs - 40) < 0.001);

  const ping2 = viewerClock.createPing();
  const pong2 = hostClock.handlePing(ping2);
  assert.equal(pong2.id, ping2.id);
  assert.ok(pong2.t2 >= pong2.t1);

  viewerClock.reset();
  assert.equal(viewerClock.getTelemetry().synced, false);
  assert.equal(viewerClock.getTelemetry().offsetMs, 0);
});

// state.js
function makeRoom() {
  const state = new RoomState({ hostId: 'host', hostEpoch: 1, stateVersion: 1 });
  state.upsertParticipant({ peerId: 'host', name: 'Host', joinedAt: 100 });
  state.upsertParticipant({ peerId: 'viewerA', name: 'Alice', joinedAt: 200 });
  state.upsertParticipant({ peerId: 'viewerB', name: 'Bob', joinedAt: 300 });
  return state;
}

test('state: enforces permissions for Host, Room Admin, and Viewer across toggles', () => {
  const state = makeRoom();

  assert.equal(state.applyIntent('viewerA', { type: 'queue:add', videoId: 'dQw4w9WgXcQ' }, 1000).ok, false);
  assert.equal(state.applyIntent('viewerA', { type: 'playback:pause' }, 1000).ok, false);

  const addRes = state.applyIntent('host', { type: 'queue:add', id: 'q1', videoId: 'dQw4w9WgXcQ', title: 'Rick' }, 1000);
  assert.equal(addRes.ok, true);
  assert.equal(state.currentIndex, 0);
  assert.equal(state.timeline.playing, true);
  assert.equal(state.timeline.anchorHostMs, 1000);

  assert.equal(state.applyIntent('host', { type: 'settings:update', allowAllPause: true }, 1500).ok, true);
  const pauseRes = state.applyIntent('viewerA', { type: 'playback:pause' }, 2000);
  assert.equal(pauseRes.ok, true);
  assert.equal(state.timeline.playing, false);
  assert.ok(Math.abs(state.timeline.mediaTime - 1.0) < 0.001);

  assert.equal(state.applyIntent('viewerA', { type: 'playback:seek', mediaTime: 10 }, 2400).ok, false);
  assert.equal(state.applyIntent('viewerA', { type: 'queue:add', videoId: 'aaaaaaaaaaa' }, 2400).ok, false);

  assert.equal(state.applyIntent('viewerA', { type: 'playback:play' }, 2500).ok, true);
  assert.equal(state.timeline.playing, true);

  assert.equal(state.applyIntent('host', { type: 'settings:update', allowAllQueue: true }, 2600).ok, true);
  assert.equal(state.applyIntent('viewerA', { type: 'queue:add', id: 'q2', videoId: 'bbbbbbbbbbb' }, 2650).ok, true);
  assert.equal(state.queue.length, 2);

  assert.equal(state.applyIntent('host', { type: 'settings:update', allowAllQueue: false, allowAllPause: false }, 2700).ok, true);
  assert.equal(state.applyIntent('host', { type: 'admin:set', peerId: 'viewerB', isAdmin: true }, 2710).ok, true);
  assert.equal(state.applyIntent('viewerB', { type: 'playback:seek', mediaTime: 42 }, 2720).ok, true);
  assert.equal(state.timeline.mediaTime, 42);
  assert.equal(state.applyIntent('viewerB', { type: 'settings:update', allowAllPause: true }, 2730).ok, false);
});

test('state: queue move, remove active/before-active, clear, and auto-advance', () => {
  const state = makeRoom();
  state.applyIntent('host', {
    type: 'queue:addBatch',
    items: [
      { id: 'q1', videoId: 'v1111111111', title: 'One' },
      { id: 'q2', videoId: 'v2222222222', title: 'Two' },
      { id: 'q3', videoId: 'v3333333333', title: 'Three' }
    ]
  }, 1000);
  assert.equal(state.currentIndex, 0);

  state.applyIntent('host', { type: 'queue:move', id: 'q1', direction: 1 }, 1100);
  assert.deepEqual(state.queue.map((q) => q.id), ['q2', 'q1', 'q3']);
  assert.equal(state.currentIndex, 1);

  state.applyIntent('host', { type: 'queue:remove', id: 'q2' }, 1200);
  assert.deepEqual(state.queue.map((q) => q.id), ['q1', 'q3']);
  assert.equal(state.currentIndex, 0);

  state.applyIntent('host', { type: 'playback:ended' }, 1300);
  assert.equal(state.currentIndex, 1);
  assert.equal(state.timeline.videoId, 'v3333333333');

  state.applyIntent('host', { type: 'playback:ended' }, 2000);
  assert.equal(state.timeline.playing, false);

  state.applyIntent('host', { type: 'queue:clear' }, 2100);
  assert.equal(state.queue.length, 0);
  assert.equal(state.currentIndex, -1);
  assert.equal(state.timeline.videoId, null);
});

test('state: deterministic host election prefers Room Admin then oldest viewer, and rebases timeline clock', () => {
  const state = makeRoom();
  state.applyIntent('host', { type: 'admin:set', peerId: 'viewerB', isAdmin: true }, 500);
  assert.equal(electNextHost(state.participants, 'host'), 'viewerB');

  state.applyIntent('host', { type: 'admin:set', peerId: 'viewerB', isAdmin: false }, 510);
  assert.equal(electNextHost(state.participants, 'host'), 'viewerA');

  state.applyIntent('host', { type: 'queue:add', id: 'q1', videoId: 'dQw4w9WgXcQ' }, 4650);
  state.applyIntent('host', { type: 'playback:seek', mediaTime: 10 }, 5000);
  state.migrateHost('viewerA', 3000, 3000);
  assert.equal(state.hostId, 'viewerA');
  assert.equal(state.hostEpoch, 2);
  assert.ok(Math.abs(state.timeline.mediaTime - 11.0) < 0.001);
  assert.equal(state.timeline.anchorHostMs, 3000);

  assert.equal(resolveHostConflict({ hostEpoch: 2, hostId: 'z', participants: [] }, { hostEpoch: 1, hostId: 'a', participants: [] }), true);
});

// youtube.js
test('youtube: parseYouTubeInput extracts video and playlist IDs across URL formats', () => {
  assert.deepEqual(parseYouTubeInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), {
    videoId: 'dQw4w9WgXcQ',
    playlistId: null
  });
  assert.deepEqual(parseYouTubeInput('https://youtu.be/dQw4w9WgXcQ?t=42'), {
    videoId: 'dQw4w9WgXcQ',
    playlistId: null
  });
  assert.deepEqual(parseYouTubeInput('https://www.youtube.com/shorts/abcdefghijk'), {
    videoId: 'abcdefghijk',
    playlistId: null
  });
  assert.deepEqual(parseYouTubeInput('https://www.youtube.com/embed/abcdefghijk'), {
    videoId: 'abcdefghijk',
    playlistId: null
  });
  assert.deepEqual(parseYouTubeInput('https://www.youtube.com/playlist?list=PLbIZ6k-SE9SiarIg09JXUdK2kDX5_OB25'), {
    videoId: null,
    playlistId: 'PLbIZ6k-SE9SiarIg09JXUdK2kDX5_OB25'
  });
  assert.deepEqual(parseYouTubeInput('dQw4w9WgXcQ'), {
    videoId: 'dQw4w9WgXcQ',
    playlistId: null
  });
  assert.deepEqual(parseYouTubeInput('https://example.com/not-youtube'), {
    videoId: null,
    playlistId: null
  });
});

// syncEngine.js
test('syncEngine: adaptive deadband, computeMediaTimeAt, and 3-zone thresholds', () => {
  assert.equal(computeEffectiveDeadband(0), DEADBAND_MS);
  assert.equal(computeEffectiveDeadband(20), DEADBAND_MS + 30);
  assert.equal(computeEffectiveDeadband(500), 200);

  const tl = {
    videoId: 'dQw4w9WgXcQ',
    playing: true,
    mediaTime: 10,
    anchorHostMs: 2000,
    playbackRate: 1
  };
  assert.equal(computeMediaTimeAt(tl, 3500), 11.5);

  assert.equal(chooseCorrectionAction({ driftMs: DEADBAND_MS }).action, 'hold');
  assert.equal(chooseCorrectionAction({ driftMs: -50 }).action, 'hold');

  const pulse = chooseCorrectionAction({
    driftMs: -300,
    availableRates: [0.5, 0.75, 1, 1.25, 1.5],
    baseRate: 1,
    nowMs: 1000
  });
  assert.equal(pulse.action, 'pulse');
  assert.equal(pulse.rate, 1.25);
  assert.equal(pulse.durationMs, 1200);

  assert.equal(chooseCorrectionAction({
    driftMs: -25,
    isPulsing: true,
    nowMs: 1200,
    pulseEndMs: 1600
  }).action, 'stop_pulse');

  assert.equal(chooseCorrectionAction({
    driftMs: 2000,
    nowMs: 2000,
    seekCooldownUntilMs: 0
  }).action, 'seek');
});

test('syncEngine: client-side prediction ignores brief stutters and recovers after buffering', () => {
  let now = 5000;
  let playerTime = 10.0;
  let rate = 1;
  let playerState = 1;
  const seeks = [];

  const mockPlayer = {
    loadVideo() {},
    cueVideo() {},
    play() { playerState = 1; },
    pause() { playerState = 2; },
    seekTo(s) { seeks.push(s); playerTime = s; },
    setPlaybackRate(r) { rate = r; },
    getAvailablePlaybackRates() { return [0.5, 0.75, 1, 1.25, 1.5]; },
    getCurrentTime() { return playerTime; },
    getDuration() { return 120; },
    getPlayerState() { return playerState; },
    isSuppressed() { return false; },
    stop() {}
  };

  const clock = new ClockSync({ nowFn: () => now });
  clock.offsetMs = 0;

  const engine = new SyncEngine({
    player: mockPlayer,
    clock,
    nowFn: () => now
  });

  engine.applyTimeline({
    seq: 1,
    videoId: 'dQw4w9WgXcQ',
    playing: true,
    mediaTime: 10.3,
    anchorHostMs: 5000,
    playbackRate: 1
  }, 'viewer');

  // Initial brief drift stays untouched at 1.0x.
  engine.tick(now);
  assert.equal(rate, 1);
  assert.equal(engine.getTelemetry().syncState, 'Locked');

  // Sustained 300ms drift triggers gentle speed nudge.
  now += SUSTAINED_DRIFT_MS;
  playerTime += SUSTAINED_DRIFT_MS / 1000;
  engine.tick(now);
  assert.equal(rate, 1.25);
  assert.equal(engine.getTelemetry().syncState, 'Nudging');

  // While buffering (state 3), engine never seeks; once resumed and settled, it catches up cleanly.
  playerState = 3;
  now += 500;
  engine.tick(now);
  const seeksDuringBuffer = seeks.length;
  assert.equal(engine.getTelemetry().syncState, 'Buffering');
  assert.equal(rate, 1);

  playerState = 1;
  now += 200;
  engine.applyTimeline({
    seq: 2,
    videoId: 'dQw4w9WgXcQ',
    playing: true,
    mediaTime: 18.0,
    anchorHostMs: now,
    playbackRate: 1
  }, 'viewer');
  assert.ok(seeks.length > seeksDuringBuffer, 'Expected compensated seek on large timeline jump');
  assert.ok(seeks[seeks.length - 1] > 18.0);

  // Post-buffer recovery also catches up after settle delay without waiting full sustained window.
  playerState = 3;
  now += 3500;
  engine.tick(now);
  playerState = 1;
  playerTime = 16.0;
  now += 100;
  engine.tick(now);
  const beforeSettle = seeks.length;
  now += POST_BUFFER_SETTLE_MS;
  playerTime += POST_BUFFER_SETTLE_MS / 1000;
  engine.tick(now);
  assert.ok(seeks.length > beforeSettle, 'Expected post-buffer catch-up after settle');
});

// sponsorblock.js
test('sponsorblock: sha256Prefix, collision filtering, caching, and skip-once matching', async () => {
  clearSponsorCache();

  const prefix = await sha256Prefix('dQw4w9WgXcQ');
  assert.match(prefix, /^[0-9a-f]{4}$/);

  let fetchCalls = 0;
  const mockFetch = async (url) => {
    fetchCalls += 1;
    assert.ok(url.includes(`/api/skipSegments/${prefix}?`));
    return {
      ok: true,
      status: 200,
      async json() {
        return [
          { videoID: 'otherVideo1', segments: [{ UUID: 'bad', segment: [1, 10] }] },
          {
            videoID: 'dQw4w9WgXcQ',
            segments: [
              { UUID: 'seg-2', segment: [60, 75] },
              { UUID: 'seg-1', segment: [10, 25] },
              { UUID: 'tiny', segment: [30, 30.2] }
            ]
          }
        ];
      }
    };
  };

  const segs = await fetchSponsorSegments('dQw4w9WgXcQ', { fetchFn: mockFetch });
  assert.deepEqual(segs, [
    { uuid: 'seg-1', start: 10, end: 25 },
    { uuid: 'seg-2', start: 60, end: 75 }
  ]);

  // Cached hit should not call fetch again.
  const cached = await fetchSponsorSegments('dQw4w9WgXcQ', { fetchFn: mockFetch });
  assert.equal(fetchCalls, 1);
  assert.equal(cached.length, 2);

  // 404 and network errors fail safely to [].
  const empty404 = await fetchSponsorSegments('noSegments1', {
    fetchFn: async () => ({ ok: false, status: 404 })
  });
  assert.deepEqual(empty404, []);
  const emptyErr = await fetchSponsorSegments('errVideo111', {
    fetchFn: async () => { throw new Error('offline'); }
  });
  assert.deepEqual(emptyErr, []);

  // Skip-once matching respects skipped UUID set.
  const skipped = new Set();
  assert.equal(findActiveSegment(segs, 5, skipped), null);
  const hit = findActiveSegment(segs, 12, skipped);
  assert.equal(hit.uuid, 'seg-1');
  skipped.add(hit.uuid);
  assert.equal(findActiveSegment(segs, 15, skipped), null);

  // RoomState skipSponsors defaults false and is host-only.
  const state = makeRoom();
  assert.equal(state.settings.skipSponsors, false);
  assert.equal(state.applyIntent('viewerA', { type: 'settings:update', skipSponsors: true }, 1000).ok, false);
  assert.equal(state.applyIntent('host', { type: 'settings:update', skipSponsors: true }, 1000).ok, true);
  assert.equal(state.settings.skipSponsors, true);
});

export async function runAllTests() {
  let passed = 0;
  let failed = 0;
  const failures = [];
  const resultsEl = typeof document !== 'undefined' ? document.getElementById('test-results') : null;
  const summaryEl = typeof document !== 'undefined' ? document.getElementById('test-summary') : null;

  if (resultsEl) resultsEl.innerHTML = '';

  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      if (resultsEl) {
        const li = document.createElement('li');
        li.textContent = `PASS: ${t.name}`;
        resultsEl.appendChild(li);
      }
    } catch (err) {
      failed += 1;
      const msg = err?.stack || err?.message || String(err);
      failures.push({ name: t.name, error: msg });
      if (resultsEl) {
        const li = document.createElement('li');
        li.textContent = `FAIL: ${t.name} -> ${err?.message || err}`;
        resultsEl.appendChild(li);
      }
    }
  }

  const summary = `Total: ${tests.length}, Passed: ${passed}, Failed: ${failed}`;
  if (summaryEl) summaryEl.textContent = summary;
  const result = { total: tests.length, passed, failed, failures };
  if (typeof window !== 'undefined') {
    window.__TEST_RESULTS__ = result;
  }
  return result;
}

if (typeof document !== 'undefined') {
  runAllTests();
}
