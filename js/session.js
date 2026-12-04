import { CLOCK_CONFIG, SYNC_CONFIG } from './config.js';
import { buildInviteUrl } from './roomCode.js';
import { ClockSync } from './clock.js';
import {
  RoomState,
  electNextHost,
  resolveHostConflict,
  computeMediaTimeAt
} from './state.js';
import { RoomTransport } from './transport.js';
import { YouTubePlayerController } from './player.js';
import { parseYouTubeInput, fetchVideoMetadata, expandPlaylist } from './youtube.js';
import { fetchSponsorSegments, findActiveSegment } from './sponsorblock.js';
import { SyncEngine } from './syncEngine.js';

export class RoomSession {
  constructor({ roomCode, isCreator, displayName, ui, onLeave }) {
    this.roomCode = roomCode;
    this.isCreator = isCreator;
    this.displayName = displayName;
    this.ui = ui;
    this.onLeave = onLeave;

    this.joinedAt = Date.now();
    this.transport = new RoomTransport(roomCode);
    this.selfId = this.transport.selfId;

    this.state = new RoomState({
      hostId: isCreator ? this.selfId : null,
      hostEpoch: 1,
      stateVersion: 1
    });
    this.state.upsertParticipant({
      peerId: this.selfId,
      name: this.displayName,
      joinedAt: this.joinedAt,
      isAdmin: false
    });

    this.clock = new ClockSync();
    this.autoplayBlocked = false;
    this.destroyed = false;
    this._hasInitialState = isCreator;
    this._sponsorVideoId = null;
    this._sponsorLoadedForVideoId = null;
    this._sponsorSegments = [];
    this._skippedSegmentIds = new Set();
    this._sponsorFetchToken = 0;

    this._pingTimer = null;
    this._burstRemaining = 0;
    this._telemetryTimer = null;
    this._telemetrySendTimer = null;
    this._bufferSafetyTimer = null;
    this._hostDiscoveryTimer = null;
    this._onBeforeUnload = () => {
      this.transport.leave().catch(() => {});
    };

    this.player = new YouTubePlayerController('yt-player', {
      onUserPlay: (t) => this._handleUserPlay(t),
      onUserPause: (t) => this._handleUserPause(t),
      onBufferingChange: (isBuffering) => {
        this.submitIntent({ type: 'peer:buffer', bufferState: isBuffering ? 'buffering' : 'ready' });
      },
      onEnded: () => {
        if (this.isHost()) this.submitIntent({ type: 'playback:ended' });
      },
      onAutoplayBlocked: () => {
        if (this.state.timeline.playing) {
          this.autoplayBlocked = true;
          this._updateNoticeBanner();
        }
      },
      onTitleResolved: (videoId, title) => {
        const item = this.state.queue.find((q) => q.videoId === videoId && q.title === videoId);
        if (item && title && title !== videoId) {
          this.submitIntent({ type: 'queue:updateTitle', id: item.id, videoId, title });
        }
      }
    });

    this.engine = new SyncEngine({
      player: this.player,
      clock: this.clock,
      onHostHeartbeat: (mediaTime, hostNowMs) => {
        if (!this.isHost() || !this.state.timeline.videoId) return;
        this.state.timeline.mediaTime = mediaTime;
        this.state.timeline.anchorHostMs = hostNowMs;
        this.state.timeline.scheduledStartHostMs = null;
        this._broadcastTimeline();
      },
      onNativeSeek: (rawTime) => {
        if (this.state.canFullControl(this.selfId)) {
          this.submitIntent({ type: 'playback:seek', mediaTime: rawTime });
        }
      },
      onHostTime: (mediaTime) => this._checkSponsorSkip(mediaTime)
    });
  }

  isHost() {
    return this.state.isHost(this.selfId);
  }

