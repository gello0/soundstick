import path from 'node:path';
import { tr } from '../i18n.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const DEFAULT_LIMIT = 30;

const MYINSTANTS_HOSTS = new Set(['www.myinstants.com', 'myinstants.com']);

const EXT_FROM_MIME = Object.freeze({
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/webm': '.webm'
});

const MIME_FROM_EXT = Object.freeze({
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm'
});

export function normalizeHexColor(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^#/, '');
  return /^[0-9a-f]{6}$/i.test(clean) ? `#${clean.toLowerCase()}` : '#e03131';
}

/** Devuelve la URL normalizada si es un enlace válido de myinstants.com; si no, null. */
export function normalizeMyinstantsPageUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (!MYINSTANTS_HOSTS.has(url.hostname.toLowerCase())) return null;
  url.protocol = 'https:';
  return url.toString();
}

/** Extrae el slug si la URL apunta a una ficha `/instant/<slug>/` de myinstants.com. */
export function extractInstantSlug(raw) {
  const safe = normalizeMyinstantsPageUrl(raw);
  if (!safe) return null;
  const pathname = new URL(safe).pathname;
  const match = /^\/(?:[a-z]{2}\/)?instant\/([a-zA-Z0-9._-]+)\/?$/i.exec(pathname);
  return match ? match[1] : null;
}

/** Valida que una URL de audio pertenezca a `/media/sounds/...` en myinstants.com por HTTPS. */
export function normalizeMyinstantsMediaUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (!MYINSTANTS_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (!url.pathname.startsWith('/media/sounds/')) return null;
  url.protocol = 'https:';
  return url.toString();
}

function sanitizeFileBase(text, fallback = 'myinstants-sound') {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || fallback;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

export function normalizeMyinstantsItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const soundUrl = normalizeMyinstantsMediaUrl(raw.sound);
  if (!soundUrl) return null;

  const name = String(raw.name || raw.title || '').replace(/\s+/g, ' ').trim() || 'Sound';
  const slug = String(raw.slug || '').trim() || sanitizeFileBase(name, 'sound');
  const ext = path.extname(new URL(soundUrl).pathname).toLowerCase() || '.mp3';
  const baseName = sanitizeFileBase(name, slug);

  return {
    slug,
    source: 'myinstants',
    name,
    color: normalizeHexColor(raw.color),
    soundUrl,
    pageUrl: `https://www.myinstants.com/en/instant/${encodeURIComponent(slug)}/`,
    fileName: `${baseName}${ext}`,
    mimeType: MIME_FROM_EXT[ext] || 'audio/mpeg'
  };
}

/** Extrae botones de sonido de las páginas HTML de tendencias de Myinstants. */
export function parseMyinstantsHtml(html) {
  const items = [];
  const blocks = String(html || '').split('<div class="instant">').slice(1);
  for (const block of blocks) {
    const playMatch = /onclick=["']play\('([^']+)',\s*'[^']*',\s*'([^']*)'\)/i.exec(block);
    if (!playMatch) continue;
    const relSound = playMatch[1];
    const slug = playMatch[2];
    const colorMatch = /background-color:\s*(#[0-9a-f]{3,8})/i.exec(block);
    const titleMatch = /class=["']instant-link[^"']*["'][^>]*>([\s\S]*?)<\/a>/i.exec(block);
    const soundUrl = relSound.startsWith('/') ? `https://www.myinstants.com${relSound}` : relSound;
    const normalized = normalizeMyinstantsItem({
      name: titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')) : slug,
      slug,
      sound: soundUrl,
      color: colorMatch ? colorMatch[1] : undefined
    });
    if (normalized) items.push(normalized);
  }
  return items;
}

async function fetchWithHeaders(url, fetchImpl, accept) {
  const res = await fetchImpl(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: accept
    },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  });
  if (!res.ok) {
    const err = new Error(tr(`Myinstants respondió con HTTP ${res.status}.`, `Myinstants returned HTTP ${res.status}.`));
    err.statusCode = res.status === 404 ? 404 : 502;
    throw err;
  }
  return res;
}

