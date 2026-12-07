import path from 'node:path';
import { tr } from '../i18n.js';

export const DEFAULT_USER_AGENT =
  'SoundStickStudio/1.0 (+https://github.com/RaymonDev/soundstick)';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;

export const AUDIO_EXT_FROM_MIME = Object.freeze({
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'application/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/webm': '.webm'
});

export const AUDIO_MIME_FROM_EXT = Object.freeze({
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm'
});

export function sanitizeAudioBaseName(text, fallback = 'sound') {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || fallback;
}

/**
 * Descarga un archivo de audio validando URL, código HTTP, tamaño máximo y extensión.
 */
export async function fetchValidatedAudio({
  safeUrl,
  title = '',
  fallbackExt = '.mp3',
  fallbackName = 'sound',
  serviceLabel = 'Audio',
  userAgent = DEFAULT_USER_AGENT,
  maxBytes = DEFAULT_MAX_BYTES,
  fetchImpl = fetch
}) {
  const res = await fetchImpl(safeUrl, {
    headers: { 'User-Agent': userAgent },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  });
  if (!res.ok) {
    const err = new Error(
      tr(`No se pudo descargar de ${serviceLabel} (HTTP ${res.status}).`, `Could not download from ${serviceLabel} (HTTP ${res.status}).`)
    );
    err.statusCode = res.status >= 400 && res.status < 500 ? 404 : 502;
    throw err;
  }

  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > maxBytes) {
    const err = new Error(
      tr(`El audio de ${serviceLabel} supera el límite de tamaño.`, `The ${serviceLabel} audio exceeds the size limit.`)
    );
    err.statusCode = 413;
    throw err;
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length || buffer.length > maxBytes) {
    const err = new Error(
      tr(`El audio de ${serviceLabel} está vacío o es demasiado grande.`, `The ${serviceLabel} audio is empty or too large.`)
    );
    err.statusCode = buffer.length ? 413 : 502;
    throw err;
  }

  const rawType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const urlPath = new URL(safeUrl).pathname;
  const urlExt = path.extname(urlPath).toLowerCase();
  const ext = (AUDIO_MIME_FROM_EXT[urlExt] ? urlExt : '') || AUDIO_EXT_FROM_MIME[rawType] || fallbackExt;
  const contentType = AUDIO_MIME_FROM_EXT[ext] || 'audio/mpeg';
  const baseName = sanitizeAudioBaseName(title || path.basename(urlPath, urlExt), fallbackName);

  return {
    buffer,
    contentType,
    fileName: `${baseName}${ext}`
  };
}