  async start() {
    this._bindTransport();

    this.ui.showRoom(this.roomCode, {
      getInviteUrl: () => buildInviteUrl(window.location.href, this.roomCode),
      onLeave: () => this.onLeave(),
      onPrev: () => this.submitIntent({ type: 'playback:prev' }),
      onNext: () => this.submitIntent({ type: 'playback:next' }),
      onResync: () => {
        if (!this.isHost()) this._startClockBurst(6);
        this.engine.forceResync();
      },
      onSettingChange: (patch) => this.submitIntent({ type: 'settings:update', ...patch }),
      onClearQueue: () => this.submitIntent({ type: 'queue:clear' }),
      onAddUrl: (raw, clearInput) => this._handleAddUrl(raw, clearInput),
      onTelemetryShown: () => this._renderTelemetry()
    }, { showImmediately: this.isCreator });

    if (!this.isCreator) {
      this.ui.showConnecting(this.roomCode, () => this.onLeave());
      this._hostDiscoveryTimer = setTimeout(() => {
        if (!this.destroyed && !this._hasInitialState) {
          this.ui.setConnectingStatus('Still looking for host... Make sure the room code is correct and the host is online.');
        }
      }, 5000);
    }

    this._onStateUpdated();
    window.addEventListener('beforeunload', this._onBeforeUnload);
    await this.player.init();
    if (this.destroyed) return;
    this.engine.start();

    this._telemetryTimer = setInterval(() => this._renderTelemetry(), SYNC_CONFIG.telemetryRenderMs);
    this._telemetrySendTimer = setInterval(() => {
      if (!this.isHost() && this.state.hostId && this.transport.getPeerIds().includes(this.state.hostId)) {
        const cTel = this.clock.getTelemetry();
        const eTel = this.engine.getTelemetry();
        this.transport.sendTelemetry({ rttMs: cTel.rttMs, driftMs: eTel.driftMs }, this.state.hostId);
      }
    }, SYNC_CONFIG.telemetrySendMs);
  }

  async destroy() {
    this.destroyed = true;
    window.removeEventListener('beforeunload', this._onBeforeUnload);
    clearTimeout(this._pingTimer);
    clearTimeout(this._hostDiscoveryTimer);
    this._clearBufferSafetyTimer();
    clearInterval(this._telemetryTimer);
    clearInterval(this._telemetrySendTimer);
    this.engine.stop();
    this.player.destroy();
    await this.transport.leave();
  }

  _handleUserPlay(mediaTime) {
    this.autoplayBlocked = false;
    this._updateNoticeBanner();
    if (this.state.canPause(this.selfId)) {
      if (!this.state.timeline.playing) {
        this.submitIntent({ type: 'playback:play', mediaTime: this.isHost() ? mediaTime : undefined });
      }
    } else if (!this.state.timeline.playing) {
      this.engine.forceResync();
    }
  }

  _handleUserPause(mediaTime) {
    if (this.state.canPause(this.selfId)) {
      if (this.state.timeline.playing) {
        this.submitIntent({ type: 'playback:pause', mediaTime: this.isHost() ? mediaTime : undefined });
      }
    } else if (this.state.timeline.playing) {
      this.engine.forceResync();
    }
  }

  submitIntent(intent) {
    if (!this.state.hostId || this.destroyed) return;
    if (this.isHost()) {
      this._applyHostIntent(this.selfId, intent);
    } else {
      this.transport.sendIntent(intent, this.state.hostId);
    }
  }

  _applyHostIntent(senderId, intent) {
    const currentHostTime = this.state.timeline.playing
      ? computeMediaTimeAt(this.state.timeline, performance.now())
      : this.player.getCurrentTime();
    const res = this.state.applyIntent(senderId, intent, performance.now(), currentHostTime);
    if (!res.ok || res.changed === 'none') return;
    if (res.changed === 'timeline') this._broadcastTimeline();
    else this._broadcastState();

    if (this.state.timeline.pausedByBufferPeerId) this._scheduleBufferSafetyTimer();
    else this._clearBufferSafetyTimer();
    this._onStateUpdated();
  }

  _broadcastState(targetPeers) {
    this.transport.sendState(this.state.toJSON(), targetPeers);
  }

