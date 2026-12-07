import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LIMITS, TMP_DIR, ensureDataDirs, loadSettings, truncateText } from '../config.js';
import { tr } from '../i18n.js';
import { buildSoundSticker } from './builder.js';
import { probeMedia } from './ffmpeg.js';
import { downloadMyinstantsMedia, searchMyinstants } from './myinstants.js';
import { downloadTunaMedia, searchTuna } from './tuna.js';
import { downloadWikimediaMedia, searchWikimediaAudio } from './wikimedia.js';
import { downloadTenorMedia, searchTenor } from './tenor.js';
import { downloadGiphyMedia, searchGiphy } from './giphy.js';

const AI_TIMEOUT_MS = 20_000;

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'of', 'for', 'to', 'in', 'on', 'with', 'and', 'or', 'make', 'me', 'create',
  'generate', 'find', 'sticker', 'stickers', 'sound', 'sounds', 'audio', 'gif', 'meme', 'funny',
  'un', 'una', 'unos', 'unas', 'el', 'la', 'los', 'las', 'de', 'del', 'para', 'con', 'y', 'o',
  'hazme', 'crea', 'crear', 'genera', 'busca', 'buscar', 'sonido', 'sonidos'
]);

// Conceptos frecuentes en inglés/español → mejores búsquedas en Tenor + Myinstants + emoji
const CONCEPT_MAP = [
  {
    keys: ['shocked', 'surprised', 'omg', 'wtf', 'stunned', 'sorprendido', 'impactado', 'asustado'],
    tenor: ['shocked', 'surprised'],
    sound: ['vine boom', 'dun dun dun', 'what'],
    emoji: '😱'
  },
  {
    keys: ['vine boom', 'boom', 'explosion', 'explode', 'nuke', 'explosion', 'explosión'],
    tenor: ['explosion', 'shocked'],
    sound: ['vine boom', 'explosion'],
    emoji: '💥'
  },
  {
    keys: ['bruh', 'awkward', 'cringe', 'deadpan', 'cricket', 'crickets', 'incómodo', 'grillo'],
    tenor: ['bruh', 'awkward'],
    sound: ['bruh', 'crickets'],
    emoji: '😐'
  },
  {
    keys: ['sad', 'cry', 'crying', 'depressed', 'heartbreak', 'triste', 'llorando', 'pena'],
    tenor: ['crying', 'sad'],
    sound: ['sad violin', 'cry'],
    emoji: '😢'
  },
  {
    keys: ['laugh', 'laughing', 'lol', 'lmao', 'haha', 'jaja', 'risa', 'riendo', 'chiste'],
    tenor: ['laughing', 'lol'],
    sound: ['laugh', 'rimshot'],
    emoji: '😂'
  },
  {
    keys: ['angry', 'mad', 'rage', 'furious', 'enojado', 'enfadado', 'furia', 'rabia'],
    tenor: ['angry', 'rage'],
    sound: ['angry', 'scream'],
    emoji: '😡'
  },
  {
    keys: ['dance', 'dancing', 'party', 'vibe', 'celebrate', 'celebration', 'win', 'victory', 'baile', 'bailando', 'fiesta', 'celebración', 'victoria'],
    tenor: ['dancing', 'party'],
    sound: ['applause', 'airhorn', 'victory'],
    emoji: '🎉'
  },
  {
    keys: ['love', 'heart', 'kiss', 'cute', 'hug', 'amor', 'corazón', 'beso', 'abrazo', 'tierno'],
    tenor: ['love', 'hug'],
    sound: ['aww', 'kiss', 'uwu'],
    emoji: '🥰'
  },
  {
    keys: ['fail', 'oof', 'error', 'crash', 'windows', 'broken', 'fallo', 'caída', 'golpe'],
    tenor: ['fail', 'fall'],
    sound: ['windows xp error', 'oof', 'bonk'],
    emoji: '💀'
  },
  {
    keys: ['bonk', 'horny', 'hit', 'slap', 'punch', 'bofetada', 'golpear'],
    tenor: ['bonk', 'slap'],
    sound: ['bonk', 'slap'],
    emoji: '🏏'
  },
  {
    keys: ['sleep', 'sleepy', 'tired', 'snore', 'zzz', 'dormir', 'sueño', 'cansado', 'ronquido'],
    tenor: ['sleepy', 'sleeping'],
    sound: ['snore', 'zzz'],
    emoji: '😴'
  },
  {
    keys: ['clap', 'applause', 'bravo', 'congrats', 'aplausos', 'aplauso', 'bravo', 'felicidades'],
    tenor: ['clapping', 'applause'],
    sound: ['applause', 'clap'],
    emoji: '👏'
  },
  {
    keys: ['scream', 'scared', 'panic', 'horror', 'miedo', 'grito', 'pánico'],
    tenor: ['screaming', 'scared'],
    sound: ['scream', 'wilhelm'],
    emoji: '🙀'
  },
  {
    keys: ['fart', 'pedo', 'poop', 'stinky'],
    tenor: ['fart', 'stinky'],
    sound: ['fart', 'reverb fart'],
    emoji: '💨'
  },
  {
    keys: ['thinking', 'confused', 'hmm', 'sus', 'suspicious', 'pensando', 'confundido', 'sospechoso'],
    tenor: ['thinking', 'suspicious'],
    sound: ['among us', 'hmm'],
    emoji: '🤨'
  },
  {
    keys: ['cat', 'kitty', 'kitten', 'meow', 'gato', 'gatito', 'michi', 'miau'],
    tenor: ['cat'],
    sound: ['meow', 'cat'],
    emoji: '🐱'
  },
  {
    keys: ['dog', 'doge', 'puppy', 'bark', 'perro', 'perrito', 'ladrido'],
    tenor: ['dog'],
    sound: ['bark', 'bonk'],
    emoji: '🐶'
  },
  {
    keys: ['coffee', 'morning', 'good morning', 'café', 'mañana', 'buenos días'],
    tenor: ['good morning', 'coffee'],
    sound: ['morning', 'rooster'],
    emoji: '☕'
  }
];

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

