import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { runFfmpeg, probeMedia } from '../src/media/ffmpeg.js';
import { parseWebp } from '../src/media/webp.js';
import { buildSoundSticker } from '../src/media/builder.js';
import { normalizeYoutubeUrl, parseTimestamp } from '../src/media/youtube.js';
import {
  buildTenorSearchUrl,
  extractStoreCache,
  normalizeTenorItem,
  normalizeTenorMediaUrl,
  normalizeTenorPageUrl
} from '../src/media/tenor.js';
import {
  extractInstantSlug,
  normalizeMyinstantsItem,
  normalizeMyinstantsMediaUrl,
  normalizeMyinstantsPageUrl,
  parseMyinstantsHtml
} from '../src/media/myinstants.js';
import {
  planStickerLocal,
  planStickerWithAI,
  scoreSoundCandidate,
  scoreTenorCandidate
} from '../src/media/ai.js';
import {
  extractTunaSoundId,
  normalizeTunaItem,
  normalizeTunaMediaUrl
} from '../src/media/tuna.js';
import {
  extractWikimediaFileTitle,
  normalizeWikimediaMediaUrl,
  normalizeWikimediaPage
} from '../src/media/wikimedia.js';
import {
  buildGiphySearchUrl,
  extractGiphyObjects,
  normalizeGiphyItem,
  normalizeGiphyMediaUrl,
  normalizeGiphyPageUrl
} from '../src/media/giphy.js';

