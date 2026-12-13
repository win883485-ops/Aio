// Jarvis backend for Cloudflare Workers (free plan).
// Secrets to add in Cloudflare: GEMINI_KEY, GROQ_KEY, OPENROUTER_KEY (any one is enough), optional ACCESS_CODE.
const G = 'https://generativelanguage.googleapis.com/v1beta';
const cache = {};
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-code',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const out = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const wrap = (text, provider) => ({ provider, candidates: [{ content: { parts: [{ text }] } }] });

function toChat(b) {
  const m = [];
  const s = b.systemInstruction && b.systemInstruction.parts.map((p) => p.text).join('');
  if (s) m.push({ role: 'system', content: s });
  for (const c of b.contents || [])
    m.push({ role: c.role === 'model' ? 'assistant' : 'user', content: c.parts.map((p) => p.text || '').join('') });
  return m;
}

async function gemini(b, env) {
  if (!env.GEMINI_KEY) throw new Error('no key');
  if (!cache.g) {
    const r = await fetch(G + '/models?pageSize=100', { headers: { 'x-goog-api-key': env.GEMINI_KEY } });
    const j = await r.json();
    cache.g = (j.models || [])
      .filter((x) => (x.supportedGenerationMethods || []).includes('generateContent'))
      .map((x) => x.name.replace('models/', ''))
      .filter((n) => /flash/i.test(n) && !/tts|image|live|audio|thinking|exp|preview-\d/i.test(n));
    cache.g.sort((a, c) => (/lite/i.test(c) ? 1 : 0) - (/lite/i.test(a) ? 1 : 0));
  }
  let err = '';
  for (const n of cache.g.slice(0, 5)) {
    const r = await fetch(`${G}/models/${n}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
      body: JSON.stringify(b),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.candidates) { j.provider = 'gemini:' + n; return j; }
    err = n + ' ' + r.status;
    if (![429, 404, 503].includes(r.status)) break;
  }
  throw new Error(err || 'gemini failed');
}

async function oai(url, key, models, b, name, extra = {}) {
  const messages = toChat(b);
  let err = '';
  for (const m of models) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, ...extra },
      body: JSON.stringify({ model: m, messages, max_tokens: 400 }),
    });
    const j = await r.json().catch(() => ({}));
    const t = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (r.ok && t) return wrap(t.trim(), name + ':' + m);
    err = m + ' ' + r.status;
    if (r.status === 401 || r.status === 403) break;
  }
  throw new Error(err || name + ' failed');
}

async function groq(b, env) {
  if (!env.GROQ_KEY) throw new Error('no key');
  if (!cache.q) {
    const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: 'Bearer ' + env.GROQ_KEY } });
    const j = await r.json();
    const good = (i) => (/70b|versatile|gpt-oss|llama-4/i.test(i) ? 1 : 0);
    cache.q = (j.data || []).map((x) => x.id).filter((i) => !/whisper|tts|guard|prompt|distil|embed/i.test(i)).sort((a, c) => good(c) - good(a));
  }
  return oai('https://api.groq.com/openai/v1/chat/completions', env.GROQ_KEY, cache.q.slice(0, 3), b, 'groq');
}

async function openrouter(b, env) {
  if (!env.OPENROUTER_KEY) throw new Error('no key');
  if (!cache.o) {
    const r = await fetch('https://openrouter.ai/api/v1/models');
    const j = await r.json();
    const good = (i) => (/llama|gemma|qwen|mistral|gpt-oss/i.test(i) ? 1 : 0);
    cache.o = (j.data || []).map((x) => x.id).filter((i) => /:free$/.test(i) && !/vision|image|embed|vl/i.test(i)).sort((a, c) => good(c) - good(a));
  }
  return oai('https://openrouter.ai/api/v1/chat/completions', env.OPENROUTER_KEY, cache.o.slice(0, 4), b, 'openrouter');
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method !== 'POST') return out({ ok: true, note: 'Jarvis backend is running' });
    if (env.ACCESS_CODE && req.headers.get('x-code') !== env.ACCESS_CODE)
      return out({ err: '403: wrong access code', status: 403 });
    let b;
    try { b = await req.json(); } catch (e) { return out({ err: '400: bad request', status: 400 }); }
    const errs = [];
    for (const [n, f] of [['gemini', gemini], ['groq', groq], ['openrouter', openrouter]]) {
      try {
        return out(await f(n === 'gemini' ? b : { ...b, tools: undefined }, env));
      } catch (e) {
        errs.push(n + ': ' + (e && e.message ? e.message : e));
      }
    }
    return out({ err: '429: every free provider is busy or out of quota (' + errs.join('; ') + ')', status: 429 });
  },
};
