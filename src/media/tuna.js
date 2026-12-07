import path from 'node:path';
import { tr } from '../i18n.js';
import {
  AUDIO_MIME_FROM_EXT,
  fetchValidatedAudio,
  sanitizeAudioBaseName
} from './httpMedia.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_LIMIT = 30;

const TUNA_PAGE_HOSTS = new Set(['tuna.voicemod.net']);
const TUNA_MEDIA_HOST_RE = /^[a-z0-9-]+\.voicemod\.net$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeTunaPageUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (!TUNA_PAGE_HOSTS.has(url.hostname.toLowerCase())) return null;
  url.protocol = 'https:';
  return url.toString();
}

export function extractTunaSoundId(raw) {
  const safe = normalizeTunaPageUrl(raw);
  if (!safe) return null;
  const match = /^\/(?:[a-z]{2}\/)?sound\/([^/]+)\/?$/i.exec(new URL(safe).pathname);
  if (!match) return null;
  return UUID_RE.test(match[1]) ? match[1] : null;
}

export function normalizeTunaMediaUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!TUNA_MEDIA_HOST_RE.test(url.hostname)) return null;
  return url.toString();
}

export function normalizeTunaItem(raw) {
  if (!raw || typeof raw !== 'object' || raw.dmca) return null;
  const soundUrl = normalizeTunaMediaUrl(raw.path) || normalizeTunaMediaUrl(raw.oggPath);
  if (!soundUrl) return null;

  const id = String(raw.id || '').trim();
  const name = String(raw.title || '').replace(/\s+/g, ' ').trim() || 'Tuna Sound';
  const ext = path.extname(new URL(soundUrl).pathname).toLowerCase() || '.mp3';
  const durationMs = Number(raw.properties?.duration || 0);
  const durationSec = durationMs > 0 ? Math.round((durationMs / 1000) * 10) / 10 : 0;
  const thumbnailUrl = normalizeTunaMediaUrl(raw.thumbnailS || raw.imagePath || '') || '';
  const slug = `tuna-${id || sanitizeAudioBaseName(name, 'sound')}`;

  return {
    id,
    slug,
    source: 'tuna',
    name,
    category: String(raw.category || '').trim(),
    durationSec,
    thumbnailUrl,
    soundUrl,
    pageUrl: normalizeTunaPageUrl(raw.permalink) || (id ? `https://tuna.voicemod.net/sound/${encodeURIComponent(id)}` : ''),
    fileName: `${sanitizeAudioBaseName(name, 'tuna-sound')}${ext}`,
    mimeType: AUDIO_MIME_FROM_EXT[ext] || 'audio/mpeg'
  };
}

/**
 * Busca sonidos en Voicemod Tuna o resuelve un enlace `https://tuna.voicemod.net/sound/<uuid>`.
 */
export async function searchTuna({ query = '', limit = DEFAULT_LIMIT, fetchImpl = fetch } = {}) {
  const rawQuery = String(query || '').trim();
  const maxItems = Math.max(1, Math.min(50, Number(limit) || DEFAULT_LIMIT));
  const soundId = extractTunaSoundId(rawQuery);

  const apiUrl = soundId
    ? `https://tuna-api.voicemod.net/v1/sounds?ids=${encodeURIComponent(soundId)}`
    : `https://tuna-api.voicemod.net/v1/sounds/search?search=${encodeURIComponent(rawQuery)}&size=${maxItems}&page=1`;

  const res = await fetchImpl(apiUrl, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  });
  if (!res.ok) {
    const err = new Error(tr(`Voicemod Tuna respondió con HTTP ${res.status}.`, `Voicemod Tuna returned HTTP ${res.status}.`));
    err.statusCode = res.status === 404 ? 404 : 502;
    throw err;
  }

  const data = await res.json();
  const rawItems = Array.isArray(data?.items) ? data.items : [];
  const items = [];
  for (const entry of rawItems) {
    const item = normalizeTunaItem(entry);
    if (item) {
      items.push(item);
      if (items.length >= maxItems) break;
    }
  }

  return { query: rawQuery, items };
}

export async function downloadTunaMedia({ url, title = '', fetchImpl = fetch } = {}) {
  const safeUrl = normalizeTunaMediaUrl(url);
  if (!safeUrl) {
    const err = new Error(tr('La URL de Voicemod Tuna no es válida.', 'Invalid Voicemod Tuna audio URL.'));
    err.statusCode = 400;
    throw err;
  }
  return fetchValidatedAudio({
    safeUrl,
    title,
    fallbackExt: '.mp3',
    fallbackName: 'tuna-sound',
    serviceLabel: 'Voicemod Tuna',
    userAgent: USER_AGENT,
    fetchImpl
  });
}
