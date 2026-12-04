import { ROOM_ALPHABET } from './config.js';

export { ROOM_ALPHABET };
const ALPHABET_SET = new Set(ROOM_ALPHABET);

export function generateRoomCode(randomBytesFn) {
  const bytes = randomBytesFn
    ? randomBytesFn(8)
    : crypto.getRandomValues(new Uint8Array(8));

  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  }
  return `${out.slice(0, 4)}-${out.slice(4, 8)}`;
}

export function normalizeRoomCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase().replace(/[\s-]+/g, '');
  if (cleaned.length !== 8) return null;
  for (const ch of cleaned) {
    if (!ALPHABET_SET.has(ch)) return null;
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}`;
}

export function getRoomCodeFromSearch(search = '') {
  const query = typeof search === 'string' ? search : '';
  const params = new URLSearchParams(query);
  const raw = params.get('room');
  return raw ? normalizeRoomCode(raw) : null;
}

export function buildInviteUrl(currentHref, code) {
  const normalized = normalizeRoomCode(code);
  if (!normalized) {
    throw new Error(`Invalid room code: ${code}`);
  }
  const url = new URL(currentHref);
  url.search = `?room=${normalized}`;
  url.hash = '';
  return url.toString();
}
