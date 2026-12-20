// MOCKED-RUNTIME TESTS for worker.js.
// These run in Node with a fake fetch (fake Telegram + fake Gemini) and a fake
// ctx. They do NOT test the real Cloudflare Workers runtime, real Telegram
// delivery, real Gemini responses, or Workers Free CPU-time fit.

let importCounter = 0;
let worker;

const ENV = {
  TELEGRAM_BOT_TOKEN: 'mock-token',
  GEMINI_API_KEY: 'mock-key',
  WEBHOOK_SECRET: 'mock-webhook-secret',
  ALLOWED_USER_ID: '10101',
  BOT_NAME: 'نانا',
  GEMINI_MODEL: 'mock-model',
};

mockFetch();

let calls; // recorded fetch calls: {url, method, body}
let geminiResponder;

function mockFetch() {
  globalThis.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : {};
    calls.push({ url: String(url), body });
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return geminiResponder(url, body);
    }
    // Telegram endpoints
    if (String(url).endsWith('/sendMessage')) {
      return tgOk(true);
    }
    return tgOk(true);
  };
}
function tgOk(result) {
  return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } });
}
function geminiText(text) {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
}
const ctx = { waitUntil(p) { this.p = p; } };

function webhookReq(update, secret = ENV.WEBHOOK_SECRET) {
  return new Request('https://w.example/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify(update),
  });
}
function ownerUpdate(text, updateId) {
  return { update_id: updateId, message: { message_id: updateId, chat: { id: 555, type: 'private' }, from: { id: 10101 }, text } };
}
const telegramSends = () => calls.filter((c) => c.url.endsWith('/sendMessage'));
const geminiCalls = () => calls.filter((c) => c.url.includes('generativelanguage'));

