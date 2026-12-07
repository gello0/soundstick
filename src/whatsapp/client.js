import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import dns from 'node:dns';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  isJidGroup,
  jidDecode,
  jidNormalizedUser,
  proto,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';

import {
  AUTH_DIR,
  CONTACTS_FILE,
  TMP_DIR,
  ensureDataDirs,
  loadSettings
} from '../config.js';
import { buildSoundSticker } from '../media/builder.js';
import { generateAiSticker } from '../media/ai.js';
import { attachSoundToSticker, installSoundStickerCodec } from './protobuf.js';
import { sendSoundSticker } from './sender.js';
import { tr } from '../i18n.js';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Ignorar si no soportado
}

const MAX_REMEMBERED_MESSAGES = 500;
const MAX_LOGS = 120;

function extractPhoneFromJid(jid) {
  if (!jid) return '';
  try {
    const d = jidDecode(jid);
    if (d?.user && (d.server === 's.whatsapp.net' || d.server === 'hosted')) {
      return d.user.replace(/\D/g, '');
    }
  } catch {
    // ignore
  }
  return '';
}

function timestampToMs(ts) {
  if (ts === null || ts === undefined) return 0;
  const seconds = typeof ts === 'object' && typeof ts.toNumber === 'function' ? ts.toNumber() : Number(ts);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

const JID_PATTERN = /^[0-9a-zA-Z._:-]+@(s\.whatsapp\.net|c\.us|g\.us|lid)$/;

function unwrapIncomingMessage(msg) {
  let cur = msg;
  for (let i = 0; i < 6 && cur; i++) {
    const inner =
      cur.ephemeralMessage ||
      cur.viewOnceMessage ||
      cur.viewOnceMessageV2 ||
      cur.viewOnceMessageV2Extension ||
      cur.documentWithCaptionMessage;
    if (inner?.message) {
      cur = inner.message;
    } else {
      break;
    }
  }
  return cur;
}

export class WhatsAppClient extends EventEmitter {
  constructor({ library } = {}) {
    super();
    ensureDataDirs();
    installSoundStickerCodec(proto);

    this.library = library || null;
    this.sock = null;
    this.phase = 'disconnected'; // disconnected | connecting | qr | open | logged_out | replaced
    this.qrString = '';
    this.qrDataUrl = '';
    this.lastError = '';
    this.me = null;
    this.reconnectTimer = null;
    this.connecting = false;
    this.manualDisconnect = false;

    this.sentMessageStore = new Map();
    this.sentIds = new Set();
    this.processedBotIds = new Set();
    this.contacts = this._loadContacts();
    this.logs = [];
    this.saveContactsTimer = null;
    this.chatsEmitTimer = null;
  }

  /** Agrupa ráfagas de eventos (sincronización, mensajes) en un único envío de la lista de chats. */
  _emitChatsSoon() {
    if (this.chatsEmitTimer) return;
    this.chatsEmitTimer = setTimeout(() => {
      this.chatsEmitTimer = null;
      this.emit('chats', this.getChats());
    }, 400);
    this.chatsEmitTimer.unref?.();
  }

  /** Espera a que la conexión llegue a una de las fases indicadas (o lanza tras `timeoutMs`). */
  _waitForPhase(phases, timeoutMs) {
    if (phases.includes(this.phase)) return Promise.resolve(this.phase);
    return new Promise((resolve, reject) => {
      const onState = (st) => {
        if (phases.includes(st.phase)) {
          cleanup();
          resolve(st.phase);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(tr('WhatsApp tardó demasiado en responder. Inténtalo de nuevo.', 'WhatsApp took too long to respond. Please try again.')));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.off('state', onState);
      };
      this.on('state', onState);
    });
  }

  log(level, text, extra = null) {
    const entry = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      level,
      text,
      extra
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) {
      this.logs.splice(0, this.logs.length - MAX_LOGS);
    }
    this.emit('log', entry);
    const prefix = level === 'error' ? '[WA ERR]' : level === 'warn' ? '[WA WARN]' : '[WA]';
    console.log(`${prefix} ${text}`);
  }

  _emitState() {
    this.emit('state', this.getStatus());
  }

  getLiveSocket() {
    return this.phase === 'open' ? this.sock : null;
  }

  /**
   * Guarda el mensaje enviado para responder a reintentos de descifrado (`getMessage`).
   * `sound` permite volver a incrustar el audio aunque haya caducado la caché de 1 hora del codec.
   */
  rememberSentMessage(id, message, sound = null) {
    if (!id || !message) return;
    this.sentIds.add(id);
    this.sentMessageStore.set(id, { message, sound });
    while (this.sentMessageStore.size > MAX_REMEMBERED_MESSAGES) {
      const oldest = this.sentMessageStore.keys().next().value;
      if (oldest === undefined) break;
      this.sentMessageStore.delete(oldest);
      this.sentIds.delete(oldest);
    }
  }

  _loadContacts() {
    const map = new Map();
    try {
      if (fs.existsSync(CONTACTS_FILE)) {
        const raw = JSON.parse(fs.readFileSync(CONTACTS_FILE, 'utf8'));
        for (const [jid, item] of Object.entries(raw)) {
          if (jid && item && !jid.endsWith('@newsletter') && jid !== 'status@broadcast') {
            map.set(jid, item);
          }
        }
      }
    } catch {
      // ignore
    }
    return map;
  }

  _scheduleSaveContacts() {
    if (this.saveContactsTimer) return;
    this.saveContactsTimer = setTimeout(() => {
      this.saveContactsTimer = null;
      try {
        ensureDataDirs();
        const obj = Object.fromEntries(this.contacts.entries());
        fs.writeFileSync(CONTACTS_FILE, JSON.stringify(obj, null, 2), 'utf8');
      } catch {
        // ignore
      }
    }, 600);
  }

  _upsertContact({ jid, name, notify, isGroup, lastActivityAt } = {}) {
    if (!jid) return;
    const norm = jidNormalizedUser(jid);
    if (!norm || norm === 'status@broadcast' || norm.endsWith('@newsletter') || norm.endsWith('@broadcast')) {
      return;
    }
    const prev = this.contacts.get(norm) || { jid: norm };
    const phone = extractPhoneFromJid(norm) || prev.phone || '';
    const groupFlag = isGroup !== undefined ? Boolean(isGroup) : Boolean(isJidGroup(norm));
    const next = {
      jid: norm,
      phone,
      isGroup: groupFlag,
      name: (name || prev.name || '').trim(),
      notify: groupFlag ? '' : (notify || prev.notify || '').trim(),
      lastActivityAt: Math.max(prev.lastActivityAt || 0, lastActivityAt || 0)
    };
    this.contacts.set(norm, next);
    this._scheduleSaveContacts();
  }

  getSelfJid() {
    if (!this.me?.id) return null;
    return jidNormalizedUser(this.me.id);
  }

  isSelfJid(jid) {
    if (!jid || !this.me) return false;
    const norm = jidNormalizedUser(jid);
    const selfPn = this.me.id ? jidNormalizedUser(this.me.id) : '';
    const selfLid = this.me.lid ? jidNormalizedUser(this.me.lid) : '';
    return norm === selfPn || (Boolean(selfLid) && norm === selfLid);
  }

  getChats() {
    const list = [];
    const selfJid = this.getSelfJid();

    if (selfJid) {
      list.push({
        jid: selfJid,
        displayName: tr('Tú (chat propio)', 'You (your own chat)'),
        phone: extractPhoneFromJid(selfJid),
        isGroup: false,
        isSelf: true,
        lastActivityAt: Date.now() + 1_000_000
      });
    }

    for (const c of this.contacts.values()) {
      if (this.isSelfJid(c.jid)) continue;
      const displayName =
        c.name ||
        c.notify ||
        (c.phone ? `+${c.phone}` : c.jid.split('@')[0]);
      list.push({
        jid: c.jid,
        displayName,
        phone: c.phone || '',
        isGroup: Boolean(c.isGroup),
        isSelf: false,
        lastActivityAt: c.lastActivityAt || 0
      });
    }

    list.sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      if (b.lastActivityAt !== a.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
      return a.displayName.localeCompare(b.displayName, 'es');
    });

    return list;
  }

  getStatus() {
    const hasSavedAuth = fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
    return {
      phase: this.phase,
      connected: this.phase === 'open',
      hasSavedAuth,
      qrDataUrl: this.phase === 'qr' ? this.qrDataUrl : '',
      me: this.me,
      lastError: this.lastError,
      chatsCount: this.getChats().length,
      logs: this.logs.slice(-40)
    };
  }

  hasSavedAuth() {
    return fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
  }

  async connect() {
    if (this.connecting) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.connecting = true;
    this.manualDisconnect = false;
    this.lastError = '';
    this.phase = 'connecting';
    this._emitState();

    try {
      ensureDataDirs();
      if (this.sock) {
        try {
          this.sock.ev.removeAllListeners();
          this.sock.end(undefined);
        } catch {
          // ignore
        }
        this.sock = null;
      }

      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

      let version;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
        this.log('info', tr(`Usando protocolo WhatsApp Web v${version.join('.')}`, `Using WhatsApp Web protocol v${version.join('.')}`));
      } catch (err) {
        this.log('warn', tr(`No se pudo consultar la última versión de WhatsApp Web, se usa la incluida (${err.message})`, `Could not fetch the latest WhatsApp Web version, using the bundled one (${err.message})`));
      }

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: state,
        browser: Browsers.windows('Desktop'),
        logger: pino({ level: 'silent' }),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        getMessage: async (key) => {
          if (!key?.id) return undefined;
          const stored = this.sentMessageStore.get(key.id);
          if (!stored) return undefined;
          if (stored.sound?.fileSha256) {
            // Renovar el audio en la caché del codec para que el reenvío no llegue mudo
            attachSoundToSticker(stored.sound.fileSha256, stored.sound.audioMessage, stored.sound.emoji);
          }
          return stored.message;
        }
      });

      this.sock = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.qrString = qr;
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, {
              width: 280,
              margin: 2,
              color: { dark: '#0b141a', light: '#ffffff' }
            });
          } catch {
            this.qrDataUrl = '';
          }
          this.phase = 'qr';
          this.log('info', tr('Código QR listo. Escanéalo en WhatsApp → Dispositivos vinculados → Vincular un dispositivo.', 'QR code ready. Scan it in WhatsApp → Linked devices → Link a device.'));
          this._emitState();
        }

        if (connection === 'open') {
          this.qrString = '';
          this.qrDataUrl = '';
          this.lastError = '';
          this.phase = 'open';
          const user = sock.user || state.creds?.me || {};
          this.me = {
            id: user.id ? jidNormalizedUser(user.id) : '',
            lid: user.lid ? jidNormalizedUser(user.lid) : '',
            name: user.name || '',
            phone: extractPhoneFromJid(user.id || '')
          };
          this.log('info', tr('Conectado a WhatsApp como ', 'Connected to WhatsApp as ') + (this.me.name || (this.me.phone ? `+${this.me.phone}` : this.me.id)));
          this._emitState();
          void this.refreshGroups();
        }

        if (connection === 'close') {
          const statusCode =
            lastDisconnect?.error?.output?.statusCode ??
            lastDisconnect?.error?.statusCode ??
            0;
          const reason = lastDisconnect?.error?.message || tr(`código ${statusCode}`, `code ${statusCode}`);

          if (this.manualDisconnect) {
            this.phase = 'disconnected';
            this.qrDataUrl = '';
            this._emitState();
            return;
          }

          if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
            this.phase = 'logged_out';
            this.lastError = tr('Sesión cerrada desde el teléfono. Pulsa "Mostrar código QR" para volver a vincular.', 'Logged out from the phone. Click "Show QR code" to link again.');
            this.qrDataUrl = '';
            this.me = null;
            this._clearAuthDir();
            this.log('warn', tr('Sesión desvinculada (401). Credenciales locales borradas.', 'Session unlinked (401). Local credentials deleted.'));
            this._emitState();
            return;
          }

          if (statusCode === DisconnectReason.connectionReplaced || statusCode === 440) {
            this.phase = 'replaced';
            this.lastError = tr('La sesión se abrió en otro sitio.', 'The session was opened somewhere else.');
            this.log('error', tr('Conexión reemplazada (440).', 'Connection replaced (440).'));
            this._emitState();
            return;
          }

          this.phase = 'connecting';
          this.lastError = tr(`Reconectando tras una desconexión (${reason})…`, `Reconnecting after a disconnect (${reason})…`);
          this.log('warn', tr(`Conexión cerrada (${reason}). Reintentando en 3 s…`, `Connection closed (${reason}). Retrying in 3 s…`));
          this._emitState();
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            void this.connect();
          }, 3000);
        }
      });

      sock.ev.on('contacts.upsert', (contacts) => {
        for (const c of contacts || []) {
          this._upsertContact({ jid: c.id, name: c.name, notify: c.notify });
        }
        this._emitChatsSoon();
      });

      sock.ev.on('contacts.update', (updates) => {
        for (const c of updates || []) {
          this._upsertContact({ jid: c.id, name: c.name, notify: c.notify });
        }
        this._emitChatsSoon();
      });

      sock.ev.on('chats.upsert', (chats) => {
        for (const ch of chats || []) {
          this._upsertContact({
            jid: ch.id,
            name: ch.name,
            lastActivityAt: ch.conversationTimestamp ? Number(ch.conversationTimestamp) * 1000 : Date.now()
          });
        }
        this._emitChatsSoon();
      });

      sock.ev.on('groups.upsert', (groups) => {
        for (const g of groups || []) {
          this._upsertContact({ jid: g.id, name: g.subject, isGroup: true });
        }
        this._emitChatsSoon();
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        for (const msg of messages || []) {
          const remoteJid = msg?.key?.remoteJid;
          if (remoteJid) {
            this._upsertContact({
              jid: remoteJid,
              notify: msg.key.fromMe ? undefined : msg.pushName,
              lastActivityAt: timestampToMs(msg.messageTimestamp) || Date.now()
            });
          }
          if (type === 'notify') {
            void this._maybeHandleSelfChatBot(msg);
          }
        }
        this._emitChatsSoon();
      });
    } catch (err) {
      this.phase = 'disconnected';
      this.lastError = err.message || 'Error iniciando conexión WhatsApp';
      this.log('error', tr(`Error al conectar: ${this.lastError}`, `Connection error: ${this.lastError}`));
      this._emitState();
    } finally {
      this.connecting = false;
    }
  }

  async refreshGroups() {
    if (!this.sock || this.phase !== 'open') return 0;
    try {
      const groups = await this.sock.groupFetchAllParticipating();
      let count = 0;
      for (const [jid, meta] of Object.entries(groups || {})) {
        this._upsertContact({ jid, name: meta.subject, isGroup: true });
        count++;
      }
      this.emit('chats', this.getChats());
      this.log('info', tr(`Sincronizados ${count} grupos de WhatsApp.`, `Synced ${count} WhatsApp groups.`));
      return count;
    } catch (err) {
      this.log('warn', tr(`No se pudieron listar los grupos: ${err.message}`, `Could not list groups: ${err.message}`));
      return 0;
    }
  }

  async requestPairingCode(phoneNumber) {
    const digits = String(phoneNumber || '').replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 16) {
      throw new Error(tr('Introduce tu número completo con prefijo de país sin "+" (ej. 34XXXXXXXXX).', 'Enter your full number with country code, without "+" (e.g. 44XXXXXXXXXX).'));
    }

    if (this.phase === 'open') throw new Error(tr('Ya estás conectado a WhatsApp.', 'You are already connected to WhatsApp.'));
    if (!this.sock || ['disconnected', 'logged_out', 'replaced'].includes(this.phase)) {
      await this.connect();
    }
    // El código solo se puede pedir cuando el socket ya está listo para vincular (fase "qr")
    const phase = await this._waitForPhase(['qr', 'open'], 20_000);
    if (phase === 'open') throw new Error(tr('Ya estás conectado a WhatsApp.', 'You are already connected to WhatsApp.'));
    if (!this.sock) throw new Error(tr('La conexión con WhatsApp no está lista.', 'The WhatsApp connection is not ready.'));

    const rawCode = await this.sock.requestPairingCode(digits);
    const formatted = rawCode.match(/.{1,4}/g)?.join('-') || rawCode;
    this.log('info', tr(`Código de vinculación generado para +${digits}: ${formatted}`, `Pairing code generated for +${digits}: ${formatted}`));
    return formatted;
  }

  async resolveTargetJid(target) {
    const clean = String(target || '').trim();
    if (!clean) throw new Error(tr('Indica un chat o un número de destino.', 'Give a target chat or phone number.'));

    if (clean === 'self' || clean === 'me') {
      const self = this.getSelfJid();
      if (!self) throw new Error(tr('No se pudo encontrar tu chat propio.', 'Could not find your own chat.'));
      return self;
    }

    if (clean.includes('@')) {
      if (!JID_PATTERN.test(clean)) {
        throw new Error(tr('Destino no válido. Usa un chat de la lista o un número con prefijo de país.', 'Invalid target. Use a chat from the list or a number with country code.'));
      }
      return clean.endsWith('@c.us') ? clean.replace(/@c\.us$/, '@s.whatsapp.net') : clean;
    }

    // Número de teléfono directo (ej. +34 612 345 678)
    const digits = clean.replace(/\D/g, '');
    if (digits.length < 7) {
      throw new Error(tr('Número de teléfono demasiado corto. Incluye el prefijo del país (ej. 34XXXXXXXXX).', 'Phone number too short. Include the country code (e.g. 44XXXXXXXXXX).'));
    }

    if (this.sock && this.phase === 'open') {
      try {
        const res = await this.sock.onWhatsApp(digits);
        if (Array.isArray(res) && res[0]?.exists && res[0]?.jid) {
          this._upsertContact({ jid: res[0].jid });
          return res[0].jid;
        }
      } catch {
        // Fallback al JID directo
      }
    }

    return `${digits}@s.whatsapp.net`;
  }

  async sendSticker({ target, webpPath, oggPath, seconds, waveform, emoji, quoted }) {
    const chatJid = await this.resolveTargetJid(target);
    this.log('info', tr(`Subiendo y enviando el sticker a ${chatJid}…`, `Uploading and sending the sticker to ${chatJid}…`));
    const result = await sendSoundSticker({
      client: this,
      chatJid,
      webpPath,
      oggPath,
      seconds,
      waveform,
      emoji,
      quoted
    });
    this._upsertContact({ jid: chatJid, lastActivityAt: Date.now() });
    this.log(
      'info',
      tr('Sticker con audio enviado', 'Sound sticker sent') + ` (${Math.round(result.webpBytes / 1024)} KB WebP + ${Math.round(result.audioBytes / 1024)} KB Opus, ${result.seconds}s) → ${chatJid}`
    );
    return result;
  }

  async _maybeHandleSelfChatBot(msg) {
    try {
      const settings = loadSettings();
      if (!settings.autoBotSelfChat) return;
      if (!msg?.key?.id || !msg?.message) return;
      if (this.sentIds.has(msg.key.id) || this.processedBotIds.has(msg.key.id)) return;

      const remoteJid = msg.key.remoteJid;
      if (!this.isSelfJid(remoteJid)) return;

      const content = unwrapIncomingMessage(msg.message);
      const videoMsg = content?.videoMessage;
      const textMsg = String(content?.conversation || content?.extendedTextMessage?.text || '').trim();
      const expectedCmd = String(settings.autoBotCommand || '').trim().toLowerCase();

      if (!videoMsg) {
        const aiMatch = /^!ai\s+(.+)$/i.exec(textMsg);
        const cmdPrompt =
          !aiMatch && expectedCmd && textMsg.toLowerCase().startsWith(`${expectedCmd} `)
            ? textMsg.slice(expectedCmd.length).trim()
            : '';
        const aiPrompt = aiMatch ? aiMatch[1].trim() : cmdPrompt;
        if (!aiPrompt) return;

        this.processedBotIds.add(msg.key.id);
        if (this.processedBotIds.size > 500) {
          const first = this.processedBotIds.values().next().value;
          this.processedBotIds.delete(first);
        }

        this.log('info', tr(`Auto-Bot IA: creando sticker para "${aiPrompt}"…`, `Auto-Bot AI: creating sticker for "${aiPrompt}"…`));
        let aiBuilt = null;
        try {
          aiBuilt = await generateAiSticker({
            prompt: aiPrompt,
            settings,
            library: this.library
          });
          if (this.library) this.emit('library', this.library.list());
          await this.sendSticker({
            target: remoteJid,
            webpPath: aiBuilt.built.webpPath,
            oggPath: aiBuilt.built.oggPath,
            seconds: aiBuilt.built.audio.seconds,
            waveform: aiBuilt.built.audio.waveform,
            emoji: aiBuilt.built.emoji,
            quoted: msg
          });
        } finally {
          if (aiBuilt?.built?.workDir) fs.rmSync(aiBuilt.built.workDir, { recursive: true, force: true });
        }
        return;
      }

      const caption = String(videoMsg.caption || '').trim().toLowerCase();
      if (expectedCmd && !caption.includes(expectedCmd)) return;

      this.processedBotIds.add(msg.key.id);
      if (this.processedBotIds.size > 500) {
        const first = this.processedBotIds.values().next().value;
        this.processedBotIds.delete(first);
      }

      this.log('info', tr('Auto-Bot: video recibido en tu chat propio, creando el sticker…', 'Auto-Bot: video received in your own chat, creating the sticker…'));

      const tmpDir = path.join(TMP_DIR, `bot_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      const videoFile = path.join(tmpDir, 'input.mp4');
      let built = null;

      try {
        const buffer = await downloadMediaMessage(
          msg,
          'buffer',
          {},
          { logger: pino({ level: 'silent' }), reuploadRequest: this.sock.updateMediaMessage }
        );
        fs.writeFileSync(videoFile, buffer);

        built = await buildSoundSticker({
          visualPath: videoFile,
          options: {
            title: `AutoBot ${new Date().toLocaleTimeString('es-ES')}`,
            packName: settings.packName,
            publisher: settings.publisher,
            emoji: settings.emoji,
            stereo: settings.stereo,
            maxStickerKb: settings.maxStickerKb,
            fitMode: /cuadrado|square|crop/.test(caption) ? 'cover' : 'contain'
          }
        });

        // Guardar primero en la biblioteca: si el envío falla, el sticker no se pierde
        if (this.library) {
          this.library.saveFromBuild(built);
          this.emit('library', this.library.list());
        }

        await this.sendSticker({
          target: remoteJid,
          webpPath: built.webpPath,
          oggPath: built.oggPath,
          seconds: built.audio.seconds,
          waveform: built.audio.waveform,
          emoji: built.emoji,
          quoted: msg
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        if (built?.workDir) fs.rmSync(built.workDir, { recursive: true, force: true });
      }
    } catch (err) {
      this.log('error', tr(`Error del Auto-Bot: ${err.message}`, `Auto-Bot error: ${err.message}`));
    }
  }

  async disconnect() {
    this.manualDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners();
        this.sock.end(undefined);
      } catch {
        // ignore
      }
      this.sock = null;
    }
    this.phase = 'disconnected';
    this.qrDataUrl = '';
    this._emitState();
  }

  _clearAuthDir() {
    try {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    } catch {
      // ignore
    }
  }

  async logout() {
    this.manualDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        await this.sock.logout();
      } catch {
        // ignore
      }
      try {
        this.sock.ev.removeAllListeners();
        this.sock.end(undefined);
      } catch {
        // ignore
      }
      this.sock = null;
    }
    this._clearAuthDir();
    this.me = null;
    this.qrDataUrl = '';
    this.phase = 'disconnected';
    this.log('info', tr('Sesión de WhatsApp cerrada y credenciales borradas.', 'WhatsApp session closed and credentials deleted.'));
    this._emitState();
  }

  async resetSession() {
    await this.disconnect();
    this._clearAuthDir();
    this.me = null;
    this.log('info', tr('Sesión local reiniciada. Generando una nueva vinculación…', 'Local session reset. Starting a new link…'));
    await this.connect();
  }
}
