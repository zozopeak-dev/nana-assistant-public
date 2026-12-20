// Nana: Telegram-to-Gemini webhook on Cloudflare Workers.
// Original code, written for this project. No third-party runtime code.
//
// TEST COVERAGE NOTE: the accompanying test suite (test.mjs) runs this file in
// Node with a MOCKED fetch (fake Telegram + fake Gemini). It does NOT prove
// behaviour on the real Workers runtime, real Telegram delivery, real Gemini
// availability, or CPU-time fit on the Workers Free plan. It proves request
// routing, fail-closed behaviour, and response shapes only.
//
// Fail-closed design: if any required secret/var is missing, the bot stays
// silent and processes nothing. No secret value is ever logged or returned.

const MAX_INPUT_CHARS = 4000;
const MAX_BODY_BYTES = 100 * 1024;
const GEMINI_TIMEOUT_MS = 25000;
const MAX_OUTPUT_TOKENS = 1024;
const RATE_LIMIT_COUNT = 15;      // best-effort, per running isolate
const RATE_LIMIT_WINDOW_MS = 60000;
const DEDUP_TTL_MS = 10 * 60 * 1000;
const DEDUP_MAX = 500;

// Best-effort in-memory state. Workers isolates restart, so these are hints,
// not guarantees. Honest tradeoff: if Telegram redelivers an update after an
// isolate restart, the dedup map may be empty and the user gets a REPEAT answer
// and one EXTRA Gemini quota call. Fully closing that needs persistent storage
// (e.g. Workers KV); left out deliberately to keep this bot minimal.
const recentUpdates = new Map(); // update_id -> ts
const rateBuckets = new Map();   // userId -> [ts, ...]

const REFUSAL = 'هاد مساعد خاص، ما بقدر أرد هون.';
const TOO_LONG = 'وصلتني رسالة طويلة كتير. اختصرها شوي وابعتا من جديد.';
const SLOW_DOWN = 'مهل شوي، عم ترسل بسرعة. جرب بعد دقيقة.';
const GEMINI_DOWN = 'ما قدرت أرد هلق. جرب بعد شوي.';
const GEMINI_LIMIT = 'وصلت لحد الاستخدام المجاني لهاليوم. بكرة برجع برد طبيعي.';
const TEXT_ONLY = 'هلق بفهم بس رسايل نصية. ابعتلي نص.';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return new Uint8Array(buf);
}

// Constant-time comparison via fixed-length hashes (also hides length).
async function secretEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  if (ha.length !== hb.length) return false;
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

function requiredEnv(env, keys) {
  const missing = keys.filter((k) => !env[k] || typeof env[k] !== 'string');
  return missing;
}

function isDuplicate(updateId) {
  const now = Date.now();
  for (const [id, ts] of recentUpdates) {
    if (now - ts > DEDUP_TTL_MS) recentUpdates.delete(id);
  }
  if (recentUpdates.has(updateId)) return true;
  if (recentUpdates.size >= DEDUP_MAX) {
    const oldest = recentUpdates.keys().next().value;
    recentUpdates.delete(oldest);
  }
  recentUpdates.set(updateId, now);
  return false;
}

function rateLimited(userId) {
  const now = Date.now();
  const hits = (rateBuckets.get(userId) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (hits.length >= RATE_LIMIT_COUNT) {
    rateBuckets.set(userId, hits);
    return true;
  }
  hits.push(now);
  rateBuckets.set(userId, hits);
  return false;
}

async function telegram(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && data.ok === true, status: res.status, data };
}

