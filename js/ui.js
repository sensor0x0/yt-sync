import { NAME_STORAGE_KEY } from './config.js';
import { normalizeRoomCode } from './roomCode.js';

export class RoomUI {
  constructor(doc = document) {
    this.el = {
      lobbyView: doc.getElementById('lobby-view'),
      connectingView: doc.getElementById('connecting-view'),
      connectingCode: doc.getElementById('connecting-code'),
      connectingStatus: doc.getElementById('connecting-status'),
      cancelConnectBtn: doc.getElementById('cancel-connect-btn'),
      roomView: doc.getElementById('room-view'),
      displayNameInput: doc.getElementById('display-name-input'),
      createRoomBtn: doc.getElementById('create-room-btn'),
      joinForm: doc.getElementById('join-form'),
      roomCodeInput: doc.getElementById('room-code-input'),
      lobbyError: doc.getElementById('lobby-error'),

      roomCodeDisplay: doc.getElementById('room-code-display'),
      copyCodeBtn: doc.getElementById('copy-code-btn'),
      copyLinkBtn: doc.getElementById('copy-link-btn'),
      leaveRoomBtn: doc.getElementById('leave-room-btn'),

      playerEmpty: doc.getElementById('player-empty'),
      noticeBar: doc.getElementById('notice-bar'),
      noticeText: doc.getElementById('notice-text'),
      noticeActionBtn: doc.getElementById('notice-action-btn'),

      prevBtn: doc.getElementById('prev-btn'),
      nextBtn: doc.getElementById('next-btn'),
      resyncBtn: doc.getElementById('resync-btn'),
      telemetryToggle: doc.getElementById('telemetry-toggle'),
      telemetryPanel: doc.getElementById('telemetry-panel'),

      telRole: doc.getElementById('tel-role'),
      telRtt: doc.getElementById('tel-rtt'),
      telJitter: doc.getElementById('tel-jitter'),
      telDrift: doc.getElementById('tel-drift'),
      telState: doc.getElementById('tel-state'),
      telPeers: doc.getElementById('tel-peers'),

      settingAllowQueue: doc.getElementById('setting-allow-queue'),
      settingAllowPause: doc.getElementById('setting-allow-pause'),
      settingPauseBuffer: doc.getElementById('setting-pause-buffer'),
      settingSkipSponsors: doc.getElementById('setting-skip-sponsors'),
      settingsHint: doc.getElementById('settings-hint'),

      participantsList: doc.getElementById('participants-list'),
      clearQueueBtn: doc.getElementById('clear-queue-btn'),
      queueAddForm: doc.getElementById('queue-add-form'),
      queueUrlInput: doc.getElementById('queue-url-input'),
      queueAddBtn: doc.getElementById('queue-add-btn'),
      queueStatus: doc.getElementById('queue-status'),
      queueList: doc.getElementById('queue-list')
    };
  }

  _savedName() {
    try {
      const saved = localStorage.getItem(NAME_STORAGE_KEY);
      return saved ? saved.trim() : '';
    } catch {
      return '';
    }
  }

  getDisplayName() {
    const raw = this.el.displayNameInput.value.trim();
    if (raw) {
      try {
        localStorage.setItem(NAME_STORAGE_KEY, raw);
      } catch { /* storage disabled */ }
      return raw;
    }
    return `User-${Math.floor(1000 + Math.random() * 9000)}`;
  }

  initLobby({ initialCode, onCreate, onJoin }) {
    this.el.displayNameInput.value = this._savedName();
    if (initialCode) {
      this.el.roomCodeInput.value = initialCode;
    }

    this.el.createRoomBtn.onclick = () => onCreate();
    this.el.joinForm.onsubmit = (e) => {
      e.preventDefault();
      const normalized = normalizeRoomCode(this.el.roomCodeInput.value);
      if (!normalized) {
        this.showLobbyError('Please enter a valid 8-character room code (e.g. ABCD-EFGH).');
        return;
      }
      this.el.roomCodeInput.value = normalized;
      onJoin(normalized);
    };
  }

  showLobbyError(msg) {
    this.el.lobbyError.textContent = msg;
    this.el.lobbyError.hidden = !msg;
  }

  showLobby() {
    this.el.connectingView.hidden = true;
    this.el.roomView.hidden = true;
    this.el.lobbyView.hidden = false;
    this.setNotice(null);
    this.setQueueStatus('');
  }

