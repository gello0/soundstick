import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getLanguage, setLanguage } from './i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

// Carpeta de datos local (sesión de WhatsApp, biblioteca, ajustes). Se puede mover con SOUNDSTICK_DATA_DIR.
export const DATA_DIR = process.env.SOUNDSTICK_DATA_DIR
  ? path.resolve(process.env.SOUNDSTICK_DATA_DIR)
  : path.join(ROOT_DIR, 'data');
export const AUTH_DIR = path.join(DATA_DIR, 'auth');
export const LIBRARY_DIR = path.join(DATA_DIR, 'library');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');
export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
export const CONTACTS_FILE = path.join(DATA_DIR, 'contacts.json');

export const SERVER_HOST = process.env.HOST || '127.0.0.1';
export const SERVER_PORT = Number(process.env.PORT || 3456);

export const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

export const LIMITS = Object.freeze({
  STICKER_SIZE: 512,
  DEFAULT_MAX_STICKER_BYTES: 500 * 1024, // 500 KB (compatible con Android, iOS y Web)
  MAX_STICKER_BYTES_HARD: 960 * 1024,    // WhatsApp rechaza >= ~1 MB (HTTP 413)
  MAX_AUDIO_BYTES: 950 * 1000,           // WhatsApp Web no reproduce >= 1,000,000 bytes
  MAX_UPLOAD_BYTES: 80 * 1024 * 1024,    // 80 MB por archivo subido
  MAX_DURATION_SECONDS: 30,
  DEFAULT_MAX_DURATION_SECONDS: 10,
  MAX_FRAMES: 180,
  MIN_FRAME_MS: 8
});

export function ensureDataDirs() {
  for (const dir of [DATA_DIR, AUTH_DIR, LIBRARY_DIR, TMP_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Elimina restos de `data/tmp` más antiguos que `maxAgeMs` (trabajos interrumpidos por un cierre brusco).
 */
export function cleanupStaleTmp(maxAgeMs = 60 * 60 * 1000) {
  let removed = 0;
  try {
    const now = Date.now();
    for (const entry of fs.readdirSync(TMP_DIR)) {
      const full = path.join(TMP_DIR, entry);
      try {
        if (now - fs.statSync(full).mtimeMs > maxAgeMs) {
          fs.rmSync(full, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // Ignorar entradas que desaparecen o están bloqueadas
      }
    }
  } catch {
    // TMP_DIR aún no existe
  }
  return removed;
}

/**
 * Recorta texto por puntos de código (no por unidades UTF-16) para no partir emojis por la mitad.
 */
export function truncateText(value, maxChars) {
  const chars = Array.from(String(value ?? '').trim());
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : chars.join('');
}

export const DEFAULT_SETTINGS = Object.freeze({
  packName: 'SoundStick Studio',
  publisher: 'SoundStick',
  emoji: '🔊',
  stereo: false,
  maxStickerKb: 500,
  autoBotSelfChat: false,
  autoBotCommand: '!sticker',
  language: '',
  aiProvider: 'local',
  aiBaseUrl: '',
  aiModel: '',
  aiApiKey: ''
});

function sanitizeHttpUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function publicSettings(settings = loadSettings()) {
  const { aiApiKey, ...rest } = settings;
  return {
    ...rest,
    hasAiApiKey: Boolean(aiApiKey)
  };
}

export function loadSettings() {
  ensureDataDirs();
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
      if (parsed.language) setLanguage(parsed.language);
      return { ...DEFAULT_SETTINGS, ...parsed, language: parsed.language || getLanguage() };
    }
  } catch {
    // Fallback to defaults if corrupted
  }
  return { ...DEFAULT_SETTINGS, language: getLanguage() };
}

export function saveSettings(patch = {}) {
  ensureDataDirs();
  const current = loadSettings();
  const aiProvider = ['local', 'gemini', 'openai'].includes(patch.aiProvider)
    ? patch.aiProvider
    : current.aiProvider || 'local';
  const nextApiKey =
    patch.clearAiApiKey === true
      ? ''
      : typeof patch.aiApiKey === 'string' && patch.aiApiKey.trim()
        ? patch.aiApiKey.trim().slice(0, 512)
        : current.aiApiKey || '';

  const next = {
    packName: truncateText(patch.packName ?? current.packName, 64),
    publisher: truncateText(patch.publisher ?? current.publisher, 64),
    emoji: truncateText(patch.emoji ?? current.emoji, 12) || '🔊',
    stereo: Boolean(patch.stereo ?? current.stereo),
    maxStickerKb: Math.max(200, Math.min(950, Number(patch.maxStickerKb ?? current.maxStickerKb) || 500)),
    autoBotSelfChat: Boolean(patch.autoBotSelfChat ?? current.autoBotSelfChat),
    autoBotCommand: truncateText(patch.autoBotCommand ?? current.autoBotCommand, 32),
    language: ['es', 'en'].includes(patch.language) ? patch.language : current.language || '',
    aiProvider,
    aiBaseUrl: patch.aiBaseUrl !== undefined ? sanitizeHttpUrl(patch.aiBaseUrl) : current.aiBaseUrl || '',
    aiModel: truncateText(patch.aiModel ?? current.aiModel, 100),
    aiApiKey: nextApiKey
  };
  if (next.language) setLanguage(next.language);
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}