  _broadcastTimeline(targetPeers) {
    this.transport.sendTimeline(
      { hostEpoch: this.state.hostEpoch, timeline: this.state.timeline },
      targetPeers
    );
  }

  _clearBufferSafetyTimer() {
    clearTimeout(this._bufferSafetyTimer);
    this._bufferSafetyTimer = null;
  }

  _scheduleBufferSafetyTimer() {
    this._clearBufferSafetyTimer();
    if (!this.isHost() || !this.state.timeline.pausedByBufferPeerId) return;
    this._bufferSafetyTimer = setTimeout(() => {
      if (this.isHost() && this.state.timeline.pausedByBufferPeerId) {
        for (const p of this.state.participants) {
          p.bufferState = 'ready';
        }
        this.submitIntent({ type: 'playback:play' });
      }
    }, SYNC_CONFIG.bufferSafetyTimeoutMs);
  }

  _startClockBurst(count = CLOCK_CONFIG.burstCount) {
    this._burstRemaining = count;
    this._scheduleNextPing(0);
  }

  _scheduleNextPing(delayMs) {
    clearTimeout(this._pingTimer);
    if (this.isHost() || !this.state.hostId || this.destroyed) return;
    this._pingTimer = setTimeout(() => {
      if (this.isHost() || !this.state.hostId || this.destroyed) return;
      if (this.transport.getPeerIds().includes(this.state.hostId)) {
        this.transport.sendPing(this.clock.createPing(), this.state.hostId);
      }
      if (this._burstRemaining > 0) {
        this._burstRemaining -= 1;
        this._scheduleNextPing(CLOCK_CONFIG.burstIntervalMs);
      } else {
        this._scheduleNextPing(CLOCK_CONFIG.steadyIntervalMs);
      }
    }, delayMs);
  }

  _bindTransport() {
    this.transport.on('peerJoin', (peerId) => {
      if (!this._hasInitialState) {
        this.ui.setConnectingStatus('Connected to peer, syncing room...');
      }
      this.transport.sendHello(
        { name: this.displayName, joinedAt: this.joinedAt, isHost: this.isHost(), hostEpoch: this.state.hostEpoch },
        peerId
      );
      if (this.isHost()) {
        this._broadcastState(peerId);
      }
      this._renderTelemetry();
    });

    this.transport.on('peerLeave', (peerId) => this._handlePeerLeave(peerId));

    this.transport.on('hello', (data, peerId) => {
      if (!data) return;
      if (this.isHost()) {
        this.state.upsertParticipant({ peerId, name: data.name, joinedAt: data.joinedAt });
        this._broadcastState();
        this._onStateUpdated();
      } else if (!this.state.hostId && data.isHost) {
        this.state.hostId = peerId;
        this._startClockBurst();
      }
    });

    this.transport.on('state', (snapshot, peerId) => {
      if (!snapshot) return;
      if (this.isHost() && peerId !== this.selfId) {
        if (!resolveHostConflict(snapshot, this.state.toJSON())) {
          this._broadcastState(peerId);
          return;
        }
      }
      const hostChanged = this.state.hostId !== snapshot.hostId;
      this.state.applySnapshot(snapshot);
      if (!this._hasInitialState) {
        this._hasInitialState = true;
        clearTimeout(this._hostDiscoveryTimer);
        this.ui.revealRoom();
      }
      if (!this.isHost() && hostChanged) {
        this.clock.reset();
        this._startClockBurst();
      }
      this._onStateUpdated();
    });

    this.transport.on('timeline', (payload, peerId) => {
      if (!payload || !payload.timeline || this.isHost()) return;
      if (this.state.hostId && peerId !== this.state.hostId) return;
      if (typeof payload.hostEpoch === 'number' && payload.hostEpoch < this.state.hostEpoch) return;
      if (payload.hostEpoch === this.state.hostEpoch && payload.timeline.seq < this.state.timeline.seq) return;
      this.state.timeline = { ...payload.timeline };
      this.engine.applyTimeline(this.state.timeline, 'viewer');
      this._updateNoticeBanner();
      this.ui.renderControls(
        this.state.getPermissions(this.selfId),
        this.state.queue.length,
        Boolean(this.state.timeline.videoId)
      );
    });

    this.transport.on('intent', (intent, peerId) => {
      if (!this.isHost()) return;
      this._applyHostIntent(peerId, intent);
    });

    this.transport.on('ping', (msg, peerId) => {
      if (!this.isHost() || !msg) return;
      this.transport.sendPong(this.clock.handlePing(msg), peerId);
    });

    this.transport.on('pong', (msg, peerId) => {
      if (this.isHost() || peerId !== this.state.hostId) return;
      this.clock.handlePong(msg);
    });

    this.transport.on('telemetry', (msg, peerId) => {
      if (!this.isHost() || !msg) return;
      const p = this.state.getParticipant(peerId);
      if (p) {
        p.rttMs = typeof msg.rttMs === 'number' ? msg.rttMs : p.rttMs;
        p.driftMs = typeof msg.driftMs === 'number' ? msg.driftMs : p.driftMs;
        this._renderParticipants();
      }
    });
  }