  showConnecting(roomCode, onCancel) {
    this.showLobbyError('');
    this.el.lobbyView.hidden = true;
    this.el.roomView.hidden = true;
    this.el.connectingCode.textContent = roomCode;
    this.el.connectingStatus.textContent = 'Looking for host and peers.';
    this.el.connectingView.hidden = false;
    this.el.cancelConnectBtn.onclick = () => onCancel();
  }

  setConnectingStatus(msg) {
    this.el.connectingStatus.textContent = msg;
  }

  revealRoom() {
    this.el.lobbyView.hidden = true;
    this.el.connectingView.hidden = true;
    this.el.roomView.hidden = false;
  }

  showRoom(roomCode, handlers, { showImmediately = true } = {}) {
    this.showLobbyError('');
    this.el.roomCodeDisplay.textContent = roomCode;
    if (showImmediately) {
      this.revealRoom();
    }

    this.el.telemetryToggle.checked = false;
    this.el.telemetryPanel.hidden = true;
    this.el.telemetryToggle.onchange = () => {
      this.el.telemetryPanel.hidden = !this.el.telemetryToggle.checked;
      if (!this.el.telemetryPanel.hidden) handlers.onTelemetryShown?.();
    };

    this.el.copyCodeBtn.onclick = () => this.copyText(roomCode, this.el.copyCodeBtn, 'Copy code');
    this.el.copyLinkBtn.onclick = () => this.copyText(handlers.getInviteUrl(), this.el.copyLinkBtn, 'Copy room link');
    this.el.leaveRoomBtn.onclick = () => handlers.onLeave();

    this.el.prevBtn.onclick = () => handlers.onPrev();
    this.el.nextBtn.onclick = () => handlers.onNext();
    this.el.resyncBtn.onclick = () => handlers.onResync();

    this.el.settingAllowQueue.onchange = () => {
      handlers.onSettingChange({ allowAllQueue: this.el.settingAllowQueue.checked });
    };
    this.el.settingAllowPause.onchange = () => {
      handlers.onSettingChange({ allowAllPause: this.el.settingAllowPause.checked });
    };
    this.el.settingPauseBuffer.onchange = () => {
      handlers.onSettingChange({ pauseOnBuffer: this.el.settingPauseBuffer.checked });
    };
    this.el.settingSkipSponsors.onchange = () => {
      handlers.onSettingChange({ skipSponsors: this.el.settingSkipSponsors.checked });
    };

    this.el.clearQueueBtn.onclick = () => handlers.onClearQueue();
    this.el.queueAddForm.onsubmit = (e) => {
      e.preventDefault();
      const raw = this.el.queueUrlInput.value.trim();
      if (!raw) return;
      handlers.onAddUrl(raw, () => {
        this.el.queueUrlInput.value = '';
      });
    };
  }

  isTelemetryVisible() {
    return !this.el.telemetryPanel.hidden;
  }

