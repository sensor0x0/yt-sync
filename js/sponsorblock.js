const segmentCache = new Map();

export function clearSponsorCache() {
  segmentCache.clear();
}

export async function sha256Prefix(videoId, length = 4) {
  const bytes = new TextEncoder().encode(videoId);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length);
}

// Queries SponsorBlock via 4-char hash prefix so the server never sees the exact video ID.
export async function fetchSponsorSegments(videoId, { fetchFn = fetch, timeoutMs = 5000 } = {}) {
  if (!videoId || typeof fetchFn !== 'function') return [];
  if (segmentCache.has(videoId)) return segmentCache.get(videoId);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const prefix = await sha256Prefix(videoId, 4);
    const categories = encodeURIComponent(JSON.stringify(['sponsor']));
    const actionTypes = encodeURIComponent(JSON.stringify(['skip']));
    const url = `https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=${categories}&actionTypes=${actionTypes}`;

    const res = await fetchFn(url, { signal: controller.signal });
    if (res.status === 404) {
      segmentCache.set(videoId, []);
      return [];
    }
    if (!res.ok) return [];

    const data = await res.json();
    const match = Array.isArray(data) ? data.find((entry) => entry && entry.videoID === videoId) : null;
    const rawSegments = Array.isArray(match?.segments) ? match.segments : [];

    const parsed = rawSegments
      .map((s) => ({
        uuid: String(s.UUID || ''),
        start: Array.isArray(s.segment) ? Number(s.segment[0]) : NaN,
        end: Array.isArray(s.segment) ? Number(s.segment[1]) : NaN
      }))
      .filter((s) => s.uuid && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end - s.start >= 0.5)
      .sort((a, b) => a.start - b.start);

    segmentCache.set(videoId, parsed);
    return parsed;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function findActiveSegment(segments, mediaTimeSec, skippedUuids = new Set()) {
  if (!Array.isArray(segments) || segments.length === 0) return null;
  for (const seg of segments) {
    if (skippedUuids.has(seg.uuid)) continue;
    if (mediaTimeSec >= seg.start && mediaTimeSec < seg.end - 0.5) {
      return seg;
    }
  }
  return null;
}
