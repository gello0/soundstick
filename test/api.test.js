import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { runFfmpeg } from '../src/media/ffmpeg.js';
import { parseWebp } from '../src/media/webp.js';
import { DATA_DIR } from '../src/config.js';

test('HTTP API: health, static UI, probe, build sticker, serve WebP/OGG, patch EXIF & delete', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-api-'));
  const libDir = path.join(tmpDir, 'library');
  const sampleVideo = path.join(tmpDir, 'clip.mp4');

  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=320x320:rate=15:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=600:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-shortest',
    sampleVideo
  ]);

  const app = createApp({ autoConnect: false, libraryDir: libDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Health & UI HTML
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.ffmpeg.ok, true);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('SoundStick Studio'));

    // 2. Probe multipart
    const videoBuf = fs.readFileSync(sampleVideo);
    const probeForm = new FormData();
    probeForm.append('file', new Blob([videoBuf], { type: 'video/mp4' }), 'clip.mp4');
    const probeRes = await fetch(`${base}/api/media/probe`, { method: 'POST', body: probeForm });
    assert.equal(probeRes.status, 200);
    const probeJson = await probeRes.json();
    assert.equal(probeJson.info.hasVideo, true);
    assert.equal(probeJson.info.hasAudio, true);

    // 3. Build sticker via multipart API
    const buildForm = new FormData();
    buildForm.append('visual', new Blob([videoBuf], { type: 'video/mp4' }), 'clip.mp4');
    buildForm.append(
      'options',
      JSON.stringify({
        title: 'API Test Sticker',
        packName: 'Pack API',
        publisher: 'Bot',
        emoji: '🎧',
        visualDurationSec: 1.8
      })
    );
    const buildRes = await fetch(`${base}/api/stickers/build`, { method: 'POST', body: buildForm });
    assert.equal(buildRes.status, 200);
    const buildJson = await buildRes.json();
    assert.equal(buildJson.ok, true);
    const id = buildJson.sticker.id;
    assert.ok(id);

    // 4. Descargar WebP y OGG generados (incluyendo Range 206)
    const webpRes = await fetch(`${base}/api/stickers/${id}/webp`);
    assert.equal(webpRes.status, 200);
    const webpBuf = Buffer.from(await webpRes.arrayBuffer());
    assert.equal(webpBuf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(webpBuf.subarray(8, 12).toString('ascii'), 'WEBP');

    const oggRes = await fetch(`${base}/api/stickers/${id}/ogg`, {
      headers: { Range: 'bytes=0-15' }
    });
    assert.equal(oggRes.status, 206);
    const oggHead = Buffer.from(await oggRes.arrayBuffer());
    assert.equal(oggHead.subarray(0, 4).toString('ascii'), 'OggS');

    // 5. Actualizar metadatos y comprobar re-etiquetado EXIF preservando sound-sha256
    const patchRes = await fetch(`${base}/api/stickers/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Renombrado', packName: 'Nuevo Pack', publisher: 'Autor Demo' })
    });
    assert.equal(patchRes.status, 200);
    const updatedWebp = Buffer.from(await (await fetch(`${base}/api/stickers/${id}/webp`)).arrayBuffer());
    const parsedWebp = parseWebp(updatedWebp);
    assert.equal(parsedWebp.exifJson['sticker-pack-name'], 'Nuevo Pack');
    assert.equal(parsedWebp.exifJson['sound-sha256'], buildJson.sticker.audio.sha256Base64);

    // 6. Rango sufijo ("bytes=-N" = últimos N bytes)
    const fullOgg = Buffer.from(await (await fetch(`${base}/api/stickers/${id}/ogg`)).arrayBuffer());
    const tailRes = await fetch(`${base}/api/stickers/${id}/ogg`, { headers: { Range: 'bytes=-8' } });
    assert.equal(tailRes.status, 206);
    const tail = Buffer.from(await tailRes.arrayBuffer());
    assert.deepEqual(tail, fullOgg.subarray(fullOgg.length - 8));

    // 7. Eliminar de la biblioteca
    const delRes = await fetch(`${base}/api/stickers/${id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const listJson = await (await fetch(`${base}/api/stickers`)).json();
    assert.equal(listJson.stickers.length, 0);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function rawRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('HTTP API: bloquea peticiones de otras webs (CSRF) y DNS rebinding', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-sec-'));
  const app = createApp({ autoConnect: false, libraryDir: path.join(tmpDir, 'library') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const before = (await (await fetch(`${base}/api/settings`)).json()).settings;

    // POST desde otra web (Origin distinto) -> 403 y sin cambios
    const evil = await rawRequest(port, {
      method: 'POST',
      path: '/api/settings',
      headers: { Origin: 'https://web-maliciosa.example', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ autoBotSelfChat: !before.autoBotSelfChat })
    });
    assert.equal(evil.status, 403);

    // Sec-Fetch-Site cross-site también se rechaza en la API
    const crossSite = await rawRequest(port, {
      path: '/api/status',
      headers: { 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(crossSite.status, 403);

    // Host no local (DNS rebinding) -> 403
    const rebinding = await rawRequest(port, {
      path: '/api/status',
      headers: { Host: `atacante.example:${port}` }
    });
    assert.equal(rebinding.status, 403);

    const after = (await (await fetch(`${base}/api/settings`)).json()).settings;
    assert.equal(after.autoBotSelfChat, before.autoBotSelfChat);

    // La propia interfaz (mismo origen) sí puede escribir
    const sameOrigin = await rawRequest(port, {
      method: 'POST',
      path: '/api/settings',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ packName: 'Pack Seguro' })
    });
    assert.equal(sameOrigin.status, 200);
    assert.equal(JSON.parse(sameOrigin.body).settings.packName, 'Pack Seguro');
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP API: ignora options.id del cliente y emite progreso por SSE', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-build-'));
  const sampleVideo = path.join(tmpDir, 'clip.mp4');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=160x160:rate=10:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=700:duration=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-shortest',
    sampleVideo
  ]);

  const app = createApp({ autoConnect: false, libraryDir: path.join(tmpDir, 'library') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  const sseAbort = new AbortController();
  try {
    // Escuchar eventos SSE mientras se construye
    const sseRes = await fetch(`${base}/api/events`, { signal: sseAbort.signal });
    const reader = sseRes.body.getReader();
    let sseText = '';
    const sseDone = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          sseText += Buffer.from(value).toString('utf8');
        }
      } catch {
        // abortado
      }
    })();

    const form = new FormData();
    form.append('visual', new Blob([fs.readFileSync(sampleVideo)], { type: 'video/mp4' }), 'clip.mp4');
    form.append('options', JSON.stringify({ id: '../../escapar', progressId: 'test_progress_1' }));
    const res = await fetch(`${base}/api/stickers/build`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.match(json.sticker.id, /^stk_[0-9]+_[0-9a-f]+$/);
    // Sin el arreglo, el trabajo se habría creado en data/tmp/../../escapar
    assert.equal(fs.existsSync(path.join(DATA_DIR, '..', 'escapar')), false);

    sseAbort.abort();
    await sseDone;
    assert.ok(sseText.includes('event: progress'), 'Debe emitir eventos de progreso');
    assert.ok(sseText.includes('"id":"test_progress_1"'));
    assert.ok(sseText.includes('"stage":"audio"'));
  } finally {
    sseAbort.abort();
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP API: Tenor sticker search & import (with URL validation)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-tenor-'));
  const sampleWebp = path.join(tmpDir, 'sticker.webp');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=128x128:rate=10:duration=1',
    '-c:v', 'libwebp_anim', '-loop', '0',
    sampleWebp
  ]);
  const webpBytes = fs.readFileSync(sampleWebp);

  const storePayload = {
    universal: {
      search: {
        'cat-low-stickers': {
          results: [
            {
              id: '12345',
              content_description: 'Happy Cat Sticker',
              flags: ['sticker'],
              itemurl: 'https://tenor.com/view/happy-cat-12345',
              media_formats: {
                tinywebp_transparent: {
                  url: 'https://media.tenor.com/abc/happy-tiny.webp',
                  dims: [128, 128],
                  duration: 1.0,
                  size: 4000
                },
                webp_transparent: {
                  url: 'https://media.tenor.com/abc/happy.webp',
                  dims: [512, 512],
                  duration: 1.0,
                  size: webpBytes.length
                }
              }
            }
          ]
        }
      }
    },
    gifs: {
      byId: {
        '12345': {
          id: '12345',
          content_description: 'Happy Cat Sticker',
          flags: ['sticker'],
          itemurl: 'https://tenor.com/view/happy-cat-12345',
          media_formats: {
            tinywebp_transparent: { url: 'https://media.tenor.com/abc/happy-tiny.webp', dims: [128, 128], duration: 1.0 },
            webp_transparent: { url: 'https://media.tenor.com/abc/happy.webp', dims: [512, 512], duration: 1.0 }
          }
        }
      }
    },
    searchSuggestions: {
      cat: { results: ['cat meme', 'cute cat'] }
    }
  };

  const mockHtml = `<!doctype html><html><script id="store-cache" type="text/x-cache">${JSON.stringify(storePayload)}</script></html>`;
  const tenorFetch = async (targetUrl) => {
    if (String(targetUrl).startsWith('https://tenor.com/')) {
      return new Response(mockHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (String(targetUrl) === 'https://media.tenor.com/abc/happy.webp') {
      return new Response(webpBytes, { status: 200, headers: { 'Content-Type': 'image/webp' } });
    }
    return new Response('Not found', { status: 404 });
  };

  const app = createApp({ autoConnect: false, libraryDir: path.join(tmpDir, 'library'), tenorFetch });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const searchRes = await fetch(`${base}/api/tenor/search?q=cat&type=stickers`);
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.ok, true);
    assert.equal(searchJson.items.length, 1);
    assert.equal(searchJson.items[0].id, '12345');
    assert.equal(searchJson.items[0].importUrl, 'https://media.tenor.com/abc/happy.webp');
    assert.deepEqual(searchJson.suggestions, ['cat meme', 'cute cat']);

    const importRes = await fetch(`${base}/api/tenor/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: searchJson.items[0].importUrl, title: searchJson.items[0].title })
    });
    assert.equal(importRes.status, 200);
    assert.equal(importRes.headers.get('content-type'), 'image/webp');
    assert.equal(decodeURIComponent(importRes.headers.get('x-file-name')), 'happy-cat-sticker.webp');
    const importedBuf = Buffer.from(await importRes.arrayBuffer());
    assert.deepEqual(importedBuf, webpBytes);

    const viewImportRes = await fetch(`${base}/api/tenor/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageUrl: 'https://tenor.com/view/happy-cat-12345' })
    });
    assert.equal(viewImportRes.status, 200);
    assert.deepEqual(Buffer.from(await viewImportRes.arrayBuffer()), webpBytes);

    const badRes = await fetch(`${base}/api/tenor/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://evil.example/payload.webp' })
    });
    assert.equal(badRes.status, 400);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP API: Myinstants search & import (with URL validation)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-mi-'));
  const sampleMp3 = path.join(tmpDir, 'boom.mp3');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.6',
    '-c:a', 'libmp3lame', '-q:a', '4',
    sampleMp3
  ]);
  const mp3Bytes = fs.readFileSync(sampleMp3);

  const myinstantsFetch = async (targetUrl) => {
    const s = String(targetUrl);
    if (s.includes('/api/v1/instants/?') && s.includes('name=boom')) {
      return new Response(
        JSON.stringify({
          results: [
            {
              name: 'Vine Boom',
              slug: 'vine-boom-70972',
              sound: 'https://www.myinstants.com/media/sounds/vine-boom.mp3',
              color: 'FF0000'
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (s.includes('/api/v1/instants/vine-boom-70972/')) {
      return new Response(
        JSON.stringify({
          name: 'Vine Boom',
          slug: 'vine-boom-70972',
          sound: 'https://www.myinstants.com/media/sounds/vine-boom.mp3',
          color: 'FF0000'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (s === 'https://www.myinstants.com/media/sounds/vine-boom.mp3') {
      return new Response(mp3Bytes, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    }
    return new Response('Not found', { status: 404 });
  };

  const app = createApp({ autoConnect: false, libraryDir: path.join(tmpDir, 'library'), myinstantsFetch });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const searchRes = await fetch(`${base}/api/myinstants/search?q=boom`);
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.ok, true);
    assert.equal(searchJson.items.length, 1);
    assert.equal(searchJson.items[0].slug, 'vine-boom-70972');
    assert.equal(searchJson.items[0].color, '#ff0000');

    const importRes = await fetch(`${base}/api/myinstants/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: searchJson.items[0].soundUrl, title: searchJson.items[0].name })
    });
    assert.equal(importRes.status, 200);
    assert.equal(importRes.headers.get('content-type'), 'audio/mpeg');
    assert.equal(decodeURIComponent(importRes.headers.get('x-file-name')), 'vine-boom.mp3');
    assert.deepEqual(Buffer.from(await importRes.arrayBuffer()), mp3Bytes);

    const pageImportRes = await fetch(`${base}/api/myinstants/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageUrl: 'https://www.myinstants.com/en/instant/vine-boom-70972/' })
    });
    assert.equal(pageImportRes.status, 200);
    assert.deepEqual(Buffer.from(await pageImportRes.arrayBuffer()), mp3Bytes);

    const badRes = await fetch(`${base}/api/myinstants/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://evil.example/media/sounds/bad.mp3' })
    });
    assert.equal(badRes.status, 400);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
