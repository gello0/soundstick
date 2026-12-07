import path from 'node:path';
import { tr } from '../i18n.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const DEFAULT_LIMIT = 36;

const GIPHY_PAGE_HOSTS = new Set(['giphy.com', 'www.giphy.com']);
const GIPHY_MEDIA_HOST_RE = /^(?:media\d*|i)\.giphy\.com$/i;

const MIME_FROM_EXT = Object.freeze({
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.png': 'image/png'
});

const EXT_FROM_MIME = Object.freeze({
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'image/png': '.png'
});

export function normalizeGiphyPageUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (!GIPHY_PAGE_HOSTS.has(url.hostname.toLowerCase())) return null;
  url.protocol = 'https:';
  return url.toString();
}

export function normalizeGiphyMediaUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!GIPHY_MEDIA_HOST_RE.test(url.hostname)) return null;
  return url.toString();
}

export function buildGiphySearchUrl(query, { type = 'gifs' } = {}) {
  const clean = String(query || '').trim() || 'trending';
  const slug = clean.replace(/\s+/g, '-');
  const encoded = encodeURIComponent(slug);
  return type === 'stickers'
    ? `https://giphy.com/search/${encoded}?type=stickers`
    : `https://giphy.com/search/${encoded}`;
}

function sanitizeFileBase(text, fallback = 'giphy') {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || fallback;
}

/** Extrae objetos de GIF/sticker desde los chunks RSC (`self.__next_f.push`) de GIPHY. */
export function extractGiphyObjects(html) {
  const chunks = [];
  const pushRe = /self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g;
  let pm;
  while ((pm = pushRe.exec(String(html || ''))) !== null) {
    try {
      chunks.push(JSON.parse(`"${pm[1]}"`));
    } catch {
      // ignore malformed chunk
    }
  }
  const joined = chunks.join('');
  if (!joined) return [];

  const items = [];
  const seen = new Set();
  const idRe = /"type":"gif","id":"([a-zA-Z0-9]+)"/g;
  let m;
  while ((m = idRe.exec(joined)) !== null) {
    let start = m.index;
    while (start > 0 && joined[start] !== '{') start--;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < joined.length; i++) {
      const ch = joined[i];
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        continue;
      }
      if (!inStr) {
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
    }
    if (end !== -1) {
      try {
        const obj = JSON.parse(joined.slice(start, end));
        if (obj?.id && obj?.images?.original && !seen.has(obj.id)) {
          seen.add(obj.id);
          items.push(obj);
        }
      } catch {
        // ignore unparseable snippet
      }
    }
  }
  return items;
}

export function normalizeGiphyItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const images = raw.images || {};
  const orig = images.original || {};
  const small = images.fixed_height_small || images.fixed_width_small || images.downsized || orig;

  const previewUrl =
    normalizeGiphyMediaUrl(small.webp) ||
    normalizeGiphyMediaUrl(small.url) ||
    normalizeGiphyMediaUrl(orig.webp) ||
    normalizeGiphyMediaUrl(orig.url);
  const importUrl =
    normalizeGiphyMediaUrl(orig.webp) ||
    normalizeGiphyMediaUrl(orig.url) ||
    normalizeGiphyMediaUrl(orig.mp4) ||
    previewUrl;

  if (!previewUrl || !importUrl) return null;

  const id = String(raw.id || '').trim();
  const isSticker = Boolean(Number(raw.is_sticker));
  const frames = Number(orig.frames || 0);
  const isStatic = frames === 1;
  const title =
    String(raw.title || '')
      .replace(/\s+/g, ' ')
      .trim() || `GIPHY ${id}`;
  const ext = path.extname(new URL(importUrl).pathname).toLowerCase() || '.webp';
  const width = Number(orig.width || small.width || 0);
  const height = Number(orig.height || small.height || 0);

  return {
    id: `giphy-${id}`,
    source: 'giphy',
    title,
    isSticker,
    isStatic,
    itemUrl: normalizeGiphyPageUrl(raw.url) || '',
    previewUrl,
    importUrl,
    fileName: `${sanitizeFileBase(title, `giphy-${id}`)}${ext}`,
    mimeType: MIME_FROM_EXT[ext] || 'image/webp',
    dims: width && height ? [width, height] : null,
    duration: frames > 1 ? Math.round((frames / 15) * 10) / 10 : 0,
    sizeBytes: Number(orig.webp_size || orig.size || 0)
  };
}

/**
 * Busca GIFs o stickers en GIPHY o resuelve un enlace directo `https://giphy.com/...`.
 */
export async function searchGiphy({ query = '', type = 'gifs', limit = DEFAULT_LIMIT, fetchImpl = fetch } = {}) {
  const kind = type === 'stickers' ? 'stickers' : 'gifs';
  const rawQuery = String(query || '').trim();
  const pageUrl = normalizeGiphyPageUrl(rawQuery);
  const targetUrl = pageUrl || buildGiphySearchUrl(rawQuery, { type: kind });

  const res = await fetchImpl(targetUrl, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9'
    },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  });
  if (!res.ok) {
    throw new Error(tr(`GIPHY respondió con HTTP ${res.status}.`, `GIPHY returned HTTP ${res.status}.`));
  }

  const html = await res.text();
  const rawObjects = extractGiphyObjects(html);
  const normalized = rawObjects.map(normalizeGiphyItem).filter(Boolean);
  if (kind === 'stickers' && !pageUrl) {
    normalized.sort((a, b) => Number(b.isSticker) - Number(a.isSticker));
  }

  const maxItems = Math.max(1, Math.min(50, Number(limit) || DEFAULT_LIMIT));
  return {
    query: rawQuery,
    type: kind,
    items: normalized.slice(0, maxItems),
    suggestions: []
  };
}

export async function downloadGiphyMedia({ url, title = '', fetchImpl = fetch } = {}) {
  const safeUrl = normalizeGiphyMediaUrl(url);
  if (!safeUrl) {
    const err = new Error(tr('La URL de GIPHY no es válida.', 'Invalid GIPHY media URL.'));
    err.statusCode = 400;
    throw err;
  }

  const res = await fetchImpl(safeUrl, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  });
  if (!res.ok) {
    const err = new Error(tr(`No se pudo descargar de GIPHY (HTTP ${res.status}).`, `Could not download from GIPHY (HTTP ${res.status}).`));
    err.statusCode = res.status >= 400 && res.status < 500 ? 404 : 502;
    throw err;
  }

  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > MAX_MEDIA_BYTES) {
    const err = new Error(tr('El archivo de GIPHY supera el límite de tamaño.', 'The GIPHY file exceeds the size limit.'));
    err.statusCode = 413;
    throw err;
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_MEDIA_BYTES) {
    const err = new Error(tr('El archivo de GIPHY está vacío o es demasiado grande.', 'The GIPHY file is empty or too large.'));
    err.statusCode = buffer.length ? 413 : 502;
    throw err;
  }

  const rawType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const urlExt = path.extname(new URL(safeUrl).pathname).toLowerCase();
  const ext = EXT_FROM_MIME[rawType] || (MIME_FROM_EXT[urlExt] ? urlExt : '.webp');
  const contentType = MIME_FROM_EXT[ext] || 'image/webp';
  const baseName = sanitizeFileBase(title || path.basename(new URL(safeUrl).pathname, urlExt), 'giphy-gif');

  return {
    buffer,
    contentType,
    fileName: `${baseName}${ext}`
  };
}
