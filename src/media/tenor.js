import path from 'node:path';
import { tr } from '../i18n.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const DEFAULT_LIMIT = 40;

const TENOR_PAGE_HOSTS = new Set(['tenor.com', 'www.tenor.com', 'tenor.co', 'www.tenor.co']);
const TENOR_MEDIA_HOSTS = new Set([
  'media.tenor.com',
  'media1.tenor.com',
  'c.tenor.com',
  'media.tenor.co',
  'media1.tenor.co'
]);

const STORE_CACHE_RE = /<script\b[^>]*id=["']store-cache["'][^>]*>([\s\S]*?)<\/script>/i;

const EXT_FROM_MIME = Object.freeze({
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/png': '.png',
  'video/mp4': '.mp4',
  'video/webm': '.webm'
});

const MIME_FROM_EXT = Object.freeze({
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
});

/** Devuelve la URL normalizada si apunta a una página de Tenor por http(s); si no, null. */
export function normalizeTenorPageUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (!TENOR_PAGE_HOSTS.has(url.hostname.toLowerCase())) return null;
  url.protocol = 'https:';
  return url.toString();
}

/** Valida que una URL de descarga pertenezca al CDN oficial de Tenor por HTTPS. */
export function normalizeTenorMediaUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!TENOR_MEDIA_HOSTS.has(url.hostname.toLowerCase())) return null;
  return url.toString();
}

export function buildTenorSearchUrl(query, { type = 'stickers' } = {}) {
  const clean = String(query || '').trim() || 'trending';
  const slug = clean.replace(/\s+/g, '-');
  const encoded = encodeURIComponent(slug);
  const suffix = type === 'gifs' ? '' : '?format=stickers';
  return `https://tenor.com/search/${encoded}-gifs${suffix}`;
}

export function extractStoreCache(html) {
  const match = STORE_CACHE_RE.exec(String(html || ''));
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function sanitizeFileBase(text, fallback) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || fallback;
}

function pickFormat(formats, keys) {
  for (const key of keys) {
    const entry = formats?.[key];
    if (entry?.url && normalizeTenorMediaUrl(entry.url)) {
      return { key, ...entry };
    }
  }
  return null;
}

export function normalizeTenorItem(item, { type = 'stickers' } = {}) {
  if (!item || typeof item !== 'object') return null;
  const formats = item.media_formats || {};
  const flags = Array.isArray(item.flags) ? item.flags : [];
  const isSticker = flags.includes('sticker') || Boolean(formats.webp_transparent || formats.gif_transparent);
  const isStatic = flags.includes('static');

  const preview = pickFormat(formats, [
    'tinywebp_transparent',
    'tinygif_transparent',
    'tinywebp',
    'tinygif',
    'gifpreview',
    'webp_transparent',
    'gif_transparent',
    'webp',
    'gif'
  ]);

  const source = isSticker
    ? isStatic
      ? pickFormat(formats, ['webp_transparent', 'gifpreview', 'gif_transparent', 'webp', 'gif'])
      : pickFormat(formats, ['webp_transparent', 'gif_transparent', 'webp', 'gif', 'mp4'])
    : type === 'gifs'
      ? pickFormat(formats, ['gif', 'mp4', 'webp', 'mediumgif', 'tinygif'])
      : pickFormat(formats, ['webp_transparent', 'gif_transparent', 'gif', 'webp', 'mp4']);

  if (!preview || !source) return null;

  const id = String(item.id || '').trim();
  const title =
    String(item.content_description || item.h1_title || item.title || '')
      .replace(/\s+/g, ' ')
      .trim() || `tenor-${id || 'sticker'}`;
  const ext = path.extname(new URL(source.url).pathname).toLowerCase() || '.webp';
  const baseName = sanitizeFileBase(title, id ? `tenor-${id}` : 'tenor-sticker');

  return {
    id,
    title,
    isSticker,
    isStatic,
    itemUrl: normalizeTenorPageUrl(item.itemurl || item.url) || '',
    previewUrl: preview.url,
    importUrl: source.url,
    fileName: `${baseName}${ext}`,
    mimeType: MIME_FROM_EXT[ext] || 'image/webp',
    dims: Array.isArray(source.dims) ? source.dims : Array.isArray(preview.dims) ? preview.dims : null,
    duration: Number(source.duration || 0),
    sizeBytes: Number(source.size || 0)
  };
}