/**
 * Busca sonidos en Myinstants, lista los populares si la búsqueda está vacía
 * o resuelve un enlace directo `https://www.myinstants.com/.../instant/<slug>/`.
 */
export async function searchMyinstants({ query = '', limit = DEFAULT_LIMIT, fetchImpl = fetch } = {}) {
  const rawQuery = String(query || '').trim();
  const maxItems = Math.max(1, Math.min(50, Number(limit) || DEFAULT_LIMIT));
  const directSlug = extractInstantSlug(rawQuery);

  if (directSlug) {
    const res = await fetchWithHeaders(
      `https://www.myinstants.com/api/v1/instants/${encodeURIComponent(directSlug)}/?format=json`,
      fetchImpl,
      'application/json'
    );
    const data = await res.json();
    const item = normalizeMyinstantsItem(data);
    return {
      query: rawQuery,
      items: item ? [item] : []
    };
  }

  if (!rawQuery) {
    try {
      const res = await fetchWithHeaders(
        'https://www.myinstants.com/en/index/us/',
        fetchImpl,
        'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
      );
      const html = await res.text();
      const trending = parseMyinstantsHtml(html).slice(0, maxItems);
      if (trending.length) {
        return { query: '', items: trending };
      }
    } catch {
      // Fallback to JSON endpoint if trending HTML fails
    }
  }

  const params = new URLSearchParams({ format: 'json' });
  if (rawQuery) params.set('name', rawQuery);
  const res = await fetchWithHeaders(
    `https://www.myinstants.com/api/v1/instants/?${params.toString()}`,
    fetchImpl,
    'application/json'
  );
  const data = await res.json();
  const rawResults = Array.isArray(data?.results) ? data.results : [];
  const items = [];
  for (const entry of rawResults) {
    const item = normalizeMyinstantsItem(entry);
    if (item) {
      items.push(item);
      if (items.length >= maxItems) break;
    }
  }

  return {
    query: rawQuery,
    items
  };
}

/**
 * Descarga un archivo de audio desde Myinstants validando host, ruta y tamaño.
 */
export async function downloadMyinstantsMedia({ url, title = '', fetchImpl = fetch } = {}) {
  const safeUrl = normalizeMyinstantsMediaUrl(url);
  if (!safeUrl) {
    const err = new Error(tr('La URL de Myinstants no es válida.', 'Invalid Myinstants audio URL.'));
    err.statusCode = 400;
    throw err;
  }

  const res = await fetchImpl(safeUrl, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  });
  if (!res.ok) {
    const err = new Error(tr(`No se pudo descargar de Myinstants (HTTP ${res.status}).`, `Could not download from Myinstants (HTTP ${res.status}).`));
    err.statusCode = res.status >= 400 && res.status < 500 ? 404 : 502;
    throw err;
  }

  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > MAX_AUDIO_BYTES) {
    const err = new Error(tr('El audio de Myinstants supera el límite de tamaño.', 'The Myinstants audio exceeds the size limit.'));
    err.statusCode = 413;
    throw err;
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_AUDIO_BYTES) {
    const err = new Error(tr('El audio de Myinstants está vacío o es demasiado grande.', 'The Myinstants audio is empty or too large.'));
    err.statusCode = buffer.length ? 413 : 502;
    throw err;
  }

  const rawType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const urlExt = path.extname(new URL(safeUrl).pathname).toLowerCase();
  const ext = EXT_FROM_MIME[rawType] || (MIME_FROM_EXT[urlExt] ? urlExt : '.mp3');
  const contentType = MIME_FROM_EXT[ext] || 'audio/mpeg';
  const baseName = sanitizeFileBase(title || path.basename(new URL(safeUrl).pathname, urlExt), 'myinstants-sound');

  return {
    buffer,
    contentType,
    fileName: `${baseName}${ext}`
  };
}
