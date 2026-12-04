import { loadYouTubeAPI } from './youtube.js';

export class YouTubePlayerController {
  constructor(elementId, callbacks = {}) {
    this.elementId = elementId;
    this.callbacks = callbacks;
    this.player = null;
    this.ready = false;
    this.currentVideoId = null;
    this.lastObservedState = -1;
    this.suppressUntilMs = 0;
    this.pendingAutoplayCheckTimer = null;
    this.lastBuffering = false;
    this._pendingLoad = null;
  }

  async init() {
    const YT = await loadYouTubeAPI();
    return new Promise((resolve) => {
      this.player = new YT.Player(this.elementId, {
        width: '100%',
        height: '100%',
        playerVars: {
          autoplay: 0,
          controls: 1,
          rel: 0,
          playsinline: 1,
          enablejsapi: 1,
          origin: window.location.origin
        },
        events: {
          onReady: () => {
            this.ready = true;
            this.callbacks.onReady?.();
            if (this._pendingLoad) {
              const { videoId, startSeconds, autoplay } = this._pendingLoad;
              this._pendingLoad = null;
              if (autoplay) this.loadVideo(videoId, startSeconds, true);
              else this.cueVideo(videoId, startSeconds);
            }
            resolve();
          },
          onStateChange: (ev) => this._handleStateChange(ev.data),
          onError: (ev) => this.callbacks.onError?.(ev.data)
        }
      });
    });
  }

  _suppress(ms = 650) {
    this.suppressUntilMs = Math.max(this.suppressUntilMs, performance.now() + ms);
  }

  // Ignore state-change echoes briefly after programmatic play/pause/seek calls.
  isSuppressed(nowMs = performance.now()) {
    return nowMs < this.suppressUntilMs;
  }

  _handleStateChange(state) {
    const YTState = window.YT?.PlayerState;
    if (!YTState) return;

    this.lastObservedState = state;

    const isBuffering = state === YTState.BUFFERING;
    if (isBuffering !== this.lastBuffering) {
      this.lastBuffering = isBuffering;
      this.callbacks.onBufferingChange?.(isBuffering);
    }

    if (state === YTState.PLAYING) {
      clearTimeout(this.pendingAutoplayCheckTimer);
      const data = this.getVideoData();
      if (data?.video_id && data?.title) {
        this.callbacks.onTitleResolved?.(data.video_id, data.title);
      }
      if (!this.isSuppressed()) {
        this.callbacks.onUserPlay?.(this.getCurrentTime());
      }
    } else if (state === YTState.PAUSED) {
      if (!this.isSuppressed()) {
        this.callbacks.onUserPause?.(this.getCurrentTime());
      }
    } else if (state === YTState.ENDED) {
      this.callbacks.onEnded?.();
    }
  }

  loadVideo(videoId, startSeconds = 0, autoplay = true) {
    this.currentVideoId = videoId;
    if (!this.ready || !this.player) {
      this._pendingLoad = { videoId, startSeconds, autoplay };
      return;
    }
    this._suppress(900);
    if (autoplay) {
      this.player.loadVideoById({ videoId, startSeconds });
      this._scheduleAutoplayCheck();
    } else {
      this.player.cueVideoById({ videoId, startSeconds });
    }
  }

  cueVideo(videoId, startSeconds = 0) {
    this.loadVideo(videoId, startSeconds, false);
  }

  play() {
    if (!this.ready || !this.player) return;
    this._suppress(750);
    this.player.playVideo();
    this._scheduleAutoplayCheck();
  }

  _scheduleAutoplayCheck() {
    clearTimeout(this.pendingAutoplayCheckTimer);
    this.pendingAutoplayCheckTimer = setTimeout(() => {
      const YTState = window.YT?.PlayerState;
      if (!YTState || !this.ready) return;
      const st = this.getPlayerState();
      if (st !== YTState.PLAYING && st !== YTState.BUFFERING) {
        this.callbacks.onAutoplayBlocked?.();
      }
    }, 1100);
  }

  pause() {
    clearTimeout(this.pendingAutoplayCheckTimer);
    if (!this.ready || !this.player) return;
    this._suppress(650);
    this.player.pauseVideo();
  }

  seekTo(seconds) {
    if (!this.ready || !this.player) return;
    this._suppress(750);
    this.player.seekTo(Math.max(0, seconds), true);
  }

  setPlaybackRate(rate) {
    if (!this.ready || !this.player) return;
    try {
      this.player.setPlaybackRate(rate);
    } catch { /* ignore unsupported rate */ }
  }

  getAvailablePlaybackRates() {
    if (!this.ready || !this.player || typeof this.player.getAvailablePlaybackRates !== 'function') {
      return [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
    }
    const rates = this.player.getAvailablePlaybackRates();
    return Array.isArray(rates) && rates.length > 0 ? rates : [1];
  }

  getCurrentTime() {
    if (!this.ready || !this.player || typeof this.player.getCurrentTime !== 'function') return 0;
    const t = this.player.getCurrentTime();
    return Number.isFinite(t) ? t : 0;
  }

  getDuration() {
    if (!this.ready || !this.player || typeof this.player.getDuration !== 'function') return 0;
    const d = this.player.getDuration();
    return Number.isFinite(d) ? d : 0;
  }

  getPlayerState() {
    if (!this.ready || !this.player || typeof this.player.getPlayerState !== 'function') return -1;
    return this.player.getPlayerState();
  }

  getVideoData() {
    if (!this.ready || !this.player || typeof this.player.getVideoData !== 'function') return null;
    try {
      return this.player.getVideoData();
    } catch {
      return null;
    }
  }

  stop() {
    clearTimeout(this.pendingAutoplayCheckTimer);
    this.currentVideoId = null;
    if (!this.ready || !this.player) return;
    this._suppress(500);
    try {
      this.player.stopVideo();
    } catch { /* ignore */ }
  }

  destroy() {
    clearTimeout(this.pendingAutoplayCheckTimer);
    try {
      this.player?.destroy?.();
    } catch { /* ignore */ }
    this.player = null;
    this.ready = false;
  }
}
