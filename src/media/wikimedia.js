import path from 'node:path';
import { tr } from '../i18n.js';
import {
  AUDIO_MIME_FROM_EXT,
  DEFAULT_USER_AGENT,
  fetchValidatedAudio,
  sanitizeAudioBaseName
} from './httpMedia.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_LIMIT = 24;
const MAX_SOURCE_BYTES = 15 * 1024 * 1024;

const WIKIMEDIA_PAGE_HOSTS = new Set(['commons.wikimedia.org']);
const WIKIMEDIA_MEDIA_HOSTS = new Set(['upload.wikimedia.org']);

export function normalizeWikimediaPageUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (!WIKIMEDIA_PAGE_HOSTS.has(url.hostname.toLowerCase())) return null;
  url.protocol = 'https:';
  return url.toString();
}

export function extractWikimediaFileTitle(raw) {
  const safe = normalizeWikimediaPageUrl(raw);
  if (!safe) return null;
  const pathname = decodeURIComponent(new URL(safe).pathname);
  const match = /^\/wiki\/(File:.+)$/i.exec(pathname);
  return match ? match[1].replace(/_/g, ' ') : null;
}

export function normalizeWikimediaMediaUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!WIKIMEDIA_MEDIA_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (!url.pathname.startsWith('/wikipedia/commons/')) return null;
  // Quitar parámetros UTM si vienen en la respuesta de imageinfo
  url.search = '';
  return url.toString();
}

function cleanWikiTitle(fileTitle) {
  return String(fileTitle || '')
    .replace(/^File:/i, '')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeWikimediaPage(page) {
  const info = Array.isArray(page?.imageinfo) ? page.imageinfo[0] : null;
  if (!info?.url) return null;
  if (Number(info.size || 0) > MAX_SOURCE_BYTES) return null;

  const soundUrl = normalizeWikimediaMediaUrl(info.url);
  if (!soundUrl) return null;

  const ext = path.extname(new URL(soundUrl).pathname).toLowerCase() || '.ogg';
  if (!AUDIO_MIME_FROM_EXT[ext]) return null;

  const name = cleanWikiTitle(page.title) || 'Wikimedia Sound';
  const durationSec = Number(info.duration || 0) > 0 ? Math.round(Number(info.duration) * 10) / 10 : 0;
  const slug = `wm-${page.pageid || sanitizeAudioBaseName(name, 'sound')}`;

  return {
    id: String(page.pageid || slug),
    slug,
    source: 'wikimedia',
    name,
    durationSec,
    soundUrl,
    pageUrl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(String(page.title || '').replace(/ /g, '_'))}`,
    fileName: `${sanitizeAudioBaseName(name, 'wikimedia-sound')}${ext}`,
    mimeType: AUDIO_MIME_FROM_EXT[ext] || 'audio/ogg'
  };
}

/**
 * Busca efectos de sonido libres en Wikimedia Commons o resuelve una URL `/wiki/File:...`.
 */
export async function searchWikimediaAudio({ query = '', limit = DEFAULT_LIMIT, fetchImpl = fetch } = {}) {
  const rawQuery = String(query || '').trim();
  const maxItems = Math.max(1, Math.min(40, Number(limit) || DEFAULT_LIMIT));
  const fileTitle = extractWikimediaFileTitle(rawQuery);

  const params = new URLSearchParams({
    action: 'query',
    prop: 'imageinfo',
    iiprop: 'url|mime|size',
    format: 'json'
  });

  if (fileTitle) {
    params.set('titles', fileTitle);
  } else {
    const searchTerm = rawQuery ? `filetype:audio ${rawQuery}` : 'filetype:audio sound effect';
    params.set('generator', 'search');
    params.set('gsrnamespace', '6');
    params.set('gsrsearch', searchTerm);
    params.set('gsrlimit', String(maxItems));
  }

  const res = await fetchImpl(`https://commons.wikimedia.org/w/api.php?${params.toString()}`, {
    headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  });
  if (!res.ok) {
    const err = new Error(tr(`Wikimedia Commons respondió con HTTP ${res.status}.`, `Wikimedia Commons returned HTTP ${res.status}.`));
    err.statusCode = res.status === 404 ? 404 : 502;
    throw err;
  }

  const data = await res.json();
  const pages = Object.values(data?.query?.pages || {});
  pages.sort((a, b) => (a.index ?? 999) - (b.index ?? 999));

  const items = [];
  for (const page of pages) {
    const item = normalizeWikimediaPage(page);
    if (item) {
      items.push(item);
      if (items.length >= maxItems) break;
    }
  }

  return { query: rawQuery, items };
}

export async function downloadWikimediaMedia({ url, title = '', fetchImpl = fetch } = {}) {
  const safeUrl = normalizeWikimediaMediaUrl(url);
  if (!safeUrl) {
    const err = new Error(tr('La URL de Wikimedia no es válida.', 'Invalid Wikimedia audio URL.'));
    err.statusCode = 400;
    throw err;
  }
  return fetchValidatedAudio({
    safeUrl,
    title,
    fallbackExt: '.ogg',
    fallbackName: 'wikimedia-sound',
    serviceLabel: 'Wikimedia Commons',
    fetchImpl
  });
}