async function fetchText(url, fetchImpl) {
  const res = await fetchImpl(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9'
    },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  });
  if (!res.ok) {
    throw new Error(tr(`Tenor respondió con HTTP ${res.status}.`, `Tenor returned HTTP ${res.status}.`));
  }
  return res.text();
}

/**
 * Busca stickers o GIFs en Tenor (o resuelve un enlace `https://tenor.com/view/...`).
 */
export async function searchTenor({ query = '', type = 'stickers', limit = DEFAULT_LIMIT, fetchImpl = fetch } = {}) {
  const kind = type === 'gifs' ? 'gifs' : 'stickers';
  const rawQuery = String(query || '').trim();
  const pageUrl = normalizeTenorPageUrl(rawQuery);
  const targetUrl = pageUrl || buildTenorSearchUrl(rawQuery, { type: kind });

  const html = await fetchText(targetUrl, fetchImpl);
  const store = extractStoreCache(html);
  if (!store) {
    throw new Error(tr('No se pudieron leer los resultados de Tenor.', 'Could not read results from Tenor.'));
  }

  let rawItems = [];
  if (pageUrl && store.gifs?.byId && Object.keys(store.gifs.byId).length) {
    rawItems = Object.values(store.gifs.byId);
  } else {
    const buckets = Object.values(store.universal?.search || {});
    for (const bucket of buckets) {
      if (Array.isArray(bucket?.results) && bucket.results.length) {
        rawItems = bucket.results;
        break;
      }
    }
    if (!rawItems.length && store.gifs?.byId) {
      rawItems = Object.values(store.gifs.byId);
    }
  }

  const maxItems = Math.max(1, Math.min(50, Number(limit) || DEFAULT_LIMIT));
  const items = [];
  for (const raw of rawItems) {
    const normalized = normalizeTenorItem(raw, { type: kind });
    if (normalized) {
      items.push(normalized);
      if (items.length >= maxItems) break;
    }
  }

  const suggestionBuckets = Object.values(store.searchSuggestions || {});
  const suggestions = Array.isArray(suggestionBuckets[0]?.results)
    ? suggestionBuckets[0].results.slice(0, 8).map((s) => String(s))
    : [];

  return {
    query: rawQuery,
    type: kind,
    items,
    suggestions
  };
}

/**
 * Descarga un archivo multimedia desde el CDN de Tenor validando host, protocolo y tamaño.
 */
export async function downloadTenorMedia({ url, title = '', fetchImpl = fetch } = {}) {
  const safeUrl = normalizeTenorMediaUrl(url);
  if (!safeUrl) {
    const err = new Error(tr('La URL de Tenor no es válida.', 'Invalid Tenor media URL.'));
    err.statusCode = 400;
    throw err;
  }

  const res = await fetchImpl(safeUrl, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  });
  if (!res.ok) {
    const err = new Error(tr(`No se pudo descargar de Tenor (HTTP ${res.status}).`, `Could not download from Tenor (HTTP ${res.status}).`));
    err.statusCode = res.status >= 400 && res.status < 500 ? 404 : 502;
    throw err;
  }

  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > MAX_MEDIA_BYTES) {
    const err = new Error(tr('El archivo de Tenor supera el límite de tamaño.', 'The Tenor file exceeds the size limit.'));
    err.statusCode = 413;
    throw err;
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_MEDIA_BYTES) {
    const err = new Error(tr('El archivo de Tenor está vacío o es demasiado grande.', 'The Tenor file is empty or too large.'));
    err.statusCode = buffer.length ? 413 : 502;
    throw err;
  }

  const rawType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const urlExt = path.extname(new URL(safeUrl).pathname).toLowerCase();
  const ext = EXT_FROM_MIME[rawType] || (MIME_FROM_EXT[urlExt] ? urlExt : '.webp');
  const contentType = MIME_FROM_EXT[ext] || 'image/webp';
  const baseName = sanitizeFileBase(title || path.basename(urlExt ? new URL(safeUrl).pathname : '', urlExt), 'tenor-sticker');

  return {
    buffer,
    contentType,
    fileName: `${baseName}${ext}`
  };
}
