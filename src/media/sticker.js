import fs from 'node:fs';
import os from 'node:os';
import { LIMITS } from '../config.js';
import { tr } from '../i18n.js';
import { runFfmpeg, probeMedia, hasEncoder } from './ffmpeg.js';
import { parseWebp, injectExifIntoWebp, buildAnimatedWebpFromStill } from './webp.js';

const STICKER_SIZE = LIMITS.STICKER_SIZE;
const SHORT_CLIP_SECONDS = 6;
// libwebp_anim (WebPAnimEncoder) solo guarda lo que cambia entre cuadros: ~3× menos peso
// que codificar cada cuadro entero con libwebp, así que caben el doble de FPS en 500 KB.
const VIDEO_ENCODER = 'libwebp_anim';
const FALLBACK_ENCODER = 'libwebp';
const DIRECT_ENCODE = Object.freeze({ fps: 20, quality: 55 });
const FPS_LADDER = Object.freeze([20, 15, 12, 10, 8, 6, 5]);
const QUALITY_LADDER = Object.freeze([75, 60, 45, 32, 22, 14, 8, 4]);
// Preferencias en orden: primero fluidez con buena calidad, luego se cede de forma gradual
const PLAN_TIERS = Object.freeze([
  { minFps: 15, minQuality: 60 },
  { minFps: 12, minQuality: 45 },
  { minFps: 8, minQuality: 32 },
  { minFps: 0, minQuality: 14 }
]);
// Con codificación entre cuadros, el coste crece menos que linealmente con los FPS
const FPS_COST_EXPONENT = 0.8;
const COMPRESSION_LEVEL = 3;
const SAMPLE_COMPRESSION_LEVEL = 1;
const BUDGET_RATIO = 0.94;
const MAX_FULL_ENCODES = 4;
const SAMPLE = Object.freeze({ windows: 3, windowSeconds: 2, fps: 12 });

const CROP_ALIGN = Object.freeze({
  center: '(iw-ow)/2:(ih-oh)/2',
  cover: '(iw-ow)/2:(ih-oh)/2',
  top: '(iw-ow)/2:0',
  bottom: '(iw-ow)/2:ih-oh',
  left: '0:(ih-oh)/2',
  right: 'iw-ow:(ih-oh)/2'
});

/**
 * Construye la cadena de filtros FFmpeg para llevar el video/imagen a 512x512 RGBA.
 */