function cleanPhrase(text) {
  const tokens = String(text || '')
    .trim()
    .replace(/[!?.,:;"'()[\]{}]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOP_WORDS.has(w.toLowerCase()));
  return tokens.join(' ').trim();
}

function splitDualPrompt(prompt) {
  const raw = String(prompt || '').trim();
  const match = /^(.+?)\s+(?:with|plus|con|\+|&)\s+(?:the\s+sound\s+(?:of\s+)?|el\s+sonido\s+(?:de\s+)?|sound\s+of\s+|audio\s+(?:de\s+)?)?(.+)$/i.exec(raw);
  if (!match) return { visualPart: raw, audioPart: '' };
  return { visualPart: match[1].trim(), audioPart: match[2].trim() };
}

function matchConcepts(text) {
  const norm = ` ${String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')} `;
  const hits = [];
  for (const entry of CONCEPT_MAP) {
    if (entry.keys.some((k) => norm.includes(k))) {
      hits.push(entry);
    }
  }
  return hits;
}

function toTitleCase(text) {
  return String(text || '')
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .slice(0, 6)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
}

/**
 * Planificador local (sin necesidad de clave API): interpreta el prompt en inglés o español
 * y propone búsquedas para Tenor y Myinstants, emoji, título y modo de encuadre.
 */
export function planStickerLocal(prompt) {
  const raw = String(prompt || '').trim();
  if (!raw) {
    return {
      tenorQuery: 'cat',
      tenorFallback: 'reaction',
      tenorType: 'stickers',
      myinstantsQuery: 'vine boom',
      myinstantsFallback: 'bruh',
      title: 'AI Sound Sticker',
      emoji: '🔊',
      syncMode: 'loop',
      fitMode: 'contain'
    };
  }

  const { visualPart, audioPart } = splitDualPrompt(raw);
  const allConcepts = matchConcepts(raw);
  const visualConcepts = matchConcepts(visualPart);
  const audioConcepts = matchConcepts(audioPart || raw);

  const cleanedVisual = cleanPhrase(visualPart) || cleanPhrase(raw);
  const cleanedAudio = cleanPhrase(audioPart);

  const tenorQuery = cleanedVisual || visualConcepts[0]?.tenor[0] || allConcepts[0]?.tenor[0] || raw;
  const tenorFallback = visualConcepts[0]?.tenor[0] || allConcepts[0]?.tenor[0] || 'reaction';

  const myinstantsQuery =
    cleanedAudio ||
    audioConcepts[0]?.sound[0] ||
    allConcepts[0]?.sound[0] ||
    cleanedVisual ||
    'vine boom';
  const myinstantsFallback =
    audioConcepts[0]?.sound[1] ||
    allConcepts[0]?.sound[1] ||
    audioConcepts[0]?.sound[0] ||
    'bruh';

  const useGif = /\bgif\b/i.test(raw);
  const fitMode = /\b(square|crop|cover|cuadrado|recortar)\b/i.test(raw) ? 'cover' : 'contain';
  const emoji = visualConcepts[0]?.emoji || audioConcepts[0]?.emoji || allConcepts[0]?.emoji || '🔊';
  const title = truncateText(toTitleCase(cleanedVisual || raw), 48) || 'AI Sticker';

  return {
    tenorQuery,
    tenorFallback,
    tenorType: useGif ? 'gifs' : 'stickers',
    myinstantsQuery,
    myinstantsFallback,
    title,
    emoji,
    syncMode: 'loop',
    fitMode
  };
}

function buildLlmSystemPrompt() {
  return [
    'You plan WhatsApp sound stickers by picking short search queries for Tenor (visual sticker/GIF) and Myinstants (meme sound effect).',
    'Return ONLY valid JSON with keys:',
    '- tenorQuery: concise 1-3 word English search query for Tenor',
    '- tenorFallback: broader 1-2 word English Tenor query',
    '- tenorType: "stickers" (default, transparent) or "gifs"',
    '- myinstantsQuery: concise 1-3 word English search query for Myinstants sound buttons (e.g. "vine boom", "sad violin", "bruh", "applause", "windows xp error", "meow")',
    '- myinstantsFallback: broader 1-2 word sound query',
    '- title: short catchy sticker title (max 40 chars)',
    '- emoji: single matching emoji',
    '- syncMode: "loop" | "freeze" | "trim"',
    '- fitMode: "contain" | "cover"'
  ].join('\n');
}

function parseLlmJson(text, fallback) {
  const raw = String(text || '').trim();
  const match = /\{[\s\S]*\}/.exec(raw);
  if (!match) return null;
  let parsed;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;

  return {
    tenorQuery: truncateText(parsed.tenorQuery || fallback.tenorQuery, 60) || fallback.tenorQuery,
    tenorFallback: truncateText(parsed.tenorFallback || fallback.tenorFallback, 40) || fallback.tenorFallback,
    tenorType: parsed.tenorType === 'gifs' ? 'gifs' : 'stickers',
    myinstantsQuery: truncateText(parsed.myinstantsQuery || fallback.myinstantsQuery, 60) || fallback.myinstantsQuery,
    myinstantsFallback: truncateText(parsed.myinstantsFallback || fallback.myinstantsFallback, 40) || fallback.myinstantsFallback,
    title: truncateText(parsed.title || fallback.title, 48) || fallback.title,
    emoji: truncateText(parsed.emoji || fallback.emoji, 8) || fallback.emoji,
    syncMode: ['loop', 'freeze', 'trim'].includes(parsed.syncMode) ? parsed.syncMode : 'loop',
    fitMode: ['contain', 'cover'].includes(parsed.fitMode) ? parsed.fitMode : 'contain'
  };
}

/**
 * Si el usuario configuró Gemini o OpenAI/Ollama en Ajustes, usa ese LLM para planificar
 * la búsqueda; si no o si falla, vuelve al planificador local.
 */
export async function planStickerWithAI(prompt, settings = loadSettings(), fetchImpl = fetch) {
  const localPlan = planStickerLocal(prompt);
  const provider = settings?.aiProvider || 'local';

  const geminiKey = settings?.aiApiKey || process.env.GEMINI_API_KEY || '';
  if (provider === 'gemini' && geminiKey) {
    const model = encodeURIComponent(settings.aiModel || 'gemini-2.5-flash');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': geminiKey
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: buildLlmSystemPrompt() }] },
          contents: [{ role: 'user', parts: [{ text: `Prompt: ${prompt}` }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.4 }
        }),
        signal: AbortSignal.timeout(AI_TIMEOUT_MS)
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData?.error?.message || `Gemini HTTP ${res.status}`);
      }
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const parsed = parseLlmJson(text, localPlan);
      if (parsed) return { plan: parsed, aiSource: 'gemini', usedFallback: false };
    } catch (err) {
      return { plan: localPlan, aiSource: 'local', usedFallback: true, llmError: err.message };
    }
  }

  if (provider === 'openai' && (settings.aiApiKey || settings.aiBaseUrl)) {
    const base = (settings.aiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = settings.aiModel || 'gpt-4o-mini';
    const headers = { 'Content-Type': 'application/json' };
    if (settings.aiApiKey) headers.Authorization = `Bearer ${settings.aiApiKey}`;
    try {
      const res = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          temperature: 0.4,
          messages: [
            { role: 'system', content: buildLlmSystemPrompt() },
            { role: 'user', content: `Prompt: ${prompt}` }
          ]
        }),
        signal: AbortSignal.timeout(AI_TIMEOUT_MS)
      });
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content || '';
      const parsed = parseLlmJson(text, localPlan);
      if (parsed) return { plan: parsed, aiSource: 'openai', usedFallback: false };
    } catch (err) {
      return { plan: localPlan, aiSource: 'local', usedFallback: true, llmError: err.message };
    }
  }

  return { plan: localPlan, aiSource: 'local', usedFallback: false };
}