let pass = 0, fail = 0;
async function t(name, fn) {
  worker = (await import('./worker.mjs?fresh=' + (importCounter++))).default;
  calls = [];
  geminiResponder = () => geminiText('أهلين! جواب تجريبي.');
  ctx.p = null;
  try {
    await fn();
    pass++;
    console.log('PASS', name);
  } catch (e) {
    fail++;
    console.log('FAIL', name, '-', e.message);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

// 1. Missing WEBHOOK_SECRET -> fail closed, silent 200, zero outbound calls
await t('missing WEBHOOK_SECRET fails closed', async () => {
  const env = { ...ENV }; delete env.WEBHOOK_SECRET;
  const res = await worker.fetch(webhookReq(ownerUpdate('مرحبا', 101)), env, ctx);
  assert(res.status === 200, 'expected 200');
  await ctx.p;
  assert(calls.length === 0, `expected no outbound calls, got ${calls.length}`);
});

// 2. Missing ALLOWED_USER_ID -> fail closed, no Gemini call
await t('missing ALLOWED_USER_ID fails closed', async () => {
  const env = { ...ENV }; delete env.ALLOWED_USER_ID;
  const res = await worker.fetch(webhookReq(ownerUpdate('مرحبا', 102)), env, ctx);
  assert(res.status === 200, 'expected 200');
  await ctx.p;
  assert(geminiCalls().length === 0, 'gemini must not be called');
});

// 3. Wrong webhook secret -> 403, nothing processed
await t('wrong webhook secret rejected 403', async () => {
  const res = await worker.fetch(webhookReq(ownerUpdate('مرحبا', 103), 'wrong'), ENV, ctx);
  assert(res.status === 403, `expected 403, got ${res.status}`);
  assert(calls.length === 0, 'no outbound calls expected');
});

// 4. Non-owner sender -> refusal, no Gemini
await t('non-owner gets refusal, no gemini', async () => {
  const upd = { update_id: 104, message: { message_id: 1, chat: { id: 777, type: 'private' }, from: { id: 444 }, text: 'hi' } };
  const res = await worker.fetch(webhookReq(upd), ENV, ctx);
  assert(res.status === 200, 'expected 200');
  await ctx.p;
  assert(telegramSends().length === 1, 'one refusal expected');
  assert(telegramSends()[0].body.text.includes('خاص'), 'refusal text');
  assert(geminiCalls().length === 0, 'gemini must not be called');
});

// 5. Group chat message ignored entirely
await t('group chat ignored', async () => {
  const upd = { update_id: 105, message: { message_id: 1, chat: { id: -99, type: 'group' }, from: { id: 10101 }, text: 'hi' } };
  const res = await worker.fetch(webhookReq(upd), ENV, ctx);
  assert(res.status === 200, 'expected 200');
  await ctx.p;
  assert(calls.length === 0, `expected silence, got ${calls.length} calls`);
});

// 6. Owner question -> Gemini called with persona, reply sent to owner chat
await t('owner question answered', async () => {
  const res = await worker.fetch(webhookReq(ownerUpdate('شو عاصمة فرنسا؟', 106)), ENV, ctx);
  assert(res.status === 200, 'expected 200');
  await ctx.p;
  assert(geminiCalls().length === 1, 'gemini called once');
  const g = geminiCalls()[0].body;
  assert(g.systemInstruction.parts[0].text.includes('نانا'), 'persona has bot name');
  assert(g.generationConfig.maxOutputTokens <= 1024, 'output capped');
  const sends = telegramSends();
  assert(sends.length === 1 && sends[0].body.chat_id === 555, 'reply to owner chat');
  assert(sends[0].body.text.includes('جواب تجريبي'), 'gemini text forwarded');
});

// 7. Duplicate update_id -> second delivery ignored (no extra Gemini call)
await t('duplicate update deduped', async () => {
  await worker.fetch(webhookReq(ownerUpdate('سؤال', 107)), ENV, ctx); await ctx.p;
  await worker.fetch(webhookReq(ownerUpdate('سؤال', 107)), ENV, ctx); await ctx.p;
  assert(geminiCalls().length === 1, `expected 1 gemini call, got ${geminiCalls().length}`);
});

// 8. Rate limit: 16th message in a minute -> slow-down, no Gemini for it
await t('rate limit kicks in', async () => {
  for (let i = 0; i < 16; i++) {
    await worker.fetch(webhookReq(ownerUpdate(`msg ${i}`, 200 + i)), ENV, ctx);
    await ctx.p;
  }
  const sends = telegramSends();
  assert(sends[sends.length - 1].body.text.includes('مهل'), 'last reply is slow-down');
  assert(geminiCalls().length === 15, `expected 15 gemini calls, got ${geminiCalls().length}`);
});

// 9. Oversized message -> too-long reply, no Gemini
await t('oversized input rejected', async () => {
  await worker.fetch(webhookReq(ownerUpdate('x'.repeat(5000), 300)), ENV, ctx);
  await ctx.p;
  assert(telegramSends()[0].body.text.includes('طويلة'), 'too-long reply');
  assert(geminiCalls().length === 0, 'gemini must not be called');
});

// 10. Gemini 500 -> generic apology, no upstream detail leaked
await t('gemini error yields generic apology', async () => {
  geminiResponder = () => new Response(JSON.stringify({ error: { message: 'key mock-key leaked?' } }), { status: 500 });
  await worker.fetch(webhookReq(ownerUpdate('سؤال', 400)), ENV, ctx);
  await ctx.p;
  const reply = telegramSends()[0].body.text;
  assert(reply.includes('جرب بعد شوي'), 'generic apology');
  assert(!reply.includes('mock-key') && !reply.includes('leaked'), 'no upstream detail in reply');
});

// 11. Gemini 429 -> free-limit message
await t('gemini 429 yields limit message', async () => {
  geminiResponder = () => new Response(JSON.stringify({ error: { message: 'quota' } }), { status: 429 });
  await worker.fetch(webhookReq(ownerUpdate('سؤال', 401)), ENV, ctx);
  await ctx.p;
  assert(telegramSends()[0].body.text.includes('المجاني'), 'limit message');
});

// 14. Unknown route -> 404
await t('unknown route 404', async () => {
  const res = await worker.fetch(new Request('https://w.example/', { method: 'GET' }), ENV, ctx);
  assert(res.status === 404, 'expected 404');
});

// 15. Non-text message -> polite text-only note, no Gemini
await t('non-text message handled', async () => {
  const upd = { update_id: 500, message: { message_id: 1, chat: { id: 555, type: 'private' }, from: { id: 10101 }, photo: [{}] } };
  await worker.fetch(webhookReq(upd), ENV, ctx);
  await ctx.p;
  assert(telegramSends()[0].body.text.includes('نصية'), 'text-only note');
  assert(geminiCalls().length === 0, 'gemini must not be called');
});

await t('private setup and identity paths are absent', async () => {
  for (const path of ['/setup', '/whoami']) {
    const req = new Request('https://w.example' + path, { method: 'POST' });
    const res = await worker.fetch(req, { ...ENV, SETUP_ENABLED: 'true' }, ctx);
    assert(res.status === 404, 'route must not be available');
  }
  assert(calls.length === 0, 'no outbound calls');
});
console.log(`\n${pass} passed, ${fail} failed (mocked runtime)`);
process.exit(fail ? 1 : 0);