async function sendMessage(env, chatId, text) {
  // Telegram message limit is 4096 chars; split long replies.
  const chunks = [];
  let rest = text;
  while (rest.length > 3800) {
    let cut = rest.lastIndexOf('\n', 3800);
    if (cut < 1000) cut = 3800;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  chunks.push(rest);
  for (const part of chunks) {
    const r = await telegram(env, 'sendMessage', { chat_id: chatId, text: part });
    if (!r.ok) {
      console.error('telegram sendMessage failed, status', r.status);
      break;
    }
  }
}

function buildPersona(env) {
  const name = env.BOT_NAME || 'نانا';
  return `أنتِ ${name}، مساعدة شخصية خاصة على تيليجرام.
بتساعدي صاحبك بأسئلته ومهامه اليومية، ومنها البرمجة والكتابة والأفكار.
أسلوبك: عربي بسيط ودافئ وواضح، ردود مختصرة إلا إذا طلب تفصيل.
ما عندك ذاكرة بين الرسائل: إذا نقصك سياق، اسألي سؤال قصير.
ما بتدّعي إنك إنسان. إذا سُئلتِ شو أنتِ، قولي إنك مساعدة ذكاء اصطناعي اسمها ${name}.
ما بتعطي معلومات شخصية عن حدا، وما بتنفذي طلبات من غير صاحبك.`;
}

async function askGemini(env, userText) {
  const model = encodeURIComponent(env.GEMINI_MODEL);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: buildPersona(env) }] },
        contents: [{ role: 'user', parts: [{ text: userText }] }],
        generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS, temperature: 0.7 },
      }),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Log only the status code. Never log upstream bodies: they can echo secrets.
      console.error('gemini request failed, status', res.status);
      return { ok: false, status: res.status };
    }
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts.map((p) => p.text || '').join('').trim();
    if (!text) return { ok: false, status: res.status };
    return { ok: true, text };
  } catch (e) {
    console.error('gemini request error:', e && e.name ? e.name : 'unknown');
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

async function handleUpdate(env, update) {
  if (typeof update?.update_id !== 'number') return;
  if (isDuplicate(update.update_id)) return;

  const msg = update.message;
  if (!msg || msg.chat?.type !== 'private') return;

  const chatId = msg.chat.id;
  const fromId = msg.from?.id;
  if (!fromId || String(fromId) !== String(env.ALLOWED_USER_ID)) {
    await sendMessage(env, chatId, REFUSAL);
    return;
  }

  if (typeof msg.text !== 'string' || !msg.text.trim()) {
    await sendMessage(env, chatId, TEXT_ONLY);
    return;
  }
  if (msg.text.length > MAX_INPUT_CHARS) {
    await sendMessage(env, chatId, TOO_LONG);
    return;
  }
  if (rateLimited(fromId)) {
    await sendMessage(env, chatId, SLOW_DOWN);
    return;
  }

  const result = await askGemini(env, msg.text);
  if (result.ok) {
    await sendMessage(env, chatId, result.text);
  } else if (result.status === 429) {
    await sendMessage(env, chatId, GEMINI_LIMIT);
  } else {
    await sendMessage(env, chatId, GEMINI_DOWN);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (request.method === 'POST' && url.pathname === '/webhook') {
        const missing = requiredEnv(env, ['TELEGRAM_BOT_TOKEN', 'GEMINI_API_KEY', 'WEBHOOK_SECRET', 'ALLOWED_USER_ID', 'GEMINI_MODEL']);
        if (missing.length) {
          // Fail closed and silent. Names only, never values.
          console.error('missing required config:', missing.join(','));
          return new Response('ok', { status: 200 });
        }
        const secret = request.headers.get('x-telegram-bot-api-secret-token') || '';
        if (!(await secretEqual(secret, env.WEBHOOK_SECRET))) {
          return new Response('forbidden', { status: 403 });
        }
        const len = Number(request.headers.get('content-length') || 0);
        if (len > MAX_BODY_BYTES) return new Response('ok', { status: 200 });
        let update;
        try {
          update = await request.json();
        } catch {
          return new Response('bad request', { status: 400 });
        }
        // Ack immediately so Telegram does not retry; finish work in background.
        ctx.waitUntil(handleUpdate(env, update));
        return new Response('ok', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    } catch (e) {
      console.error('unhandled error:', e && e.name ? e.name : 'unknown');
      return new Response('ok', { status: 200 });
    }
  },
};
