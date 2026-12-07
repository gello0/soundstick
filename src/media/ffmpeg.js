import fs from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { tr } from '../i18n.js';
import { parseWebp } from './webp.js';

const execFileAsync = promisify(execFile);

const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_PATH || 'ffprobe';

const DEFAULT_TIMEOUT_MS = 120_000;

export async function checkFfmpeg() {
  try {
    const [ff, fp] = await Promise.all([
      execFileAsync(FFMPEG_BIN, ['-version'], { timeout: 10_000 }),
      execFileAsync(FFPROBE_BIN, ['-version'], { timeout: 10_000 })
    ]);
    return {
      ok: true,
      ffmpeg: ff.stdout.split(/\r?\n/)[0] || 'ffmpeg',
      ffprobe: fp.stdout.split(/\r?\n/)[0] || 'ffprobe'
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message || 'FFmpeg no encontrado en PATH'
    };
  }
}

const encoderCache = new Map();

/** Indica si el FFmpeg instalado incluye un encoder (resultado cacheado). */
export function hasEncoder(name) {
  if (!encoderCache.has(name)) {
    encoderCache.set(
      name,
      execFileAsync(FFMPEG_BIN, ['-hide_banner', '-h', `encoder=${name}`], { timeout: 10_000 })
        .then(({ stdout }) => !/is not recognized|Unknown encoder/i.test(stdout))
        .catch(() => false)
    );
  }
  return encoderCache.get(name);
}

export async function runFfmpeg(args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(
      FFMPEG_BIN,
      ['-hide_banner', '-loglevel', 'error', '-y', ...args],
      { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }
    );
    return { stdout, stderr };
  } catch (err) {
    const detail = (err.stderr || err.message || '').trim();
    throw new Error(tr(`FFmpeg falló: ${detail.slice(0, 400)}`, `FFmpeg failed: ${detail.slice(0, 400)}`));
  }
}

export function runFfmpegToBuffer(args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      FFMPEG_BIN,
      ['-hide_banner', '-loglevel', 'error', ...args],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const outChunks = [];
    const errChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill('SIGKILL');
      reject(new Error(tr(`FFmpeg excedió el tiempo límite (${timeoutMs} ms)`, `FFmpeg timed out (${timeoutMs} ms)`)));
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => outChunks.push(chunk));
    proc.stderr.on('data', (chunk) => errChunks.push(chunk));
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(tr(`No se pudo ejecutar FFmpeg: ${err.message}`, `Could not run FFmpeg: ${err.message}`)));
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const msg = Buffer.concat(errChunks).toString('utf8').trim();
        reject(new Error(tr(`FFmpeg terminó con código ${code}: ${msg.slice(0, 400)}`, `FFmpeg exited with code ${code}: ${msg.slice(0, 400)}`)));
        return;
      }
      resolve(Buffer.concat(outChunks));
    });
  });
}

function parseFraction(str) {
  if (!str || str === '0/0') return null;
  const parts = String(str).split('/');
  if (parts.length === 2) {
    const n = Number(parts[0]);
    const d = Number(parts[1]);
    return d > 0 ? n / d : null;
  }
  const v = Number(str);
  return Number.isFinite(v) && v > 0 ? v : null;
}

const STILL_CODECS = new Set(['png', 'mjpeg', 'bmp', 'tiff', 'jpeg2000', 'heic', 'avif']);

export async function probeMedia(filePath) {
  const { stdout } = await execFileAsync(
    FFPROBE_BIN,
    [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath
    ],
    { timeout: 20_000, maxBuffer: 5 * 1024 * 1024 }
  );

  const data = JSON.parse(stdout || '{}');
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const format = data.format || {};

  // Ignore attached cover art (disposition.attached_pic === 1) when picking main video stream
  const videoStream = streams.find(
    (s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1)
  );
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const formatDuration = Number(format.duration);
  const videoDuration = videoStream ? Number(videoStream.duration) : NaN;
  const audioDuration = audioStream ? Number(audioStream.duration) : NaN;
  let duration = [formatDuration, videoDuration, audioDuration].find(
    (d) => Number.isFinite(d) && d > 0
  ) || 0;

  const formatName = String(format.format_name || '').toLowerCase();
  const codecName = String(videoStream?.codec_name || '').toLowerCase();
  let nbFrames = Number(videoStream?.nb_frames || 0);

  if (videoStream && (codecName === 'webp' || codecName === 'webp_anim' || formatName.includes('webp')) && (duration <= 0 || nbFrames <= 1)) {
    try {
      const webp = parseWebp(fs.readFileSync(filePath));
      if (webp?.animated) {
        if (webp.duration > 0) duration = webp.duration;
        if (webp.frames > 0) nbFrames = webp.frames;
      }
    } catch {
      // Ignore fallback errors; keep ffprobe metadata
    }
  }

  let isStaticImage = false;
  if (videoStream && !audioStream) {
    if (
      STILL_CODECS.has(codecName) ||
      formatName.includes('image2') ||
      formatName.includes('_pipe') ||
      (codecName === 'webp' && duration <= 0.05 && nbFrames <= 1) ||
      (codecName === 'gif' && nbFrames === 1)
    ) {
      isStaticImage = true;
    }
  }

  return {
    formatName,
    duration,
    sizeBytes: Number(format.size || 0),
    hasVideo: Boolean(videoStream),
    isStaticImage,
    video: videoStream
      ? {
          codec: codecName,
          width: Number(videoStream.width || 0),
          height: Number(videoStream.height || 0),
          fps: parseFraction(videoStream.avg_frame_rate) || parseFraction(videoStream.r_frame_rate) || 0,
          frames: nbFrames
        }
      : null,
    hasAudio: Boolean(audioStream),
    audio: audioStream
      ? {
          codec: String(audioStream.codec_name || '').toLowerCase(),
          channels: Number(audioStream.channels || 1),
          sampleRate: Number(audioStream.sample_rate || 48000),
          duration: Number.isFinite(audioDuration) && audioDuration > 0 ? audioDuration : duration
        }
      : null
  };
}