export function buildVisualFilter({
  fps = null,
  fitMode = 'contain',
  cropRect = null,
  freezeExtraSec = 0
} = {}) {
  const parts = [];

  if (fps) {
    parts.push(`fps=${fps}`);
  }

  // Recorte manual normalizado (0..1) si el usuario eligió una región
  if (
    cropRect &&
    Number.isFinite(cropRect.w) &&
    Number.isFinite(cropRect.h) &&
    cropRect.w > 0.05 &&
    cropRect.h > 0.05
  ) {
    const x = Math.max(0, Math.min(0.95, Number(cropRect.x) || 0));
    const y = Math.max(0, Math.min(0.95, Number(cropRect.y) || 0));
    const w = Math.max(0.05, Math.min(1 - x, Number(cropRect.w)));
    const h = Math.max(0.05, Math.min(1 - y, Number(cropRect.h)));
    parts.push(
      `crop=trunc(iw*${w.toFixed(4)}/2)*2:trunc(ih*${h.toFixed(4)}/2)*2:trunc(iw*${x.toFixed(4)}):trunc(ih*${y.toFixed(4)})`
    );
  }

  const align = CROP_ALIGN[fitMode];
  if (align) {
    parts.push(
      `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase`,
      `crop=${STICKER_SIZE}:${STICKER_SIZE}:${align}`,
      'format=rgba'
    );
  } else {
    parts.push(
      `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease`,
      'format=rgba',
      `pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
    );
  }

  if (freezeExtraSec > 0.05) {
    parts.push(`tpad=stop_mode=clone:stop_duration=${freezeExtraSec.toFixed(3)}`);
  }

  return parts.join(',');
}

function sampleWindows(duration, count = SAMPLE.windows, windowSeconds = SAMPLE.windowSeconds) {
  if (duration <= count * windowSeconds) return [{ start: 0, end: duration }];
  return Array.from({ length: count }, (_, i) => {
    const start = ((duration - windowSeconds) * (i + 0.5)) / count;
    return { start, end: start + windowSeconds };
  });
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker)
  );
  return results;
}

function planEncoding({ duration, bytesPerFrame, budgetBytes, maxFrames }) {
  const allowedFps = FPS_LADDER.filter((fps) => fps * duration <= maxFrames);
  const fpsOptions = allowedFps.length ? allowedFps : [FPS_LADDER[FPS_LADDER.length - 1]];
  const qualities = QUALITY_LADDER.filter((q) => Number.isFinite(bytesPerFrame[q]));
  const predict = (fps, q) =>
    Math.round(bytesPerFrame[q] * SAMPLE.fps * duration * (fps / SAMPLE.fps) ** FPS_COST_EXPONENT);

  for (const { minFps, minQuality } of PLAN_TIERS) {
    for (const fps of fpsOptions) {
      if (fps < minFps) break;
      for (const quality of qualities) {
        if (quality < minQuality) break;
        const predictedBytes = predict(fps, quality);
        if (predictedBytes <= budgetBytes) {
          return { fps, quality, predictedBytes, fitsBudget: true };
        }
      }
    }
  }

  const fps = fpsOptions[fpsOptions.length - 1];
  for (const quality of qualities) {
    const predictedBytes = predict(fps, quality);
    if (predictedBytes <= budgetBytes) {
      return { fps, quality, predictedBytes, fitsBudget: true };
    }
  }
  const quality = qualities[qualities.length - 1] ?? QUALITY_LADDER[QUALITY_LADDER.length - 1];
  return { fps, quality, predictedBytes: predict(fps, quality), fitsBudget: false };
}

function lighterSetting({ fps, quality }) {
  const lowerQuality = QUALITY_LADDER.find((q) => q < quality);
  const lowerFps = FPS_LADDER.find((f) => f < fps);
  if (lowerQuality !== undefined && quality > 32) return { fps, quality: lowerQuality };
  if (lowerFps !== undefined) return { fps: lowerFps, quality };
  if (lowerQuality !== undefined) return { fps, quality: lowerQuality };
  return null;
}

async function encodeStillImageToAnimatedSticker(
  inputPath,
  outputWebpPath,
  { fitMode, cropRect, durationMs, exifBuffer, maxBytes }
) {
  const tmpStill = `${outputWebpPath}.still.webp`;
  const qualities = [88, 75, 60, 45, 30, 18];
  const vf = buildVisualFilter({ fps: null, fitMode, cropRect });

  try {
    let bestBuf = null;
    let bestQuality = qualities[0];

    for (const q of qualities) {
      bestQuality = q;
      await runFfmpeg([
        '-i', inputPath,
        '-frames:v', '1',
        '-vf', vf,
        '-c:v', 'libwebp',
        '-lossless', '0',
        '-q:v', String(q),
        '-compression_level', '5',
        tmpStill
      ]);

      const stillBuf = fs.readFileSync(tmpStill);
      const animBuf = buildAnimatedWebpFromStill(stillBuf, {
        durationMs,
        exifBuffer,
        maxBytes
      });
      bestBuf = animBuf;
      if (animBuf.length <= maxBytes) break;
    }

    fs.writeFileSync(outputWebpPath, bestBuf);
    const info = parseWebp(bestBuf);

    return {
      webpPath: outputWebpPath,
      sizeBytes: bestBuf.length,
      width: info?.width || STICKER_SIZE,
      height: info?.height || STICKER_SIZE,
      animated: Boolean(info?.animated),
      frames: info?.frames || 1,
      duration: Number((info?.duration || durationMs / 1000).toFixed(3)),
      fps: null,
      quality: bestQuality,
      sourceKind: 'image'
    };
  } finally {
    fs.rmSync(tmpStill, { force: true });
  }
}

/**
 * Convierte imagen fija, GIF o video en un WebP animado 512x512 con EXIF de WhatsApp
 * optimizado automáticamente para mantenerse por debajo de `maxBytes`.
 */
export async function encodeStickerVisual(
  inputPath,
  outputWebpPath,
  {
    startSec = 0,
    durationSec = null,
    audioDurationSec = null,
    syncMode = 'keep', // 'keep' | 'loop' | 'freeze' | 'trim'
    fitMode = 'contain',
    cropRect = null,
    speed = 1,
    gifEffect = 'normal', // 'normal' | 'reverse' | 'boomerang'
    exifBuffer = null,
    maxBytes = LIMITS.DEFAULT_MAX_STICKER_BYTES,
    maxFrames = LIMITS.MAX_FRAMES,
    onProgress = null
  } = {}
) {
  const report = (stage, extra) => {
    if (typeof onProgress === 'function') onProgress(stage, extra);
  };
  const probe = await probeMedia(inputPath);
  if (!probe.hasVideo) {
    throw new Error(tr('El archivo visual no contiene imagen ni video válido.', 'The visual file has no valid image or video.'));
  }

  const exifReserve = (exifBuffer ? exifBuffer.length : 0) + 1024;
  const maxVisualBytes = Math.max(64 * 1024, maxBytes - exifReserve);

  // Caso 1: Imagen fija -> WebP animado válido que dura lo mismo que el audio
  if (probe.isStaticImage) {
    const targetMs = Math.round(
      Math.max(1, Math.min(LIMITS.MAX_DURATION_SECONDS, audioDurationSec || durationSec || 3)) * 1000
    );
    return encodeStillImageToAnimatedSticker(inputPath, outputWebpPath, {
      fitMode,
      cropRect,
      durationMs: targetMs,
      exifBuffer,
      maxBytes
    });
  }

  // Caso 2: Video o GIF / WebP animado
  const sourceDur = probe.duration > 0 ? probe.duration : 3;
  const safeStart = Math.max(0, Number(startSec) || 0);
  const availDur = Math.max(0.25, sourceDur - safeStart);
  const safeSpeed = Math.max(0.5, Math.min(2.0, Number(speed) || 1));
  const safeEffect = ['reverse', 'boomerang'].includes(gifEffect) ? gifEffect : 'normal';
  const hasSpeedChange = Math.abs(safeSpeed - 1) > 0.01;

  const rawClipDur = durationSec && Number(durationSec) > 0
    ? Math.min(Number(durationSec), availDur, LIMITS.MAX_DURATION_SECONDS)
    : Math.min(availDur, LIMITS.DEFAULT_MAX_DURATION_SECONDS);

  let clipDur = Math.max(0.25, rawClipDur / safeSpeed);
  if (safeEffect === 'boomerang') {
    clipDur = Math.min(LIMITS.MAX_DURATION_SECONDS, clipDur * 2);
  }

  let targetDur = clipDur;
  let loopInput = false;
  let freezeExtraSec = 0;

  if (audioDurationSec && audioDurationSec > 0) {
    if (syncMode === 'loop') {
      targetDur = Math.min(audioDurationSec, LIMITS.MAX_DURATION_SECONDS);
      if (clipDur + 0.08 < targetDur) {
        loopInput = true;
      }
    } else if (syncMode === 'freeze') {
      targetDur = Math.min(audioDurationSec, LIMITS.MAX_DURATION_SECONDS);
      if (clipDur + 0.08 < targetDur) {
        freezeExtraSec = targetDur - clipDur;
      }
    } else if (syncMode === 'trim') {
      targetDur = Math.min(clipDur, audioDurationSec, LIMITS.MAX_DURATION_SECONDS);
    }
  }
  targetDur = Math.max(0.25, targetDur);

  // Preparar fuente recortada si hay velocidad/efecto o loop sobre un sub-tramo específico
  let effectiveInput = inputPath;
  let effectiveStart = safeStart;
  const tmpLoopSlice = `${outputWebpPath}.slice.mkv`;
  let createdSlice = false;

  try {
    const needsSlice =
      safeEffect !== 'normal' ||
      hasSpeedChange ||
      (loopInput && (probe.formatName.includes('webp') || safeStart > 0.01 || rawClipDur < sourceDur - 0.1));
    if (needsSlice) {
      const sliceArgs = [];
      if (safeStart > 0) sliceArgs.push('-ss', safeStart.toFixed(3));
      if (safeStart > 0 || rawClipDur < sourceDur - 0.1) sliceArgs.push('-t', rawClipDur.toFixed(3));
      sliceArgs.push('-i', inputPath, '-an');
      const speedFilter = hasSpeedChange ? `setpts=PTS/${safeSpeed.toFixed(3)},` : '';
      if (safeEffect === 'boomerang') {
        sliceArgs.push(
          '-filter_complex',
          `[0:v]format=rgba,${speedFilter}setpts=PTS-STARTPTS,split[a][b];[b]reverse,setpts=PTS-STARTPTS[r];[a][r]concat=n=2:v=1[v]`,
          '-map', '[v]'
        );
      } else if (safeEffect === 'reverse') {
        sliceArgs.push('-vf', `format=rgba,${speedFilter}reverse,setpts=PTS-STARTPTS`);
      } else if (hasSpeedChange) {
        sliceArgs.push('-vf', `format=rgba,setpts=PTS/${safeSpeed.toFixed(3)},setpts=PTS-STARTPTS`);
      } else {
        sliceArgs.push('-vf', 'format=rgba');
      }
      sliceArgs.push('-c:v', 'ffv1', tmpLoopSlice);
      await runFfmpeg(sliceArgs);
      effectiveInput = tmpLoopSlice;
      effectiveStart = 0;
      createdSlice = true;
    }

    const encoder = (await hasEncoder(VIDEO_ENCODER)) ? VIDEO_ENCODER : FALLBACK_ENCODER;

    const encodePass = async (outPath, { fps, quality }) => {
      const args = [];
      if (loopInput) args.push('-stream_loop', '-1');
      if (effectiveStart > 0) args.push('-ss', effectiveStart.toFixed(3));
      args.push(
        '-i', effectiveInput,
        '-t', targetDur.toFixed(3),
        '-an',
        '-vf', buildVisualFilter({ fps, fitMode, cropRect, freezeExtraSec }),
        '-c:v', encoder,
        '-lossless', '0',
        '-q:v', String(quality),
        '-compression_level', String(COMPRESSION_LEVEL),
        '-loop', '0',
        outPath
      );
      await runFfmpeg(args);
      return fs.statSync(outPath).size;
    };

    const sourceFps = probe.video?.fps > 0 ? Math.max(8, Math.round(probe.video.fps * safeSpeed)) : DIRECT_ENCODE.fps;
    const directSetting = { fps: Math.min(DIRECT_ENCODE.fps, sourceFps), quality: DIRECT_ENCODE.quality };
    let chosen = { ...directSetting, bytes: Infinity };
    let encodes = 0;

    // Intento directo rápido para clips cortos (<= 6 s)
    if (targetDur <= SHORT_CLIP_SECONDS && directSetting.fps * targetDur <= maxFrames) {
      encodes++;
      const bytes = await encodePass(outputWebpPath, directSetting);
      chosen = { ...directSetting, bytes };
    }

    // Si superó el presupuesto o es un clip largo, muestrear costo por cuadro y planificar
    if (chosen.bytes > maxVisualBytes) {
      report('visual-sample');
      const samplePath = `${outputWebpPath}.sample.mkv`;
      try {
        const windows = sampleWindows(targetDur)
          .map(({ start, end }) => `between(t,${start.toFixed(3)},${end.toFixed(3)})`)
          .join('+');
        const sampleArgs = [];
        if (loopInput) sampleArgs.push('-stream_loop', '-1');
        if (effectiveStart > 0) sampleArgs.push('-ss', effectiveStart.toFixed(3));
        sampleArgs.push(
          '-i', effectiveInput,
          '-t', targetDur.toFixed(3),
          '-an',
          '-vf',
          `${buildVisualFilter({ fps: SAMPLE.fps, fitMode, cropRect, freezeExtraSec })},select='${windows}',setpts=N/(${SAMPLE.fps}*TB)`,
          '-c:v', 'ffv1',
          samplePath
        );
        await runFfmpeg(sampleArgs);

        const limit = Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length);
        const measurements = await mapWithConcurrency(QUALITY_LADDER, limit, async (q) => {
          const probeWebp = `${outputWebpPath}.q${q}.webp`;
          try {
            await runFfmpeg([
              '-i', samplePath,
              '-an',
              '-c:v', encoder,
              '-lossless', '0',
              '-q:v', String(q),
              '-compression_level', String(SAMPLE_COMPRESSION_LEVEL),
              '-loop', '0',
              probeWebp
            ]);
            const buf = fs.readFileSync(probeWebp);
            const winfo = parseWebp(buf);
            // libwebp_anim fusiona cuadros idénticos: contar por duración, no por cuadros guardados
            const sampledFrames = Math.round((winfo?.duration || 0) * SAMPLE.fps) || winfo?.frames || 1;
            return [q, buf.length / Math.max(1, sampledFrames)];
          } finally {
            fs.rmSync(probeWebp, { force: true });
          }
        });

        const bytesPerFrame = Object.fromEntries(measurements);
        let setting = planEncoding({
          duration: targetDur,
          bytesPerFrame,
          budgetBytes: maxVisualBytes * BUDGET_RATIO,
          maxFrames
        });

        let attempt = 0;
        while (setting && encodes < MAX_FULL_ENCODES + 1) {
          encodes++;
          attempt++;
          report('visual-encode', { attempt, fps: setting.fps, quality: setting.quality });
          const bytes = await encodePass(outputWebpPath, setting);
          chosen = { ...setting, bytes };
          if (bytes <= maxVisualBytes) break;
          setting = lighterSetting(setting);
        }
      } finally {
        fs.rmSync(samplePath, { force: true });
      }
    }

    // Inyectar EXIF de WhatsApp (incluye `sound-sha256`, paquete, autor, emojis)
    let finalBuf = fs.readFileSync(outputWebpPath);
    if (exifBuffer) {
      finalBuf = injectExifIntoWebp(finalBuf, exifBuffer);
      fs.writeFileSync(outputWebpPath, finalBuf);
    }

    if (finalBuf.length > LIMITS.MAX_STICKER_BYTES_HARD) {
      throw new Error(
        tr(`El sticker pesa ${(finalBuf.length / 1024).toFixed(1)} KB y excede el máximo de WhatsApp (~960 KB). Reduce la duración del tramo.`, `The sticker is ${(finalBuf.length / 1024).toFixed(1)} KB, over WhatsApp's maximum (~960 KB). Use a shorter segment.`)
      );
    }

    const info = parseWebp(finalBuf);
    return {
      webpPath: outputWebpPath,
      sizeBytes: finalBuf.length,
      width: info?.width || STICKER_SIZE,
      height: info?.height || STICKER_SIZE,
      animated: Boolean(info?.animated),
      frames: info?.frames || 0,
      duration: Number((info?.duration || targetDur).toFixed(3)),
      fps: chosen.fps,
      quality: chosen.quality,
      encodes,
      sourceKind: probe.formatName.includes('gif') ? 'gif' : 'video'
    };
  } finally {
    if (createdSlice) {
      fs.rmSync(tmpLoopSlice, { force: true });
    }
  }
}