  _handlePeerLeave(peerId) {
    if (peerId === this.state.hostId) {
      const nextHost = electNextHost(this.state.participants, peerId);
      if (nextHost) {
        const prevOffset = this.clock.offsetMs;
        this.state.migrateHost(nextHost, performance.now(), prevOffset);
        if (nextHost === this.selfId) {
          this.clock.reset();
          clearTimeout(this._pingTimer);
          this._broadcastState();
        } else {
          this.clock.reset();
          this._startClockBurst();
        }
        this._onStateUpdated();
      }
      return;
    }

    if (this.isHost()) {
      const wasBufferBlocker = this.state.timeline.pausedByBufferPeerId === peerId;
      this.state.removeParticipant(peerId);
      if (wasBufferBlocker && !this.state.participants.some((p) => p.bufferState === 'buffering')) {
        this.state.applyIntent(this.selfId, { type: 'playback:play' }, performance.now());
      }
      this._broadcastState();
      this._onStateUpdated();
    } else {
      this.state.removeParticipant(peerId);
      this._renderParticipants();
    }
  }

  async _handleAddUrl(raw, clearInput) {
    const parsed = parseYouTubeInput(raw);
    if (!parsed.videoId && !parsed.playlistId) {
      this.ui.setQueueStatus('Invalid YouTube video or playlist URL / ID.');
      return;
    }

    clearInput();
    this.ui.setQueueStatus('');

    if (parsed.playlistId && !parsed.videoId) {
      this.ui.setQueueStatus('Loading playlist...');
      try {
        const videoIds = await expandPlaylist(parsed.playlistId);
        const items = videoIds.map((vid) => ({
          id: `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          videoId: vid,
          title: vid
        }));
        this.submitIntent({ type: 'queue:addBatch', items });
        this.ui.setQueueStatus(`Added ${items.length} videos from playlist.`);
        setTimeout(() => {
          if (!this.destroyed) this.ui.setQueueStatus('');
        }, 3000);

        for (const it of items) {
          if (this.destroyed) break;
          const meta = await fetchVideoMetadata(it.videoId);
          if (!this.destroyed && meta.title && meta.title !== it.videoId) {
            this.submitIntent({ type: 'queue:updateTitle', id: it.id, videoId: it.videoId, title: meta.title });
          }
        }
      } catch (err) {
        this.ui.setQueueStatus(err?.message || 'Failed to expand playlist.');
      }
      return;
    }

    const vid = parsed.videoId;
    const itemId = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    this.submitIntent({ type: 'queue:add', id: itemId, videoId: vid, title: vid });
    fetchVideoMetadata(vid).then((meta) => {
      if (!this.destroyed && meta.title && meta.title !== vid) {
        this.submitIntent({ type: 'queue:updateTitle', id: itemId, videoId: vid, title: meta.title });
      }
    });
  }

  _updateNoticeBanner() {
    if (this.autoplayBlocked && this.state.timeline.playing) {
      this.ui.setNotice('Browser blocked unmuted autoplay. Click to resume & sync.', 'Resume & sync', () => {
        this.autoplayBlocked = false;
        this.ui.setNotice(null);
        this.engine.forceResync();
      });
      return;
    }
    if (this.state.timeline.pausedByBufferPeerId) {
      const p = this.state.getParticipant(this.state.timeline.pausedByBufferPeerId);
      const who = p ? p.name : 'a viewer';
      this.ui.setNotice(
        `Paused while waiting for ${who} to buffer...`,
        this.isHost() ? 'Resume now' : null,
        this.isHost() ? () => this.submitIntent({ type: 'playback:play' }) : null
      );
      return;
    }
    this.ui.setNotice(null);
  }

  _renderParticipants() {
    this.ui.renderParticipants(
      this.state.participants,
      this.state.hostId,
      this.selfId,
      (peerId, isAdmin) => this.submitIntent({ type: 'admin:set', peerId, isAdmin })
    );
  }

  _renderTelemetry() {
    const role = this.isHost()
      ? 'Host'
      : (this.state.isAdmin(this.selfId) ? 'Room Admin' : 'Viewer');
    this.ui.renderTelemetry({
      role,
      isHost: this.isHost(),
      clockTelemetry: this.clock.getTelemetry(),
      engineTelemetry: this.engine.getTelemetry(),
      hasVideo: Boolean(this.state.timeline.videoId),
      peerCount: this.state.participants.length
    });
  }

  _syncSponsorSegments() {
    const videoId = this.state.timeline.videoId;
    if (videoId !== this._sponsorVideoId) {
      this._sponsorVideoId = videoId;
      this._sponsorLoadedForVideoId = null;
      this._sponsorSegments = [];
      this._skippedSegmentIds.clear();
    }

    if (!this.isHost() || !this.state.settings.skipSponsors || !videoId) {
      this._sponsorFetchToken += 1;
      this._sponsorLoadedForVideoId = null;
      this._sponsorSegments = [];
      return;
    }

    if (this._sponsorLoadedForVideoId === videoId) return;
    this._sponsorLoadedForVideoId = videoId;
    const token = ++this._sponsorFetchToken;

    fetchSponsorSegments(videoId).then((segments) => {
      if (this.destroyed || token !== this._sponsorFetchToken || !this.state.settings.skipSponsors) return;
      this._sponsorSegments = segments;
    });
  }

  _checkSponsorSkip(mediaTime) {
    if (!this.isHost() || !this.state.settings.skipSponsors || this._sponsorSegments.length === 0) {
      return;
    }
    const seg = findActiveSegment(this._sponsorSegments, mediaTime, this._skippedSegmentIds);
    if (!seg) return;
    this._skippedSegmentIds.add(seg.uuid);
    this.submitIntent({ type: 'playback:seek', mediaTime: seg.end });
  }

  _onStateUpdated() {
    const perms = this.state.getPermissions(this.selfId);
    const hasVideo = Boolean(this.state.timeline.videoId);

    this.ui.setPlayerEmpty(!hasVideo);
    this.engine.setPermissions({ canNativeSeek: perms.canFullControl });
    this.engine.applyTimeline(this.state.timeline, this.isHost() ? 'host' : 'viewer');
    this._syncSponsorSegments();

    this._updateNoticeBanner();
    this.ui.renderControls(perms, this.state.queue.length, hasVideo);
    this.ui.renderSettings(this.isHost(), this.state.settings);
    this._renderParticipants();
    this.ui.renderQueue(this.state.queue, this.state.currentIndex, perms, {
      onSelect: (id) => this.submitIntent({ type: 'queue:select', id }),
      onMove: (id, direction) => this.submitIntent({ type: 'queue:move', id, direction }),
      onRemove: (id) => this.submitIntent({ type: 'queue:remove', id })
    });
    this._renderTelemetry();
  }
}
