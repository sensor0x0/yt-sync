import { SCHEDULE_LEAD_MS, SEEK_LEAD_MS, MAX_BATCH_ADD } from './config.js';

export { SCHEDULE_LEAD_MS, MAX_BATCH_ADD };

let queueItemSeq = 0;
function makeQueueItemId(prefix = 'q') {
  queueItemSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${queueItemSeq}`;
}

export function computeMediaTimeAt(timeline, hostNowMs) {
  if (!timeline || !timeline.videoId) return 0;
  if (!timeline.playing) return Math.max(0, timeline.mediaTime || 0);
  if (timeline.scheduledStartHostMs != null && hostNowMs < timeline.scheduledStartHostMs) {
    return Math.max(0, timeline.mediaTime || 0);
  }
  const elapsedSec = (hostNowMs - timeline.anchorHostMs) / 1000;
  const rate = timeline.playbackRate || 1;
  return Math.max(0, (timeline.mediaTime || 0) + elapsedSec * rate);
}

// Prefer earliest-joined Room Admin, then earliest-joined peer, then lexicographical peerId.
export function electNextHost(participantsList, excludedPeerId) {
  const candidates = (participantsList || []).filter((p) => p && p.peerId !== excludedPeerId);
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const adminDiff = (b.isAdmin ? 1 : 0) - (a.isAdmin ? 1 : 0);
    if (adminDiff !== 0) return adminDiff;
    const joinedDiff = (a.joinedAt ?? 0) - (b.joinedAt ?? 0);
    if (joinedDiff !== 0) return joinedDiff;
    return String(a.peerId).localeCompare(String(b.peerId));
  });

  return candidates[0].peerId;
}

// Tie-breaker if two peers briefly both believe they are host.
export function resolveHostConflict(incomingState, localState) {
  if (!incomingState) return false;
  if (!localState || !localState.hostId) return true;

  if (incomingState.hostEpoch !== localState.hostEpoch) {
    return incomingState.hostEpoch > localState.hostEpoch;
  }

  const inHost = (incomingState.participants || []).find((p) => p.peerId === incomingState.hostId);
  const locHost = (localState.participants || []).find((p) => p.peerId === localState.hostId);
  const inJoined = inHost ? inHost.joinedAt : Number.MAX_SAFE_INTEGER;
  const locJoined = locHost ? locHost.joinedAt : Number.MAX_SAFE_INTEGER;
  if (inJoined !== locJoined) {
    return inJoined < locJoined;
  }

  if (incomingState.hostId !== localState.hostId) {
    return String(incomingState.hostId).localeCompare(String(localState.hostId)) < 0;
  }

  return (incomingState.stateVersion || 0) > (localState.stateVersion || 0);
}

export class RoomState {
  constructor(initial = null) {
    this.hostId = initial?.hostId ?? null;
    this.hostEpoch = initial?.hostEpoch ?? 1;
    this.stateVersion = initial?.stateVersion ?? 0;
    this.settings = {
      allowAllQueue: Boolean(initial?.settings?.allowAllQueue),
      allowAllPause: Boolean(initial?.settings?.allowAllPause),
      pauseOnBuffer: Boolean(initial?.settings?.pauseOnBuffer),
      skipSponsors: Boolean(initial?.settings?.skipSponsors)
    };
    this.participants = (initial?.participants || []).map((p) => ({ ...p }));
    this.queue = (initial?.queue || []).map((q) => ({ ...q }));
    this.currentIndex = typeof initial?.currentIndex === 'number' ? initial.currentIndex : -1;
    this.timeline = {
      seq: initial?.timeline?.seq ?? 0,
      videoId: initial?.timeline?.videoId ?? null,
      queueItemId: initial?.timeline?.queueItemId ?? null,
      playing: Boolean(initial?.timeline?.playing),
      mediaTime: initial?.timeline?.mediaTime ?? 0,
      anchorHostMs: initial?.timeline?.anchorHostMs ?? 0,
      scheduledStartHostMs: initial?.timeline?.scheduledStartHostMs ?? null,
      playbackRate: initial?.timeline?.playbackRate ?? 1,
      pausedByBufferPeerId: initial?.timeline?.pausedByBufferPeerId ?? null
    };
  }

  toJSON() {
    return {
      hostId: this.hostId,
      hostEpoch: this.hostEpoch,
      stateVersion: this.stateVersion,
      settings: { ...this.settings },
      participants: this.participants.map((p) => ({ ...p })),
      queue: this.queue.map((q) => ({ ...q })),
      currentIndex: this.currentIndex,
      timeline: { ...this.timeline }
    };
  }

  applySnapshot(snapshot) {
    const next = new RoomState(snapshot);
    this.hostId = next.hostId;
    this.hostEpoch = next.hostEpoch;
    this.stateVersion = next.stateVersion;
    this.settings = next.settings;
    this.participants = next.participants;
    this.queue = next.queue;
    this.currentIndex = next.currentIndex;
    this.timeline = next.timeline;
  }

  getParticipant(peerId) {
    return this.participants.find((p) => p.peerId === peerId) || null;
  }

  upsertParticipant({ peerId, name, joinedAt, isAdmin }) {
    const existing = this.getParticipant(peerId);
    if (existing) {
      if (name) existing.name = name;
      if (typeof isAdmin === 'boolean' && peerId !== this.hostId) {
        existing.isAdmin = isAdmin;
      }
      return existing;
    }
    const entry = {
      peerId,
      name: name || `User-${String(peerId).slice(0, 4)}`,
      joinedAt: typeof joinedAt === 'number' ? joinedAt : Date.now(),
      isAdmin: peerId === this.hostId ? false : Boolean(isAdmin),
      bufferState: 'ready',
      rttMs: null,
      driftMs: null
    };
    this.participants.push(entry);
    this.stateVersion += 1;
    return entry;
  }

  removeParticipant(peerId) {
    const idx = this.participants.findIndex((p) => p.peerId === peerId);
    if (idx === -1) return false;
    this.participants.splice(idx, 1);
    this.stateVersion += 1;
    return true;
  }

  isHost(peerId) {
    return Boolean(peerId && this.hostId === peerId);
  }

  isAdmin(peerId) {
    const p = this.getParticipant(peerId);
    return Boolean(p && p.isAdmin && !this.isHost(peerId));
  }

  canManageRoom(peerId) {
    return this.isHost(peerId);
  }

  canFullControl(peerId) {
    return this.isHost(peerId) || this.isAdmin(peerId);
  }

  canPause(peerId) {
    return this.canFullControl(peerId) || this.settings.allowAllPause;
  }

  canModifyQueue(peerId) {
    return this.canFullControl(peerId) || this.settings.allowAllQueue;
  }

  getPermissions(peerId) {
    return {
      isHost: this.isHost(peerId),
      isAdmin: this.isAdmin(peerId),
      canManageRoom: this.canManageRoom(peerId),
      canFullControl: this.canFullControl(peerId),
      canPause: this.canPause(peerId),
      canModifyQueue: this.canModifyQueue(peerId)
    };
  }

  _bumpTimeline(patch) {
    this.timeline = {
      ...this.timeline,
      ...patch,
      seq: this.timeline.seq + 1
    };
    this.stateVersion += 1;
  }

  _loadIndex(index, hostNowMs, autoplay = true) {
    if (index < 0 || index >= this.queue.length) {
      this.currentIndex = -1;
      this._bumpTimeline({
        videoId: null,
        queueItemId: null,
        playing: false,
        mediaTime: 0,
        anchorHostMs: hostNowMs,
        scheduledStartHostMs: null,
        pausedByBufferPeerId: null
      });
      return;
    }
    const item = this.queue[index];
    this.currentIndex = index;
    const startAt = autoplay ? hostNowMs + SCHEDULE_LEAD_MS : hostNowMs;
    this._bumpTimeline({
      videoId: item.videoId,
      queueItemId: item.id,
      playing: autoplay,
      mediaTime: 0,
      anchorHostMs: startAt,
      scheduledStartHostMs: autoplay ? startAt : null,
      playbackRate: 1,
      pausedByBufferPeerId: null
    });
  }

  applyIntent(senderId, intent, hostNowMs, currentHostMediaTime = null) {
    if (!intent || !intent.type) {
      return { ok: false, reason: 'Invalid intent' };
    }
    if (!this.getParticipant(senderId)) {
      return { ok: false, reason: 'Unknown participant' };
    }

    if (intent.type.startsWith('queue:')) {
      return this._handleQueueIntent(senderId, intent, hostNowMs);
    }
    if (intent.type.startsWith('playback:')) {
      return this._handlePlaybackIntent(senderId, intent, hostNowMs, currentHostMediaTime);
    }
    return this._handleRoomIntent(senderId, intent, hostNowMs, currentHostMediaTime);
  }

  _handleQueueIntent(senderId, intent, hostNowMs) {
    switch (intent.type) {
      case 'queue:add': {
        if (!this.canModifyQueue(senderId)) {
          return { ok: false, reason: 'No permission to modify queue' };
        }
        if (!intent.videoId) return { ok: false, reason: 'Missing videoId' };
        const wasEmpty = this.queue.length === 0 || this.currentIndex === -1;
        const item = {
          id: intent.id || makeQueueItemId(),
          videoId: intent.videoId,
          title: intent.title || intent.videoId,
          addedBy: senderId
        };
        this.queue.push(item);
        if (wasEmpty) {
          this._loadIndex(this.queue.length - 1, hostNowMs, true);
        } else {
          this.stateVersion += 1;
        }
        return { ok: true, changed: 'state', item };
      }

      case 'queue:addBatch': {
        if (!this.canModifyQueue(senderId)) {
          return { ok: false, reason: 'No permission to modify queue' };
        }
        const rawItems = Array.isArray(intent.items) ? intent.items.slice(0, MAX_BATCH_ADD) : [];
        const validItems = rawItems
          .filter((it) => it && it.videoId)
          .map((it) => ({
            id: it.id || makeQueueItemId(),
            videoId: it.videoId,
            title: it.title || it.videoId,
            addedBy: senderId
          }));
        if (validItems.length === 0) {
          return { ok: false, reason: 'No valid videos in batch' };
        }
        const firstNewIndex = this.queue.length;
        const wasEmpty = this.queue.length === 0 || this.currentIndex === -1;
        this.queue.push(...validItems);
        if (wasEmpty) {
          this._loadIndex(firstNewIndex, hostNowMs, true);
        } else {
          this.stateVersion += 1;
        }
        return { ok: true, changed: 'state', addedItems: validItems };
      }

      case 'queue:updateTitle': {
        const item = this.queue.find((q) => q.id === intent.id || (!intent.id && q.videoId === intent.videoId));
        if (!item || !intent.title) return { ok: false, reason: 'Item not found' };
        if (item.addedBy !== senderId && !this.canModifyQueue(senderId) && !this.isHost(senderId)) {
          return { ok: false, reason: 'No permission to update title' };
        }
        let updated = false;
        for (const q of this.queue) {
          if (q.id === intent.id || (intent.videoId && q.videoId === intent.videoId && q.title === q.videoId)) {
            if (q.title !== intent.title) {
              q.title = intent.title;
              updated = true;
            }
          }
        }
        if (updated) this.stateVersion += 1;
        return { ok: true, changed: 'state' };
      }

      case 'queue:remove': {
        if (!this.canModifyQueue(senderId)) {
          return { ok: false, reason: 'No permission to modify queue' };
        }
        const idx = this.queue.findIndex((q) => q.id === intent.id);
        if (idx === -1) return { ok: false, reason: 'Queue item not found' };
        const removingActive = idx === this.currentIndex;
        this.queue.splice(idx, 1);

        if (this.queue.length === 0) {
          this._loadIndex(-1, hostNowMs, false);
        } else if (removingActive) {
          const nextIdx = Math.min(idx, this.queue.length - 1);
          this._loadIndex(nextIdx, hostNowMs, true);
        } else {
          if (idx < this.currentIndex) {
            this.currentIndex -= 1;
          }
          this.stateVersion += 1;
        }
        return { ok: true, changed: 'state' };
      }

      case 'queue:move': {
        if (!this.canModifyQueue(senderId)) {
          return { ok: false, reason: 'No permission to modify queue' };
        }
        const fromIndex = typeof intent.fromIndex === 'number'
          ? intent.fromIndex
          : this.queue.findIndex((q) => q.id === intent.id);
        if (fromIndex < 0 || fromIndex >= this.queue.length) {
          return { ok: false, reason: 'Invalid source index' };
        }
        const toIndex = typeof intent.toIndex === 'number'
          ? intent.toIndex
          : fromIndex + (intent.direction || 0);
        if (toIndex < 0 || toIndex >= this.queue.length || toIndex === fromIndex) {
          return { ok: false, reason: 'Move out of bounds' };
        }
        const activeId = this.currentIndex >= 0 && this.queue[this.currentIndex]
          ? this.queue[this.currentIndex].id
          : null;
        const [moved] = this.queue.splice(fromIndex, 1);
        this.queue.splice(toIndex, 0, moved);
        if (activeId) {
          this.currentIndex = this.queue.findIndex((q) => q.id === activeId);
        }
        this.stateVersion += 1;
        return { ok: true, changed: 'state' };
      }

      case 'queue:clear': {
        if (!this.canModifyQueue(senderId)) {
          return { ok: false, reason: 'No permission to modify queue' };
        }
        this.queue = [];
        this._loadIndex(-1, hostNowMs, false);
        return { ok: true, changed: 'state' };
      }

      case 'queue:select': {
        if (!this.canFullControl(senderId) && !this.canModifyQueue(senderId)) {
          return { ok: false, reason: 'No permission to select track' };
        }
        const idx = typeof intent.index === 'number'
          ? intent.index
          : this.queue.findIndex((q) => q.id === intent.id);
        if (idx < 0 || idx >= this.queue.length) {
          return { ok: false, reason: 'Track not found' };
        }
        this._loadIndex(idx, hostNowMs, true);
        return { ok: true, changed: 'state' };
      }

      default:
        return { ok: false, reason: `Unknown queue intent: ${intent.type}` };
    }
  }

  _handlePlaybackIntent(senderId, intent, hostNowMs, currentHostMediaTime) {
    switch (intent.type) {
      case 'playback:play': {
        if (!this.canPause(senderId)) {
          return { ok: false, reason: 'No permission to play/pause' };
        }
        if (!this.timeline.videoId) {
          if (this.queue.length > 0) {
            this._loadIndex(0, hostNowMs, true);
            return { ok: true, changed: 'state' };
          }
          return { ok: false, reason: 'Queue is empty' };
        }
        const baseTime = typeof intent.mediaTime === 'number'
          ? Math.max(0, intent.mediaTime)
          : (typeof currentHostMediaTime === 'number'
            ? Math.max(0, currentHostMediaTime)
            : computeMediaTimeAt(this.timeline, hostNowMs));
        const startAt = hostNowMs + SCHEDULE_LEAD_MS;
        this._bumpTimeline({
          playing: true,
          mediaTime: baseTime,
          anchorHostMs: startAt,
          scheduledStartHostMs: startAt,
          pausedByBufferPeerId: null
        });
        return { ok: true, changed: 'timeline' };
      }

      case 'playback:pause': {
        if (!this.canPause(senderId)) {
          return { ok: false, reason: 'No permission to play/pause' };
        }
        if (!this.timeline.videoId) return { ok: false, reason: 'No active video' };
        const frozenTime = typeof intent.mediaTime === 'number'
          ? Math.max(0, intent.mediaTime)
          : (typeof currentHostMediaTime === 'number'
            ? Math.max(0, currentHostMediaTime)
            : computeMediaTimeAt(this.timeline, hostNowMs));
        this._bumpTimeline({
          playing: false,
          mediaTime: frozenTime,
          anchorHostMs: hostNowMs,
          scheduledStartHostMs: null,
          pausedByBufferPeerId: null
        });
        return { ok: true, changed: 'timeline' };
      }

      case 'playback:seek': {
        if (!this.canFullControl(senderId)) {
          return { ok: false, reason: 'Only Host or Room Admins can seek' };
        }
        if (!this.timeline.videoId) return { ok: false, reason: 'No active video' };
        const target = Math.max(0, Number(intent.mediaTime) || 0);
        if (this.timeline.playing) {
          const anchor = hostNowMs + SEEK_LEAD_MS;
          this._bumpTimeline({
            mediaTime: target,
            anchorHostMs: anchor,
            scheduledStartHostMs: anchor,
            pausedByBufferPeerId: null
          });
        } else {
          this._bumpTimeline({
            mediaTime: target,
            anchorHostMs: hostNowMs,
            scheduledStartHostMs: null
          });
        }
        return { ok: true, changed: 'timeline' };
      }

      case 'playback:next': {
        if (!this.canFullControl(senderId)) {
          return { ok: false, reason: 'Only Host or Room Admins can skip tracks' };
        }
        if (this.queue.length === 0) return { ok: false, reason: 'Queue is empty' };
        if (this.currentIndex + 1 < this.queue.length) {
          this._loadIndex(this.currentIndex + 1, hostNowMs, true);
        } else {
          this._loadIndex(0, hostNowMs, false);
        }
        return { ok: true, changed: 'state' };
      }

      case 'playback:prev': {
        if (!this.canFullControl(senderId)) {
          return { ok: false, reason: 'Only Host or Room Admins can go to previous track' };
        }
        if (this.queue.length === 0) return { ok: false, reason: 'Queue is empty' };
        const prevIdx = Math.max(0, this.currentIndex - 1);
        this._loadIndex(prevIdx, hostNowMs, true);
        return { ok: true, changed: 'state' };
      }

      case 'playback:ended': {
        if (!this.isHost(senderId)) {
          return { ok: false, reason: 'Only Host triggers track completion' };
        }
        if (this.currentIndex + 1 < this.queue.length) {
          this._loadIndex(this.currentIndex + 1, hostNowMs, true);
        } else {
          this._bumpTimeline({
            playing: false,
            scheduledStartHostMs: null,
            anchorHostMs: hostNowMs,
            mediaTime: typeof currentHostMediaTime === 'number'
              ? currentHostMediaTime
              : computeMediaTimeAt(this.timeline, hostNowMs)
          });
        }
        return { ok: true, changed: 'state' };
      }

      default:
        return { ok: false, reason: `Unknown playback intent: ${intent.type}` };
    }
  }

  _handleRoomIntent(senderId, intent, hostNowMs, currentHostMediaTime) {
    switch (intent.type) {
      case 'settings:update': {
        if (!this.canManageRoom(senderId)) {
          return { ok: false, reason: 'Only Host can change room settings' };
        }
        if (typeof intent.allowAllQueue === 'boolean') {
          this.settings.allowAllQueue = intent.allowAllQueue;
        }
        if (typeof intent.allowAllPause === 'boolean') {
          this.settings.allowAllPause = intent.allowAllPause;
        }
        if (typeof intent.pauseOnBuffer === 'boolean') {
          this.settings.pauseOnBuffer = intent.pauseOnBuffer;
        }
        if (typeof intent.skipSponsors === 'boolean') {
          this.settings.skipSponsors = intent.skipSponsors;
        }
        if (!this.settings.pauseOnBuffer && this.timeline.pausedByBufferPeerId) {
          const startAt = hostNowMs + SCHEDULE_LEAD_MS;
          this._bumpTimeline({
            playing: true,
            anchorHostMs: startAt,
            scheduledStartHostMs: startAt,
            pausedByBufferPeerId: null
          });
        } else {
          this.stateVersion += 1;
        }
        return { ok: true, changed: 'state' };
      }

      case 'admin:set': {
        if (!this.canManageRoom(senderId)) {
          return { ok: false, reason: 'Only Host can assign Room Admins' };
        }
        if (intent.peerId === this.hostId) {
          return { ok: false, reason: 'Cannot change Host admin flag' };
        }
        const target = this.getParticipant(intent.peerId);
        if (!target) return { ok: false, reason: 'Participant not found' };
        target.isAdmin = Boolean(intent.isAdmin);
        this.stateVersion += 1;
        return { ok: true, changed: 'state' };
      }

      case 'peer:buffer': {
        const peer = this.getParticipant(senderId);
        if (!peer) return { ok: false, reason: 'Participant not found' };
        const nextBuf = intent.bufferState === 'buffering' ? 'buffering' : 'ready';
        if (peer.bufferState === nextBuf) {
          return { ok: true, changed: 'none' };
        }
        peer.bufferState = nextBuf;
        this.stateVersion += 1;

        if (this.settings.pauseOnBuffer && this.timeline.videoId) {
          if (nextBuf === 'buffering' && this.timeline.playing) {
            const frozen = typeof currentHostMediaTime === 'number'
              ? Math.max(0, currentHostMediaTime)
              : computeMediaTimeAt(this.timeline, hostNowMs);
            this._bumpTimeline({
              playing: false,
              mediaTime: frozen,
              anchorHostMs: hostNowMs,
              scheduledStartHostMs: null,
              pausedByBufferPeerId: senderId
            });
            return { ok: true, changed: 'state' };
          }
          if (nextBuf === 'ready' && this.timeline.pausedByBufferPeerId) {
            const anyBuffering = this.participants.some((p) => p.bufferState === 'buffering');
            if (!anyBuffering) {
              const startAt = hostNowMs + SCHEDULE_LEAD_MS;
              this._bumpTimeline({
                playing: true,
                anchorHostMs: startAt,
                scheduledStartHostMs: startAt,
                pausedByBufferPeerId: null
              });
              return { ok: true, changed: 'state' };
            }
          }
        }
        return { ok: true, changed: 'state' };
      }

      default:
        return { ok: false, reason: `Unknown intent: ${intent.type}` };
    }
  }

  // Rebase the timeline anchor from the previous host's clock onto our local clock.
  migrateHost(newHostId, localNowMs, oldHostClockOffsetMs = 0) {
    const oldHostId = this.hostId;
    if (oldHostId && oldHostId !== newHostId) {
      const oldIdx = this.participants.findIndex((p) => p.peerId === oldHostId);
      if (oldIdx !== -1) this.participants.splice(oldIdx, 1);
    }

    const oldHostNow = localNowMs + oldHostClockOffsetMs;
    const currentMedia = computeMediaTimeAt(this.timeline, oldHostNow);

    let nextScheduled = null;
    let nextAnchor = localNowMs;
    if (
      this.timeline.playing &&
      this.timeline.scheduledStartHostMs != null &&
      oldHostNow < this.timeline.scheduledStartHostMs
    ) {
      nextScheduled = this.timeline.scheduledStartHostMs - oldHostClockOffsetMs;
      nextAnchor = nextScheduled;
    }

    this.hostId = newHostId;
    this.hostEpoch += 1;
    const newHost = this.getParticipant(newHostId);
    if (newHost) {
      newHost.isAdmin = false;
      newHost.rttMs = null;
      newHost.driftMs = null;
    }

    this.timeline = {
      ...this.timeline,
      seq: this.timeline.seq + 1,
      mediaTime: currentMedia,
      anchorHostMs: nextAnchor,
      scheduledStartHostMs: nextScheduled
    };
    this.stateVersion += 1;
    return this.toJSON();
  }
}