export function scoreTenorCandidate(item, query, preferredType = 'any') {
  let score = 0;
  if (preferredType === 'stickers') {
    if (item.isSticker) score += 25;
  } else if (preferredType === 'gifs') {
    if (!item.isSticker) score += 15;
  } else if (item.isSticker) {
    score += 8;
  }
  if (!item.isStatic) score += 20;
  if (item.duration >= 0.8 && item.duration <= 7.5) score += 12;
  else if (item.duration > 10) score -= 8;

  if (Array.isArray(item.dims) && item.dims[0] && item.dims[1]) {
    const ratio = item.dims[0] / item.dims[1];
    if (ratio >= 0.65 && ratio <= 1.55) score += 8;
  }

  const titleTokens = new Set(tokenize(item.title));
  const queryTokens = tokenize(query);
  for (const qt of queryTokens) {
    if (titleTokens.has(qt)) score += 10;
    else if (item.title.toLowerCase().includes(qt)) score += 5;
  }
  return score;
}

export function scoreSoundCandidate(item, query) {
  let score = 0;
  const nameLower = String(item.name || '').toLowerCase();
  const slugLower = String(item.slug || '').toLowerCase();
  const qLower = String(query || '').toLowerCase().trim();
  if (qLower && nameLower === qLower) score += 40;
  else if (qLower && nameLower.includes(qLower)) score += 24;

  const queryTokens = tokenize(query);
  for (const qt of queryTokens) {
    if (nameLower.includes(qt)) score += 12;
    else if (slugLower.includes(qt)) score += 6;
  }
  if (item.name.length <= 32) score += 5;
  if (item.durationSec > 0) {
    if (item.durationSec >= 0.4 && item.durationSec <= 10) score += 10;
    else if (item.durationSec > 25) score -= 12;
  }
  if (item.source === 'myinstants') score += 4;
  return score;
}

