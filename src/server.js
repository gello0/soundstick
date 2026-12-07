import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { exec } from 'node:child_process';
import {
  APP_VERSION,
  DATA_DIR,
  SERVER_HOST,
  SERVER_PORT,
  cleanupStaleTmp,
  ensureDataDirs,
  loadSettings
} from './config.js';
import { tr } from './i18n.js';
import { checkFfmpeg } from './media/ffmpeg.js';
import { StickerLibrary } from './storage/library.js';
import { WhatsAppClient } from './whatsapp/client.js';
import { createRequestHandler } from './api/routes.js';

export function createApp({
  autoConnect = false,
  libraryDir = undefined,
  tenorFetch = fetch,
  giphyFetch = fetch,
  myinstantsFetch = fetch,
  tunaFetch = fetch,
  wikimediaFetch = fetch,
  aiFetch = fetch
} = {}) {
  ensureDataDirs();
  loadSettings(); // aplica el idioma guardado a los mensajes del servidor
  const library = new StickerLibrary(libraryDir);
  const whatsapp = new WhatsAppClient({ library });
  const router = createRequestHandler({
    whatsapp,
    library,
    tenorFetch,
    giphyFetch,
    myinstantsFetch,
    tunaFetch,
    wikimediaFetch,
    aiFetch
  });
  const server = http.createServer(router.handler);

  if (autoConnect && whatsapp.hasSavedAuth()) {
    void whatsapp.connect();
  }

  return {
    server,
    whatsapp,
    library,
    async stop() {
      router.close();
      await whatsapp.disconnect();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

function openBrowser(url) {
  const cmd =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

function isLoopbackHost(host) {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

// Solo iniciar servidor si se ejecuta directamente (`node src/server.js`)
const isMain = Boolean(
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
);

if (isMain) {
  const shouldOpenBrowser = process.env.OPEN_BROWSER === '1' && process.env.NO_BROWSER !== '1';
  const browserHost = SERVER_HOST === '0.0.0.0' || SERVER_HOST === '::' ? '127.0.0.1' : SERVER_HOST;
  const url = `http://${browserHost}:${SERVER_PORT}`;

  ensureDataDirs();
  loadSettings();
  cleanupStaleTmp();

  const ffmpeg = await checkFfmpeg();
  if (!ffmpeg.ok) {
    console.warn('');
    console.warn(tr('⚠️  No se encontró FFmpeg/FFprobe en el PATH. Sin FFmpeg no se pueden crear stickers.', '⚠️  FFmpeg/FFprobe not found on PATH. Stickers cannot be created without FFmpeg.'));
    console.warn('    Windows:  winget install -e --id Gyan.FFmpeg');
    console.warn('    macOS:    brew install ffmpeg');
    console.warn(tr('    Linux:    sudo apt install ffmpeg   (o el gestor de tu distribución)', '    Linux:    sudo apt install ffmpeg   (or your distro package manager)'));
    console.warn('');
  } else {
    console.log(`🎬 ${ffmpeg.ffmpeg}`);
  }

  const app = createApp({ autoConnect: true });

  app.server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error('');
      console.error(tr(`❌ El puerto ${SERVER_PORT} ya está en uso.`, `❌ Port ${SERVER_PORT} is already in use.`));
      console.error(tr('   Probablemente SoundStick Studio ya está abierto en otra ventana.', '   SoundStick Studio is probably already open in another window.'));
      console.error(tr(`   Ábrelo en ${url} o usa otro puerto: PORT=4000 npm start`, `   Open ${url} or use another port: PORT=4000 npm start`));
      console.error('');
      if (shouldOpenBrowser) openBrowser(url);
    } else {
      console.error(tr('❌ No se pudo iniciar el servidor:', '❌ Could not start the server:'), err.message);
    }
    process.exit(1);
  });

  app.server.listen(SERVER_PORT, SERVER_HOST, () => {
    console.log('');
    console.log('======================================================');
    console.log(`  🔊 SoundStick Studio v${APP_VERSION}`);
    console.log(tr(`  🌐 Abre en tu navegador: ${url}`, `  🌐 Open in your browser: ${url}`));
    console.log(tr(`  📁 Datos locales: ${DATA_DIR}`, `  📁 Local data: ${DATA_DIR}`));
    console.log(tr('  ⏹  Pulsa Ctrl+C para cerrar', '  ⏹  Press Ctrl+C to quit'));
    console.log('======================================================');
    console.log('');
    if (!isLoopbackHost(SERVER_HOST)) {
      console.warn(tr(`⚠️  Escuchando en ${SERVER_HOST}: cualquier equipo de tu red podrá usar esta app`, `⚠️  Listening on ${SERVER_HOST}: any device on your network can use this app`));
      console.warn(tr('    (y enviar mensajes desde tu WhatsApp vinculado). No hay contraseña.', '    (and send messages from your linked WhatsApp). There is no password.'));
      console.warn(tr('    Si no lo necesitas, arranca sin HOST para usar solo 127.0.0.1.', '    If you do not need this, start without HOST to use 127.0.0.1 only.'));
      console.warn('');
    }
    if (shouldOpenBrowser) {
      openBrowser(url);
    }
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(tr('\nCerrando SoundStick Studio…', '\nClosing SoundStick Studio…'));
    const force = setTimeout(() => process.exit(0), 3000);
    force.unref();
    try {
      await app.stop();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
