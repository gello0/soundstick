import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { LIMITS, TMP_DIR, ensureDataDirs, truncateText } from '../config.js';
import { tr } from '../i18n.js';
import { encodeStickerAudio } from './audio.js';
import { encodeStickerVisual } from './sticker.js';
import { buildWhatsAppExif, parseEmojiList, parseWebp } from './webp.js';

const SAFE_JOB_ID = /^[a-zA-Z0-9_-]{1,80}$/;

/**
 * Pipeline completo: construye `.ogg` (Opus 48kHz + waveform + sha256) y `.webp` (512x512 animado
 * con EXIF de WhatsApp incluyendo `sound-sha256`), validando ambos archivos.
 *
 * `onProgress(stage, extra)` recibe las etapas: audio, exif, visual, visual-sample, visual-encode, verify.
 */
export async function buildSoundSticker({
  visualPath,
  audioPath = null,
  outDir = null,
  options = {},
  onProgress = null
}) {
  ensureDataDirs();
  // El id acaba formando parte de una ruta: solo se aceptan caracteres seguros.
  const jobId = SAFE_JOB_ID.test(String(options.id || ''))
    ? String(options.id)
    : `stk_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const workDir = outDir || path.join(TMP_DIR, jobId);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    return await runBuild({ jobId, workDir, visualPath, audioPath, options, onProgress });
  } catch (err) {
    // Si falla, no dejar archivos a medias en data/tmp (si el directorio lo gestiona el llamador, se respeta)
    if (!outDir) fs.rmSync(workDir, { recursive: true, force: true });
    throw err;
  }
}

async function runBuild({ jobId, workDir, visualPath, audioPath, options, onProgress }) {
  const report = (stage, extra = {}) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress(stage, extra);
      } catch {
        // Un fallo al notificar progreso nunca debe romper la construcción
      }
    }
  };

  const oggPath = path.join(workDir, 'audio.ogg');
  const webpPath = path.join(workDir, 'sticker.webp');

  const audioSource = audioPath || visualPath;
  const maxStickerBytes = Math.min(
    LIMITS.MAX_STICKER_BYTES_HARD,
    Math.max(150 * 1024, (Number(options.maxStickerKb) || 500) * 1024)
  );

  // 1. Codificar audio primero para obtener su SHA-256 sin cifrar y duración exacta
  report('audio');
  const audioInfo = await encodeStickerAudio(audioSource, oggPath, {
    startSec: options.audioStartSec ?? (audioPath ? 0 : options.visualStartSec ?? 0),
    durationSec: options.audioDurationSec ?? (audioPath ? null : options.visualDurationSec ?? null),
    stereo: Boolean(options.stereo),
    volume: options.volume ?? 1.0,
    fadeMs: options.fadeMs ?? 8,
    leadMs: options.leadMs ?? 0,
    maxBytes: LIMITS.MAX_AUDIO_BYTES
  });

  // 2. Construir bloque EXIF de WhatsApp con `sound-sha256`
  report('exif');
  const emojis = parseEmojiList(options.emoji || '🔊');
  const exifBuffer = buildWhatsAppExif({
    packName: options.packName ?? 'SoundStick Studio',
    publisher: options.publisher ?? 'SoundStick',
    emojis,
    soundSha256: audioInfo.sha256Base64
  });

  // 3. Codificar visual (imagen, GIF o video) a WebP animado 512x512 + EXIF
  report('visual');
  const visualInfo = await encodeStickerVisual(visualPath, webpPath, {
    onProgress: report,
    startSec: options.visualStartSec ?? 0,
    durationSec: options.visualDurationSec ?? null,
    audioDurationSec: audioInfo.duration,
    syncMode: options.syncMode || (audioPath ? 'loop' : 'trim'),
    fitMode: options.fitMode || 'contain',
    cropRect: options.cropRect || null,
    speed: options.speed ?? 1,
    gifEffect: options.gifEffect || 'normal',
    exifBuffer,
    maxBytes: maxStickerBytes,
    maxFrames: LIMITS.MAX_FRAMES
  });

  // 4. Verificación final del WebP generado
  report('verify');
  const webpCheck = parseWebp(fs.readFileSync(webpPath));
  if (!webpCheck || !webpCheck.animated) {
    throw new Error(tr('La verificación del WebP falló: el sticker resultante no es un WebP animado válido.', 'WebP check failed: the result is not a valid animated WebP.'));
  }
  if (webpCheck.exifJson?.['sound-sha256'] !== audioInfo.sha256Base64) {
    throw new Error(tr('La verificación EXIF falló: `sound-sha256` no coincide con el audio.', 'EXIF check failed: `sound-sha256` does not match the audio.'));
  }

  return {
    id: jobId,
    workDir,
    webpPath,
    oggPath,
    title: truncateText(options.title || '', 80) || `Sticker ${new Date().toLocaleTimeString('es-ES')}`,
    packName: options.packName ?? 'SoundStick Studio',
    publisher: options.publisher ?? 'SoundStick',
    emoji: emojis[0] || '🔊',
    emojis,
    visual: {
      width: visualInfo.width,
      height: visualInfo.height,
      sizeBytes: visualInfo.sizeBytes,
      animated: visualInfo.animated,
      frames: visualInfo.frames,
      duration: visualInfo.duration,
      fps: visualInfo.fps,
      quality: visualInfo.quality,
      sourceKind: visualInfo.sourceKind
    },
    audio: {
      sizeBytes: audioInfo.sizeBytes,
      duration: audioInfo.duration,
      seconds: audioInfo.seconds,
      channels: audioInfo.channels,
      kbps: audioInfo.kbps,
      mimetype: audioInfo.mimetype,
      sha256Base64: audioInfo.sha256Base64,
      waveform: audioInfo.waveform
    },
    verified: {
      exifSoundSha256Match: true,
      webpUnderBudget: visualInfo.sizeBytes <= maxStickerBytes,
      audioUnderLimit: audioInfo.sizeBytes <= LIMITS.MAX_AUDIO_BYTES
    }
  };
}