function rankAndPick(items, query, scorer, excludeValues, getKey, variantOffset = 0) {
  const excluded = new Set((excludeValues || []).map(String));
  const ranked = [...items]
    .map((item, idx) => ({ item, score: scorer(item, query) - idx * 0.25 }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item);

  const available = ranked.filter((item) => !excluded.has(String(getKey(item))));
  const pool = available.length ? available : ranked;
  if (!pool.length) return { chosen: null, candidates: [] };
  const idx = Math.max(0, Number(variantOffset) || 0) % pool.length;
  return { chosen: pool[idx], candidates: ranked };
}

/**
 * Busca en paralelo el mejor sticker en Tenor y el mejor sonido en Myinstants para el prompt.
 */
export async function findStickerAndSound({
  prompt,
  settings = loadSettings(),
  variant = 0,
  visualType = 'auto', // 'auto' | 'stickers' | 'gifs' | 'any'
  fitMode = null,
  excludeVisualIds = [],
  excludeSoundSlugs = [],
  tenorFetch = fetch,
  giphyFetch = fetch,
  myinstantsFetch = fetch,
  tunaFetch = fetch,
  wikimediaFetch = fetch,
  aiFetch = fetch
}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    const err = new Error(tr('Escribe qué sticker y sonido quieres crear.', 'Describe what sticker and sound you want to create.'));
    err.statusCode = 400;
    throw err;
  }

  const { plan, aiSource, usedFallback, llmError } = await planStickerWithAI(cleanPrompt, settings, aiFetch);
  const effectiveType = ['stickers', 'gifs', 'any'].includes(visualType) ? visualType : plan.tenorType || 'stickers';
  if (fitMode === 'contain' || fitMode === 'cover') plan.fitMode = fitMode;
  if (effectiveType === 'gifs' || effectiveType === 'stickers') plan.tenorType = effectiveType;

  const safeSearch = async (fn, query, fallback, extra = {}, capMs = 6000) => {
    let timer;
    const run = (async () => {
      try {
        const r = await fn({ query, ...extra });
        if (r.items.length || !fallback || fallback === query) return r.items;
        const r2 = await fn({ query: fallback, ...extra });
        return r2.items;
      } catch {
        return [];
      }
    })();
    const cap = new Promise((resolve) => {
      timer = setTimeout(() => resolve([]), capMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([run, cap]);
    } finally {
      clearTimeout(timer);
    }
  };

  const tenorTypeArg = effectiveType === 'gifs' ? 'gifs' : 'stickers';
  const giphyTypeArg = effectiveType === 'stickers' ? 'stickers' : 'gifs';

  const [tenorItems, giphyItems, miItems, tunaItems, wmItems] = await Promise.all([
    safeSearch(searchTenor, plan.tenorQuery, plan.tenorFallback, { type: tenorTypeArg, limit: 20, fetchImpl: tenorFetch }, 7000),
    safeSearch(searchGiphy, plan.tenorQuery, plan.tenorFallback, { type: giphyTypeArg, limit: 16, fetchImpl: giphyFetch }, 4000),
    safeSearch(searchMyinstants, plan.myinstantsQuery, plan.myinstantsFallback, { limit: 15, fetchImpl: myinstantsFetch }, 6000),
    safeSearch(searchTuna, plan.myinstantsQuery, plan.myinstantsFallback, { limit: 12, fetchImpl: tunaFetch }, 4000),
    safeSearch(searchWikimediaAudio, plan.myinstantsQuery, plan.myinstantsFallback, { limit: 8, fetchImpl: wikimediaFetch }, 3500)
  ]);

  const allVisuals = [...tenorItems, ...giphyItems];
  const allSounds = [...miItems, ...tunaItems, ...wmItems];

  const visualPick = rankAndPick(
    allVisuals,
    plan.tenorQuery,
    (it, q) => scoreTenorCandidate(it, q, effectiveType),
    excludeVisualIds,
    (it) => it.id,
    variant
  );
  const soundPick = rankAndPick(
    allSounds,
    plan.myinstantsQuery,
    scoreSoundCandidate,
    excludeSoundSlugs,
    (it) => it.slug,
    variant
  );

  if (!visualPick.chosen) {
    throw new Error(tr(`No encontré stickers o GIFs para «${plan.tenorQuery}». Prueba otra descripción.`, `Could not find stickers or GIFs for "${plan.tenorQuery}". Try another prompt.`));
  }
  if (!soundPick.chosen) {
    throw new Error(tr(`No encontré sonidos para «${plan.myinstantsQuery}». Prueba otra descripción.`, `Could not find sounds for "${plan.myinstantsQuery}". Try another prompt.`));
  }

  return {
    prompt: cleanPrompt,
    plan,
    aiSource,
    usedFallback,
    llmError: llmError || null,
    visual: visualPick.chosen,
    sound: soundPick.chosen,
    visualCandidates: visualPick.candidates.slice(0, 12),
    soundCandidates: soundPick.candidates.slice(0, 12)
  };
}

/**
 * Flujo automático completo: planifica con IA, busca visual (Tenor + GIPHY) y sonido,
 * descarga ambos archivos, genera el sticker con audio y lo guarda en la biblioteca.
 */
export async function generateAiSticker({
  prompt,
  settings = loadSettings(),
  library = null,
  variant = 0,
  visualType = 'auto',
  fitMode = null,
  speed = 1,
  gifEffect = 'normal',
  excludeVisualIds = [],
  excludeSoundSlugs = [],
  onProgress = null,
  tenorFetch = fetch,
  giphyFetch = fetch,
  myinstantsFetch = fetch,
  tunaFetch = fetch,
  wikimediaFetch = fetch,
  aiFetch = fetch
}) {
  const report = (stage, extra) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress(stage, extra);
      } catch {
        // ignore
      }
    }
  };

  report('ai-plan');
  report('ai-search');
  const suggestion = await findStickerAndSound({
    prompt,
    settings,
    variant,
    visualType,
    fitMode,
    excludeVisualIds,
    excludeSoundSlugs,
    tenorFetch,
    giphyFetch,
    myinstantsFetch,
    tunaFetch,
    wikimediaFetch,
    aiFetch
  });

  ensureDataDirs();
  const workDir = path.join(TMP_DIR, `ai_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(workDir, { recursive: true });

  let built = null;
  try {
    report('ai-download');
    const downloadVisual = () => {
      if (suggestion.visual.source === 'giphy') {
        return downloadGiphyMedia({ url: suggestion.visual.importUrl, title: suggestion.visual.title, fetchImpl: giphyFetch });
      }
      return downloadTenorMedia({ url: suggestion.visual.importUrl, title: suggestion.visual.title, fetchImpl: tenorFetch });
    };
    const downloadSound = () => {
      if (suggestion.sound.source === 'tuna') {
        return downloadTunaMedia({ url: suggestion.sound.soundUrl, title: suggestion.sound.name, fetchImpl: tunaFetch });
      }
      if (suggestion.sound.source === 'wikimedia') {
        return downloadWikimediaMedia({ url: suggestion.sound.soundUrl, title: suggestion.sound.name, fetchImpl: wikimediaFetch });
      }
      return downloadMyinstantsMedia({ url: suggestion.sound.soundUrl, title: suggestion.sound.name, fetchImpl: myinstantsFetch });
    };
    const [visualMedia, soundMedia] = await Promise.all([
      downloadVisual(),
      downloadSound()
    ]);

    const visualPath = path.join(workDir, visualMedia.fileName);
    const audioPath = path.join(workDir, soundMedia.fileName);
    fs.writeFileSync(visualPath, visualMedia.buffer);
    fs.writeFileSync(audioPath, soundMedia.buffer);

    const [vProbe, aProbe] = await Promise.all([probeMedia(visualPath), probeMedia(audioPath)]);
    const audioDur = Math.max(0.4, Math.min(LIMITS.DEFAULT_MAX_DURATION_SECONDS, aProbe.audio?.duration || aProbe.duration || 4));
    const visualDur = vProbe.duration > 0 ? Math.min(LIMITS.DEFAULT_MAX_DURATION_SECONDS, vProbe.duration) : audioDur;

    let syncMode = suggestion.plan.syncMode || 'loop';
    if (vProbe.isStaticImage) {
      syncMode = 'freeze';
    } else if (visualDur >= audioDur + 0.3) {
      syncMode = 'trim';
    } else if (syncMode === 'trim' && visualDur + 0.2 < audioDur) {
      syncMode = 'loop';
    }

    built = await buildSoundSticker({
      visualPath,
      audioPath,
      options: {
        title: suggestion.plan.title,
        packName: settings.packName,
        publisher: settings.publisher,
        emoji: suggestion.plan.emoji || settings.emoji,
        stereo: Boolean(settings.stereo),
        maxStickerKb: settings.maxStickerKb,
        fitMode: suggestion.plan.fitMode || 'contain',
        syncMode,
        speed,
        gifEffect,
        visualStartSec: 0,
        visualDurationSec: visualDur,
        audioStartSec: 0,
        audioDurationSec: audioDur
      },
      onProgress: report
    });

    let sticker = null;
    if (library) {
      report('save');
      const saved = library.saveFromBuild(built);
      const { webpPath, oggPath, ...pubSticker } = saved;
      sticker = pubSticker;
    }

    return {
      ...suggestion,
      sticker,
      built
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    if (library && built?.workDir) {
      fs.rmSync(built.workDir, { recursive: true, force: true });
    }
  }
}

/**
 * Comprueba la conexión con el proveedor de IA configurado (Gemini u OpenAI/Ollama).
 */
export async function testAiConnection(settings = loadSettings(), fetchImpl = fetch) {
  const provider = settings?.aiProvider || 'local';
  if (provider === 'local') {
    return { ok: true, provider: 'local', model: 'built-in' };
  }

  if (provider === 'gemini') {
    const apiKey = settings?.aiApiKey || process.env.GEMINI_API_KEY || '';
    if (!apiKey) {
      const err = new Error(tr('Falta la clave API de Gemini.', 'Missing Gemini API key.'));
      err.statusCode = 400;
      throw err;
    }
    const model = settings?.aiModel || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Reply with {"ok":true}' }] }],
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 20 }
      }),
      signal: AbortSignal.timeout(AI_TIMEOUT_MS)
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const err = new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
      err.statusCode = res.status === 401 || res.status === 403 ? 400 : 502;
      throw err;
    }
    return { ok: true, provider: 'gemini', model };
  }

  if (provider === 'openai') {
    const base = (settings?.aiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = settings?.aiModel || 'gpt-4o-mini';
    const headers = { 'Content-Type': 'application/json' };
    if (settings?.aiApiKey) headers.Authorization = `Bearer ${settings.aiApiKey}`;
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Say ok' }]
      }),
      signal: AbortSignal.timeout(AI_TIMEOUT_MS)
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const err = new Error(data?.error?.message || `LLM HTTP ${res.status}`);
      err.statusCode = res.status === 401 || res.status === 403 ? 400 : 502;
      throw err;
    }
    return { ok: true, provider: 'openai', model };
  }

  const err = new Error(tr('Proveedor de IA no válido.', 'Invalid AI provider.'));
  err.statusCode = 400;
  throw err;
}