  async copyText(text, btn, originalLabel) {
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'Copied!';
      setTimeout(() => {
        btn.textContent = originalLabel;
      }, 1400);
    } catch {
      prompt('Copy:', text);
    }
  }

  setNotice(text, buttonLabel = null, onClick = null) {
    if (!text) {
      this.el.noticeBar.hidden = true;
      this.el.noticeActionBtn.hidden = true;
      this.el.noticeActionBtn.onclick = null;
      return;
    }
    this.el.noticeText.textContent = text;
    this.el.noticeBar.hidden = false;
    if (buttonLabel && onClick) {
      this.el.noticeActionBtn.textContent = buttonLabel;
      this.el.noticeActionBtn.hidden = false;
      this.el.noticeActionBtn.onclick = onClick;
    } else {
      this.el.noticeActionBtn.hidden = true;
      this.el.noticeActionBtn.onclick = null;
    }
  }

  setQueueStatus(msg) {
    this.el.queueStatus.textContent = msg || '';
    this.el.queueStatus.hidden = !msg;
  }

  setPlayerEmpty(isEmpty) {
    this.el.playerEmpty.hidden = !isEmpty;
  }

  renderControls(perms, queueLength, hasVideo) {
    this.el.prevBtn.disabled = queueLength === 0 || !perms.canFullControl;
    this.el.nextBtn.disabled = queueLength === 0 || !perms.canFullControl;
    this.el.resyncBtn.disabled = !hasVideo;

    this.el.queueUrlInput.disabled = !perms.canModifyQueue;
    this.el.queueAddBtn.disabled = !perms.canModifyQueue;
    this.el.clearQueueBtn.disabled = queueLength === 0 || !perms.canModifyQueue;
  }

  renderSettings(isHost, settings) {
    this.el.settingAllowQueue.checked = settings.allowAllQueue;
    this.el.settingAllowPause.checked = settings.allowAllPause;
    this.el.settingPauseBuffer.checked = settings.pauseOnBuffer;
    this.el.settingSkipSponsors.checked = settings.skipSponsors;

    this.el.settingAllowQueue.disabled = !isHost;
    this.el.settingAllowPause.disabled = !isHost;
    this.el.settingPauseBuffer.disabled = !isHost;
    this.el.settingSkipSponsors.disabled = !isHost;
    this.el.settingsHint.textContent = isHost ? '' : 'Only the Host can change room settings.';
    this.el.settingsHint.hidden = isHost;
  }

  renderParticipants(participants, hostId, selfId, onToggleAdmin) {
    this.el.participantsList.innerHTML = '';
    const amHost = hostId === selfId;

    for (const p of participants) {
      const li = document.createElement('li');
      const badges = [];
      if (p.peerId === hostId) badges.push('Host');
      else if (p.isAdmin) badges.push('Admin');
      if (p.peerId === selfId) badges.push('You');
      if (p.bufferState === 'buffering') badges.push('Buffering');

      const label = document.createElement('span');
      const rttTxt = typeof p.rttMs === 'number' ? ` (${Math.round(p.rttMs)} ms)` : '';
      label.textContent = `${p.name}${badges.length ? ` [${badges.join(', ')}]` : ''}${rttTxt} `;
      li.appendChild(label);

      if (amHost && p.peerId !== selfId) {
        const adminLabel = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = Boolean(p.isAdmin);
        cb.onchange = () => onToggleAdmin(p.peerId, cb.checked);
        adminLabel.appendChild(cb);
        adminLabel.appendChild(document.createTextNode(' Room Admin'));
        li.appendChild(adminLabel);
      }

      this.el.participantsList.appendChild(li);
    }

    this.el.telPeers.textContent = String(participants.length);
  }

  renderQueue(queue, currentIndex, perms, handlers) {
    this.el.queueList.innerHTML = '';
    const canModify = perms.canModifyQueue;
    const canSelect = perms.canFullControl || canModify;

    queue.forEach((item, index) => {
      const li = document.createElement('li');
      if (index === currentIndex) li.className = 'queue-active';

      const titleSpan = document.createElement('span');
      titleSpan.textContent = `${index === currentIndex ? '[Playing] ' : ''}${item.title}`;
      li.appendChild(titleSpan);

      if (canSelect || canModify) {
        const actions = document.createElement('span');
        actions.className = 'queue-item-actions';

        if (canSelect) {
          const playBtn = document.createElement('button');
          playBtn.type = 'button';
          playBtn.textContent = 'Play';
          playBtn.onclick = () => handlers.onSelect(item.id);
          actions.appendChild(playBtn);
        }

        if (canModify) {
          const upBtn = document.createElement('button');
          upBtn.type = 'button';
          upBtn.textContent = '↑';
          upBtn.disabled = index === 0;
          upBtn.onclick = () => handlers.onMove(item.id, -1);
          actions.appendChild(upBtn);

          const downBtn = document.createElement('button');
          downBtn.type = 'button';
          downBtn.textContent = '↓';
          downBtn.disabled = index === queue.length - 1;
          downBtn.onclick = () => handlers.onMove(item.id, 1);
          actions.appendChild(downBtn);

          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.textContent = '✕';
          rmBtn.onclick = () => handlers.onRemove(item.id);
          actions.appendChild(rmBtn);
        }

        li.appendChild(actions);
      }

      this.el.queueList.appendChild(li);
    });
  }

  renderTelemetry({ role, isHost, clockTelemetry, engineTelemetry, hasVideo, peerCount }) {
    if (!this.isTelemetryVisible()) return;

    this.el.telRole.textContent = role;
    this.el.telPeers.textContent = String(peerCount);

    if (isHost) {
      this.el.telRtt.textContent = '0 ms (Host)';
      this.el.telJitter.textContent = '0.0 ms';
      this.el.telDrift.textContent = '0.0 ms';
    } else {
      this.el.telRtt.textContent = clockTelemetry.rttMs != null
        ? `${Math.round(clockTelemetry.rttMs)} ms`
        : 'Measuring...';
      this.el.telJitter.textContent = clockTelemetry.jitterMs != null
        ? `±${clockTelemetry.jitterMs.toFixed(1)} ms`
        : 'Syncing...';
      this.el.telDrift.textContent = hasVideo
        ? `${engineTelemetry.driftMs >= 0 ? '+' : ''}${engineTelemetry.driftMs.toFixed(1)} ms`
        : '-';
    }

    this.el.telState.textContent = engineTelemetry.syncState;
  }
}
