const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;

export function parseYouTubeInput(raw) {
  if (typeof raw !== 'string') {
    return { videoId: null, playlistId: null };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { videoId: null, playlistId: null };
  }

  if (VIDEO_ID_RE.test(trimmed)) {
    return { videoId: trimmed, playlistId: null };
  }

  let url;
  try {
    url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
  } catch {
    return { videoId: null, playlistId: null };
  }

  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  const isYouTube =
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com' ||
    host === 'youtu.be';

  if (!isYouTube) {
    return { videoId: null, playlistId: null };
  }

  const rawList = url.searchParams.get('list');
  const playlistId = rawList && PLAYLIST_ID_RE.test(rawList) ? rawList : null;

  let videoId = null;
  if (host === 'youtu.be') {
    const seg = url.pathname.split('/').filter(Boolean)[0];
    if (seg && VIDEO_ID_RE.test(seg)) videoId = seg;
  } else {
    const vParam = url.searchParams.get('v');
    if (vParam && VIDEO_ID_RE.test(vParam)) {
      videoId = vParam;
    } else {
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'embed', 'live', 'v'].includes(parts[0])) {
        if (VIDEO_ID_RE.test(parts[1])) videoId = parts[1];
      }
    }
  }

  return { videoId, playlistId };
}

// Uses noembed.com for CORS-friendly title lookup without an API key.
export async function fetchVideoMetadata(videoId, fetchFn = fetch) {
  const fallback = { title: videoId, author: '' };
  if (!videoId || typeof fetchFn !== 'function') return fallback;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const target = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    const res = await fetchFn(`https://noembed.com/embed?url=${encodeURIComponent(target)}`, {
      signal: controller.signal
    });
    if (!res.ok) return fallback;
    const data = await res.json();
    if (data && typeof data.title === 'string' && data.title.trim()) {
      return {
        title: data.title.trim(),
        author: typeof data.author_name === 'string' ? data.author_name.trim() : ''
      };
    }
    return fallback;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

let ytApiPromise = null;

export function loadYouTubeAPI() {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('YouTube IFrame API requires a browser environment'));
  }
  if (window.YT && window.YT.Player) {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise((resolve, reject) => {
    const prevReady = window.onYouTubeIframeAPIReady;
    const timeout = setTimeout(() => {
      ytApiPromise = null;
      reject(new Error('Timed out loading YouTube IFrame API'));
    }, 15000);

    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timeout);
      if (typeof prevReady === 'function') {
        try { prevReady(); } catch { /* ignore */ }
      }
      resolve(window.YT);
    };

    if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.async = true;
      tag.onerror = () => {
        clearTimeout(timeout);
        ytApiPromise = null;
        reject(new Error('Failed to load YouTube IFrame API script'));
      };
      document.head.appendChild(tag);
    }
  });

  return ytApiPromise;
}

// Spins up a hidden player to read playlist video IDs client-side (requires public/unlisted playlist).
export async function expandPlaylist(playlistId, timeoutMs = 10000) {
  if (!playlistId) throw new Error('Missing playlist ID');
  const YT = await loadYouTubeAPI();

  const hostEl = document.createElement('div');
  const containerId = `yt-pl-probe-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  hostEl.id = containerId;
  hostEl.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
  document.body.appendChild(hostEl);

  let probe = null;
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Timed out reading playlist (it may be private or unavailable)'));
        }
      }, timeoutMs);

      const finish = (err, ids) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(ids);
      };

      probe = new YT.Player(containerId, {
        height: '1',
        width: '1',
        playerVars: {
          autoplay: 0,
          controls: 0,
          origin: window.location.origin
        },
        events: {
          onReady: (ev) => {
            try {
              ev.target.cuePlaylist({ listType: 'playlist', list: playlistId });
            } catch (err) {
              finish(err);
            }
          },
          onStateChange: (ev) => {
            if (ev.data === YT.PlayerState.CUED) {
              const list = ev.target.getPlaylist();
              if (Array.isArray(list) && list.length > 0) {
                finish(null, list);
              } else {
                finish(new Error('Playlist is empty or private'));
              }
            }
          },
          onError: () => {
            finish(new Error('Unable to load playlist (it may be private or invalid)'));
          }
        }
      });
    });
  } finally {
    try { probe?.destroy?.(); } catch { /* ignore */ }
    hostEl.remove();
  }
}