test('media pipeline: video with audio -> animated 512x512 WebP + Opus 48kHz + EXIF sound-sha256', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-media-'));
  const inputVideo = path.join(tmpDir, 'sample.mp4');
  const outDir = path.join(tmpDir, 'out_video');
  try {
    // Sintetizar video de 3 s con audio 440 Hz
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      '-shortest',
      inputVideo
    ]);

    const res = await buildSoundSticker({
      visualPath: inputVideo,
      outDir,
      options: {
        title: 'Prueba Video',
        packName: 'Pack Test',
        publisher: 'Tester',
        emoji: '🔥',
        visualStartSec: 0,
        visualDurationSec: 2.5,
        fitMode: 'contain',
        maxStickerKb: 500
      }
    });

    assert.equal(res.verified.exifSoundSha256Match, true);
    assert.equal(res.verified.webpUnderBudget, true);
    assert.equal(res.verified.audioUnderLimit, true);
    assert.equal(res.visual.width, 512);
    assert.equal(res.visual.height, 512);
    assert.equal(res.visual.animated, true);
    assert.ok(res.visual.sizeBytes <= 500 * 1024, `WebP excedió 500 KB: ${res.visual.sizeBytes}`);

    // Verificar SHA-256 exacto entre EXIF del WebP y bytes reales del OGG
    const oggBuf = fs.readFileSync(res.oggPath);
    const actualSha = crypto.createHash('sha256').update(oggBuf).digest('base64');
    const webpInfo = parseWebp(fs.readFileSync(res.webpPath));
    assert.equal(webpInfo.exifJson['sound-sha256'], actualSha);
    assert.equal(webpInfo.exifJson['sticker-pack-name'], 'Pack Test');

    // Verificar que el audio es Ogg/Opus 48 kHz mono sin streams extra
    const oggProbe = await probeMedia(res.oggPath);
    assert.equal(oggProbe.hasAudio, true);
    assert.equal(oggProbe.hasVideo, false);
    assert.equal(oggProbe.audio.codec, 'opus');
    assert.equal(oggProbe.audio.sampleRate, 48000);
    assert.equal(oggProbe.audio.channels, 1);

    // Verificar waveform de 64 barras en 0..100
    assert.equal(res.audio.waveform.length, 64);
    assert.equal(Math.max(...res.audio.waveform), 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('media pipeline: static PNG + stereo WAV -> 2-frame animated WebP + stereo Opus', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-img-'));
  const inputPng = path.join(tmpDir, 'pic.png');
  const inputWav = path.join(tmpDir, 'sound.wav');
  const outDir = path.join(tmpDir, 'out_img');
  try {
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0xff4466:s=400x260:d=0.1',
      '-frames:v', '1',
      inputPng
    ]);
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=523:duration=2.4',
      '-f', 'lavfi', '-i', 'sine=frequency=659:duration=2.4',
      '-filter_complex', '[0:a][1:a]amerge=inputs=2[a]',
      '-map', '[a]', '-ac', '2', '-ar', '48000',
      inputWav
    ]);

    const res = await buildSoundSticker({
      visualPath: inputPng,
      audioPath: inputWav,
      outDir,
      options: {
        title: 'Imagen Estéreo',
        fitMode: 'cover',
        stereo: true,
        audioDurationSec: 2.2
      }
    });

    assert.equal(res.visual.sourceKind, 'image');
    assert.equal(res.visual.animated, true);
    assert.equal(res.visual.width, 512);
    assert.equal(res.visual.height, 512);
    assert.equal(res.visual.frames, 2);
    assert.equal(res.audio.channels, 2);
    assert.equal(res.verified.exifSoundSha256Match, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('media pipeline: animated GIF + separate audio (loop) & >6s video triggers smart planner', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-edge-'));
  const gifFile = path.join(tmpDir, 'anim.gif');
  const audioFile = path.join(tmpDir, 'clip.wav');
  const longVideo = path.join(tmpDir, 'long.mp4');
  try {
    // GIF corto de 1.2 s
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc=size=200x200:rate=10:duration=1.2',
      gifFile
    ]);
    // Audio más largo de 3.2 s
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=330:duration=3.2',
      '-ar', '48000', '-ac', '1',
      audioFile
    ]);

    const looped = await buildSoundSticker({
      visualPath: gifFile,
      audioPath: audioFile,
      outDir: path.join(tmpDir, 'out_loop'),
      options: {
        syncMode: 'loop',
        audioDurationSec: 3.0,
        fitMode: 'contain'
      }
    });
    assert.equal(looped.visual.animated, true);
    assert.ok(looped.visual.duration >= 2.5, `GIF en loop debe acercarse a 3 s, fue ${looped.visual.duration}`);
    assert.equal(looped.verified.exifSoundSha256Match, true);

    const frozen = await buildSoundSticker({
      visualPath: gifFile,
      audioPath: audioFile,
      outDir: path.join(tmpDir, 'out_freeze'),
      options: {
        syncMode: 'freeze',
        audioDurationSec: 3.0
      }
    });
    assert.equal(frozen.visual.animated, true);
    assert.ok(frozen.visual.duration >= 2.5, `GIF freeze debe acercarse a 3 s, fue ${frozen.visual.duration}`);

    // Video ruidoso de 7 s para ejercitar el planificador de muestreo y ajuste < 500 KB
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=512x512:rate=20:duration=7',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-shortest',
      longVideo
    ]);
    const planned = await buildSoundSticker({
      visualPath: longVideo,
      outDir: path.join(tmpDir, 'out_long'),
      options: {
        visualDurationSec: 7,
        audioDurationSec: 7,
        maxStickerKb: 500
      }
    });
    assert.equal(planned.visual.animated, true);
    assert.ok(planned.visual.sizeBytes <= 500 * 1024, `Video largo debe caber en 500 KB, fue ${planned.visual.sizeBytes}`);
    assert.equal(planned.verified.exifSoundSha256Match, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('youtube: only accepts http(s) YouTube links', () => {
  assert.equal(normalizeYoutubeUrl('https://www.youtube.com/watch?v=abc123'), 'https://www.youtube.com/watch?v=abc123');
  assert.equal(normalizeYoutubeUrl(' https://youtu.be/abc123 '), 'https://youtu.be/abc123');
  assert.ok(normalizeYoutubeUrl('https://music.youtube.com/watch?v=abc123'));
  assert.equal(normalizeYoutubeUrl('https://evil.com/?u=youtube.com'), null);
  assert.equal(normalizeYoutubeUrl('https://youtube.com.evil.com/watch?v=x'), null);
  assert.equal(normalizeYoutubeUrl('file:///C:/secret.txt'), null);
  assert.equal(normalizeYoutubeUrl('--exec calc'), null);
  assert.equal(normalizeYoutubeUrl('https://user:pass@youtube.com/watch?v=x'), null);
});

test('youtube: parses optional timestamps', () => {
  assert.equal(parseTimestamp(''), null);
  assert.equal(parseTimestamp('83'), 83);
  assert.equal(parseTimestamp('1:23'), 83);
  assert.equal(parseTimestamp('1:02:03'), 3723);
  assert.equal(parseTimestamp('12.5'), 12.5);
  assert.ok(Number.isNaN(parseTimestamp('1:2:3:4')));
  assert.ok(Number.isNaN(parseTimestamp('abc')));
  assert.ok(Number.isNaN(parseTimestamp('-5')));
});

test('media probe: reads duration and frames from animated WebP', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-webp-probe-'));
  const animWebp = path.join(tmpDir, 'anim.webp');
  try {
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc=size=128x128:rate=10:duration=1.5',
      '-c:v', 'libwebp_anim', '-loop', '0',
      animWebp
    ]);
    const info = await probeMedia(animWebp);
    assert.equal(info.hasVideo, true);
    assert.equal(info.isStaticImage, false);
    assert.ok(info.duration >= 1.2 && info.duration <= 2.0, `Expected ~1.5s duration, got ${info.duration}`);
    assert.ok(info.video.frames >= 10, `Expected >=10 frames, got ${info.video.frames}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tenor: validates URLs, builds search URLs, and normalizes store-cache items', () => {
  assert.equal(
    normalizeTenorPageUrl('https://tenor.com/view/happy-cat-gif-12345'),
    'https://tenor.com/view/happy-cat-gif-12345'
  );
  assert.equal(normalizeTenorPageUrl('https://evil.com/view/abc'), null);
  assert.equal(normalizeTenorMediaUrl('https://media.tenor.com/abc/cat.webp'), 'https://media.tenor.com/abc/cat.webp');
  assert.equal(normalizeTenorMediaUrl('http://media.tenor.com/abc/cat.webp'), null);
  assert.equal(normalizeTenorMediaUrl('https://media.tenor.com.evil.com/cat.webp'), null);

  assert.equal(buildTenorSearchUrl('good morning', { type: 'stickers' }), 'https://tenor.com/search/good-morning-gifs?format=stickers');
  assert.equal(buildTenorSearchUrl('good morning', { type: 'gifs' }), 'https://tenor.com/search/good-morning-gifs');

  const store = extractStoreCache(
    '<html><script id="store-cache" type="text/x-cache">{"universal":{"search":{"k":{"results":[]}}}}</script></html>'
  );
  assert.ok(store?.universal?.search?.k);

  const normalized = normalizeTenorItem({
    id: '999',
    content_description: 'Dancing Cat Sticker',
    flags: ['sticker'],
    itemurl: 'https://tenor.com/view/dancing-cat-999',
    media_formats: {
      tinywebp_transparent: { url: 'https://media.tenor.com/x/tiny.webp', dims: [120, 120], duration: 2.4, size: 12000 },
      webp_transparent: { url: 'https://media.tenor.com/x/full.webp', dims: [400, 400], duration: 2.4, size: 84000 }
    }
  });
  assert.equal(normalized.id, '999');
  assert.equal(normalized.isSticker, true);
  assert.equal(normalized.isStatic, false);
  assert.equal(normalized.previewUrl, 'https://media.tenor.com/x/tiny.webp');
  assert.equal(normalized.importUrl, 'https://media.tenor.com/x/full.webp');
  assert.equal(normalized.fileName, 'dancing-cat-sticker.webp');
});

test('myinstants: validates URLs, extracts slugs, and parses trending HTML & API items', () => {
  assert.equal(
    normalizeMyinstantsPageUrl('https://www.myinstants.com/en/instant/vine-boom-sound-70972/'),
    'https://www.myinstants.com/en/instant/vine-boom-sound-70972/'
  );
  assert.equal(normalizeMyinstantsPageUrl('https://evil.com/en/instant/x/'), null);
  assert.equal(extractInstantSlug('https://www.myinstants.com/es/instant/bruh-123/'), 'bruh-123');
  assert.equal(
    normalizeMyinstantsMediaUrl('https://www.myinstants.com/media/sounds/vine-boom.mp3'),
    'https://www.myinstants.com/media/sounds/vine-boom.mp3'
  );
  assert.equal(normalizeMyinstantsMediaUrl('https://www.myinstants.com/en/instant/vine-boom/'), null);
  assert.equal(normalizeMyinstantsMediaUrl('https://evil.com/media/sounds/vine-boom.mp3'), null);

  const item = normalizeMyinstantsItem({
    name: 'VINE BOOM SOUND',
    slug: 'vine-boom-sound-70972',
    sound: 'https://www.myinstants.com/media/sounds/vine-boom.mp3',
    color: 'FF0000'
  });
  assert.equal(item.color, '#ff0000');
  assert.equal(item.fileName, 'vine-boom-sound.mp3');

  const html = `
    <div class="instant">
      <div class="circle small-button-background" style="background-color:#33cc66;"></div>
      <button class="small-button" onclick="play('/media/sounds/bruh.mp3', 'loader-1', 'bruh-1')"></button>
      <a href="/en/instant/bruh-1/" class="instant-link link-secondary">Bruh &amp; Co</a>
    </div>`;
  const parsed = parseMyinstantsHtml(html);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, 'Bruh & Co');
  assert.equal(parsed[0].slug, 'bruh-1');
  assert.equal(parsed[0].color, '#33cc66');
  assert.equal(parsed[0].soundUrl, 'https://www.myinstants.com/media/sounds/bruh.mp3');
});

test('ai: local semantic planner parses EN/ES prompts and scores candidates', async () => {
  const dual = planStickerLocal('shocked cat with vine boom');
  assert.equal(dual.tenorQuery, 'shocked cat');
  assert.equal(dual.myinstantsQuery, 'vine boom');
  assert.equal(dual.tenorType, 'stickers');
  assert.equal(dual.emoji, '😱');

  const esPrompt = planStickerLocal('hazme un gato triste con sonido de violin');
  assert.ok(esPrompt.tenorQuery.includes('gato triste'));
  assert.ok(esPrompt.myinstantsQuery.includes('violin'));

  const sad = planStickerLocal('sad crying');
  assert.equal(sad.myinstantsQuery, 'sad violin');
  assert.equal(sad.emoji, '😢');

  const animSticker = { id: '1', title: 'Shocked Cat', isSticker: true, isStatic: false, duration: 2.5, dims: [400, 400] };
  const staticGif = { id: '2', title: 'Random', isSticker: false, isStatic: true, duration: 0, dims: [800, 200] };
  assert.ok(scoreTenorCandidate(animSticker, 'shocked cat') > scoreTenorCandidate(staticGif, 'shocked cat'));

  const exactSnd = { name: 'Vine Boom', slug: 'vine-boom' };
  const noisySnd = { name: 'Random very long compilation meme audio clip', slug: 'random-clip' };
  assert.ok(scoreSoundCandidate(exactSnd, 'vine boom') > scoreSoundCandidate(noisySnd, 'vine boom'));

  const llmPlan = await planStickerWithAI(
    'epic fail',
    { aiProvider: 'gemini', aiApiKey: 'fake-key', aiModel: 'gemini-2.5-flash' },
    async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      tenorQuery: 'epic fail',
                      tenorFallback: 'fail',
                      tenorType: 'stickers',
                      myinstantsQuery: 'windows xp error',
                      myinstantsFallback: 'oof',
                      title: 'Epic Fail',
                      emoji: '💀',
                      syncMode: 'loop',
                      fitMode: 'contain'
                    })
                  }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
  );
  assert.equal(llmPlan.aiSource, 'gemini');
  assert.equal(llmPlan.usedFallback, false);
  assert.equal(llmPlan.plan.myinstantsQuery, 'windows xp error');

  const fallbackPlan = await planStickerWithAI(
    'bruh moment',
    { aiProvider: 'openai', aiBaseUrl: 'https://example.invalid/v1', aiApiKey: 'bad' },
    async () => new Response('fail', { status: 500 })
  );
  assert.equal(fallbackPlan.aiSource, 'local');
  assert.equal(fallbackPlan.usedFallback, true);
  assert.equal(fallbackPlan.plan.myinstantsQuery, 'bruh');
});

test('tuna & wikimedia: validates URLs, extracts IDs/titles, and normalizes items', () => {
  assert.equal(
    extractTunaSoundId('https://tuna.voicemod.net/sound/9ef725ef-23ad-48b1-ad9e-eac090ce84bd'),
    '9ef725ef-23ad-48b1-ad9e-eac090ce84bd'
  );
  assert.equal(extractTunaSoundId('https://evil.example/sound/9ef725ef-23ad-48b1-ad9e-eac090ce84bd'), null);
  assert.equal(
    normalizeTunaMediaUrl('https://us-tuna-sounds-files.voicemod.net/abc.mp3'),
    'https://us-tuna-sounds-files.voicemod.net/abc.mp3'
  );
  assert.equal(normalizeTunaMediaUrl('https://evil.voicemod.net.example/abc.mp3'), null);

  const tunaItem = normalizeTunaItem({
    id: '9ef725ef-23ad-48b1-ad9e-eac090ce84bd',
    title: 'Vine Boom',
    category: 'memes',
    dmca: false,
    properties: { duration: 1850 },
    path: 'https://us-tuna-sounds-files.voicemod.net/boom.mp3'
  });
  assert.equal(tunaItem.source, 'tuna');
  assert.equal(tunaItem.durationSec, 1.9);
  assert.equal(tunaItem.fileName, 'vine-boom.mp3');
  assert.equal(normalizeTunaItem({ id: 'x', dmca: true, path: 'https://us-tuna-sounds-files.voicemod.net/x.mp3' }), null);

  assert.equal(
    extractWikimediaFileTitle('https://commons.wikimedia.org/wiki/File:Meow_domestic_cat.ogg'),
    'File:Meow domestic cat.ogg'
  );
  assert.equal(
    normalizeWikimediaMediaUrl('https://upload.wikimedia.org/wikipedia/commons/0/0c/Meow.ogg?utm_source=x'),
    'https://upload.wikimedia.org/wikipedia/commons/0/0c/Meow.ogg'
  );
  assert.equal(normalizeWikimediaMediaUrl('https://evil.example/wikipedia/commons/0/0c/Meow.ogg'), null);

  const wmItem = normalizeWikimediaPage({
    pageid: 123,
    title: 'File:Meow_domestic_cat.ogg',
    imageinfo: [
      {
        url: 'https://upload.wikimedia.org/wikipedia/commons/0/0c/Meow_domestic_cat.ogg?utm_source=test',
        size: 20579,
        duration: 1.15
      }
    ]
  });
  assert.equal(wmItem.source, 'wikimedia');
  assert.equal(wmItem.name, 'Meow domestic cat');
  assert.equal(wmItem.durationSec, 1.2);
  assert.equal(wmItem.soundUrl, 'https://upload.wikimedia.org/wikipedia/commons/0/0c/Meow_domestic_cat.ogg');
});

test('giphy & gif options: parses RSC payload, validates URLs, and builds boomerang/speed GIF stickers', async () => {
  assert.equal(normalizeGiphyPageUrl('https://giphy.com/gifs/cat-774uK11mxE3W0cjE8L'), 'https://giphy.com/gifs/cat-774uK11mxE3W0cjE8L');
  assert.equal(normalizeGiphyMediaUrl('https://media1.giphy.com/media/abc/giphy.webp'), 'https://media1.giphy.com/media/abc/giphy.webp');
  assert.equal(normalizeGiphyMediaUrl('https://evil.example/media/abc/giphy.webp'), null);
  assert.equal(buildGiphySearchUrl('happy cat', { type: 'stickers' }), 'https://giphy.com/search/happy-cat?type=stickers');
  assert.equal(buildGiphySearchUrl('happy cat', { type: 'gifs' }), 'https://giphy.com/search/happy-cat');

  const giphyPayload = JSON.stringify({
    type: 'gif',
    id: 'abc123',
    title: 'Happy Cat GIF',
    is_sticker: 0,
    url: 'https://giphy.com/gifs/happy-cat-abc123',
    images: {
      original: {
        width: '240',
        height: '240',
        frames: '30',
        webp: 'https://media1.giphy.com/media/abc123/giphy.webp',
        url: 'https://media1.giphy.com/media/abc123/giphy.gif'
      },
      fixed_height_small: {
        webp: 'https://media1.giphy.com/media/abc123/100.webp'
      }
    }
  });
  const html = `<script>self.__next_f.push([1,${JSON.stringify(`foo:${giphyPayload}`)}])</script>`;
  const objs = extractGiphyObjects(html);
  assert.equal(objs.length, 1);
  const gItem = normalizeGiphyItem(objs[0]);
  assert.equal(gItem.source, 'giphy');
  assert.equal(gItem.previewUrl, 'https://media1.giphy.com/media/abc123/100.webp');
  assert.equal(gItem.importUrl, 'https://media1.giphy.com/media/abc123/giphy.webp');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-gif-opts-'));
  const gifFile = path.join(tmpDir, 'anim.gif');
  const wavFile = path.join(tmpDir, 'tone.wav');
  try {
    await runFfmpeg(['-f', 'lavfi', '-i', 'testsrc=size=160x160:rate=10:duration=1.0', gifFile]);
    await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.8', '-ar', '48000', '-ac', '1', wavFile]);

    const boomerang = await buildSoundSticker({
      visualPath: gifFile,
      audioPath: wavFile,
      outDir: path.join(tmpDir, 'out_boom'),
      options: {
        syncMode: 'loop',
        speed: 1.5,
        gifEffect: 'boomerang',
        audioDurationSec: 1.6
      }
    });
    assert.equal(boomerang.visual.animated, true);
    assert.equal(boomerang.verified.exifSoundSha256Match, true);

    const reversed = await buildSoundSticker({
      visualPath: gifFile,
      audioPath: wavFile,
      outDir: path.join(tmpDir, 'out_rev'),
      options: {
        syncMode: 'loop',
        speed: 2,
        gifEffect: 'reverse',
        audioDurationSec: 1.2
      }
    });
    assert.equal(reversed.visual.animated, true);
    assert.equal(reversed.verified.exifSoundSha256Match, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
