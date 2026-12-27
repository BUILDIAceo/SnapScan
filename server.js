import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import webpush from 'web-push';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenerativeAI } from '@google/generative-ai';

dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
if (VAPID_PUBLIC && VAPID_PRIVATE) webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:you@example.com', VAPID_PUBLIC, VAPID_PRIVATE);
const ALARM_LIMIT = { plus: 3, deluxe: 8 };
// Works without a secret key: the webhook only needs the signing secret. The key is only for the billing portal.
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_not_set');
const DB = path.join(process.env.DATA_DIR || __dirname, 'usage.json');
// Set GEMINI_MODEL in Render to change the model without a code change.
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
// Reads an API key from the environment. Strips quotes, spaces and a pasted "Bearer " prefix,
// and treats an empty value as not set, so a stray paste in Render can't block the other provider.
function apiKey(name) {
  let k = String(process.env[name] || '').trim();
  k = k.replace(/^(['"])(.*)\1$/, '$2').trim().replace(/^Bearer\s+/i, '').trim();
  return k;
}
let geminiClient = null;
function geminiModel() {
  if (!apiKey('GEMINI_API_KEY')) return null;
  if (!geminiClient) geminiClient = new GoogleGenerativeAI(apiKey('GEMINI_API_KEY'));
  return geminiClient.getGenerativeModel({ model: GEMINI_MODEL });
}
// Google's "high demand" (503) is usually brief, so retry a few times before giving up.
async function generateWithRetry(model, request) {
  const delays = [1000, 3000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await model.generateContent(request);
    } catch (e) {
      const busy = e?.status === 503 || /high demand|overloaded|unavailable/i.test(e?.message || '');
      if (!busy || attempt >= delays.length) throw e;
      await new Promise(r => setTimeout(r, delays[attempt]));
    }
  }
}
// One AI call for every feature: OpenAI when OPENAI_API_KEY is set, otherwise Gemini.
// parts: [{ text }] or [{ image: { mimeType, data } }]. Returns the reply text.
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
async function openAIChat({ system = '', parts = [], maxTokens = 650, json = false }) {
  const key = (apiKey('OPENAI_API_KEY') || '').trim();
  const content = parts.map(p => p.image
    ? { type: 'image_url', image_url: { url: `data:${p.image.mimeType || 'image/jpeg'};base64,${p.image.data}` } }
    : { type: 'text', text: String(p.text || '') });
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content }],
      max_completion_tokens: maxTokens,
      ...(json ? { response_format: { type: 'json_object' } } : {})
    })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(d?.error?.message || 'OpenAI request failed.');
    err.status = r.status;
    err.code = d?.error?.code || d?.error?.type || '';
    throw err;
  }
  return d.choices?.[0]?.message?.content || '';
}
// Groq speaks the OpenAI chat format, so it uses the same request shape at its own address.
const GROQ_MODEL = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';
async function groqChat({ system = '', parts = [], maxTokens = 650, json = false }) {
  const key = apiKey('GROQ_API_KEY');
  const content = parts.map(p => p.image
    ? { type: 'image_url', image_url: { url: `data:${p.image.mimeType || 'image/jpeg'};base64,${p.image.data}` } }
    : { type: 'text', text: String(p.text || '') });
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content }],
      max_completion_tokens: maxTokens,
      ...(json ? { response_format: { type: 'json_object' } } : {})
    })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(d?.error?.message || 'Groq request failed.');
    err.status = r.status;
    err.code = d?.error?.code || d?.error?.type || '';
    throw err;
  }
  // Some Qwen models print a <think> block first; keep only the answer.
  return (d.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}
// OpenRouter is the backup: used when Groq is missing or fails.
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini';
async function openRouterChat({ system = '', parts = [], maxTokens = 650, json = false }) {
  const key = apiKey('OPENROUTER_API_KEY');
  const content = parts.map(p => p.image
    ? { type: 'image_url', image_url: { url: `data:${p.image.mimeType || 'image/jpeg'};base64,${p.image.data}` } }
    : { type: 'text', text: String(p.text || '') });
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}`, 'X-Title': 'SnapScan' },
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content }],
      max_tokens: maxTokens,
      ...(json ? { response_format: { type: 'json_object' } } : {})
    })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(d?.error?.message || 'OpenRouter request failed.');
    err.status = r.status;
    throw err;
  }
  return (d.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}
// Groq is the main provider; OpenRouter answers if Groq is not set up or fails.
async function generateAI(opts) {
  const hasGroq = !!apiKey('GROQ_API_KEY');
  const hasOpenRouter = !!apiKey('OPENROUTER_API_KEY');
  if (!hasGroq && !hasOpenRouter) throw Object.assign(new Error('The AI key is not set up on the server yet.'), { status: 503, notConfigured: true });
  if (!hasGroq) return openRouterChat(opts);
  try {
    return await groqChat(opts);
  } catch (e) {
    if (!hasOpenRouter) throw e;
    console.error('Groq failed, using OpenRouter:', e.message);
    return openRouterChat(opts);
  }
}
async function geminiChat({ system = '', parts = [], maxTokens = 650, json = false }) {
  const model = geminiModel();
  if (!model) throw Object.assign(new Error('The AI key is not set up on the server yet.'), { status: 503, notConfigured: true });
  const request = {
    contents: [{ role: 'user', parts: parts.map(p => p.image
      ? { inlineData: { mimeType: p.image.mimeType || 'image/jpeg', data: p.image.data } }
      : { text: String(p.text || '') }) }],
    generationConfig: { maxOutputTokens: maxTokens, ...(json ? { responseMimeType: 'application/json' } : {}) }
  };
  if (system) request.systemInstruction = system;
  const result = await generateWithRetry(model, request);
  return responseText(result.response);
}

// Scan replies come back as {"items": [...]}; the app expects the bare array.
function unwrapItems(text) {
  try {
    const value = JSON.parse(text);
    if (Array.isArray(value)) return text;
    if (value && Array.isArray(value.items)) return JSON.stringify(value.items);
  } catch { /* not JSON: pass through so the app shows its own message */ }
  return text;
}
// Turns Google's overload/quota errors into a friendly message for the app.
function friendlyAIError(e) {
  const status = e?.status;
  const msg = e?.message || '';
  if (e?.code === 'insufficient_quota') return 'SnapScan AI is paused: the OpenAI account needs credit or billing added.';
  if (e?.code === 'invalid_api_key' || status === 401) return 'SnapScan AI key was rejected. In your server settings, re-paste OPENAI_API_KEY with no quotes or spaces, and check it is still active at platform.openai.com.';
  if (status === 429 || /quota|rate limit|too many requests/i.test(msg)) {
    return 'SnapScan AI has had too many requests. Wait a minute and try again.';
  }
  if (status === 503 || /high demand|overloaded|unavailable/i.test(msg)) {
    return 'SnapScan AI is overloaded right now. Please try again later.';
  }
  return msg || null;
}
// Reads text from candidates directly, so blocked or empty output does not throw.
function responseText(response) {
  return response?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
}
const SECRET = process.env.SESSION_SECRET || 'dev-only-change-me';
const FREE_SCANS = 3, FREE_COACH = 5;
// AI Coach token budget per day: one token per letter typed by the user.
// Daily AI Coach token limits by plan: free 1,000, Starter 10,000, Plus / Deluxe / New Year unlimited (null).
const TOKEN_LIMITS = { free: 1000, starter: 10000 };
const tokenLimitFor = plan => (plan === 'plus' || plan === 'deluxe') ? null : (plan === 'starter' ? TOKEN_LIMITS.starter : TOKEN_LIMITS.free);
const letterCount = t => (String(t).match(/\p{L}/gu) || []).length;
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
// Stripe webhook: must be registered before express.json so the body stays raw for signature checks.
app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).end();
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch {
    return res.status(400).send('Invalid signature');
  }
  try {
    const obj = event.data.object;
    if (event.type === 'checkout.session.completed' && (obj.mode === 'subscription' || obj.mode === 'payment') && obj.client_reference_id) {
      const [visitorId, planTag] = String(obj.client_reference_id).split('__');
      const plan = planTag || obj.metadata?.plan;
      if (!visitorId || !['starter', 'plus', 'deluxe', 'newYear'].includes(plan)) return res.json({ received: true, ignored: true });
      if (obj.payment_status && !['paid', 'no_payment_required'].includes(obj.payment_status)) return res.json({ received: true, pending: true });
      const newYearPass = plan === 'newYear';
      const tier = newYearPass ? 'deluxe' : plan;
      const subs = await readSubs();
      subs[visitorId] = {
        ...subs[visitorId],
        plan: tier,
        newYearPass,
        status: 'active',
        customer: obj.customer,
        subscription: obj.subscription,
        updated: new Date().toISOString()
      };
      await writeSubs(subs);
      // Tag the Stripe subscription so the plan can be found again even if the local file is lost.
      if (obj.subscription && process.env.STRIPE_SECRET_KEY) {
        await stripe.subscriptions.update(obj.subscription, { metadata: { visio_id: visitorId, plan } }).catch(e => console.warn('Could not tag subscription', e.message));
      }
    } else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const status = event.type.endsWith('deleted') ? 'canceled' : obj.status;
      const subs = await readSubs();
      const id = Object.keys(subs).find(k => subs[k].subscription === obj.id);
      if (id) {
        const prev = subs[id];
        const pastDueSince = status === 'past_due' ? (prev.pastDueSince || new Date().toISOString()) : undefined;
        subs[id] = { ...prev, status, pastDueSince, updated: new Date().toISOString() };
        await writeSubs(subs);
      } else {
        console.warn('No stored visitor for subscription', obj.id);
      }
    }
    res.json({ received: true });
  } catch (e) {
    console.error('webhook error', e);
    res.status(500).end(); // Stripe retries on non-2xx
  }
});

// Lets a subscriber manage or cancel their plan in Stripe's hosted portal.
app.post('/api/create-portal-session', async (req, res) => {
  try {
    // Cancel and manage go to the Stripe customer-portal link in PORTAL_LINK when it is set.
    // Only a Stripe billing link counts. Any other value (such as the app's own address) would just reload this page.
    if (process.env.PORTAL_LINK && /^https:\/\/billing\.stripe\.com\//.test(process.env.PORTAL_LINK)) return res.json({ url: process.env.PORTAL_LINK });
    if (!process.env.STRIPE_SECRET_KEY) {
      return res.status(503).json({ error: 'Subscription settings are not available right now. Please try again later.' });
    }
    const id = signedId(req, res);
    let customer = (await readSubs())[id]?.customer;
    if (!customer) {
      const found = await stripe.subscriptions.search({ query: `metadata['visio_id']:'${id}'`, limit: 5 }).catch(() => null);
      customer = found?.data?.[0]?.customer;
    }
    if (!customer) return res.status(404).json({ error: 'No subscription found for this browser. If you subscribed on another device, open this page there.' });
    const domain = (process.env.DOMAIN || `http://localhost:${PORT}`).replace(/\/$/, '');
    const session = await stripe.billingPortal.sessions.create({ customer, return_url: domain });
    return res.json({ url: session.url });
  } catch (error) {
    console.error('Portal error:', error);
    const notOn = /configuration/i.test(error?.message || '');
    return res.status(500).json({ error: notOn ? 'The billing portal is not turned on in Stripe yet. In Stripe, open Settings > Billing > Customer portal and save it.' : 'Could not open the billing portal.' });
  }
});

app.use(express.json({ limit: '12mb' }));
app.use('/api/', rateLimit({ windowMs: 60_000, limit: 40, standardHeaders: true, legacyHeaders: false }));

function sessionToken(id) {
  return `${id}.${crypto.createHmac('sha256', SECRET).update(id).digest('hex')}`;
}
function signedId(req, res) {
  const cookies = Object.fromEntries((req.headers.cookie || '').split(';').map(v => v.trim().split('=').map(decodeURIComponent)));
  let id = cookies.visio_sid;
  const sig = cookies.visio_sig;
  const valid = id && sig && crypto.createHmac('sha256', SECRET).update(id).digest('hex') === sig;
  if (!valid) {
    id = crypto.randomUUID();
    const signature = crypto.createHmac('sha256', SECRET).update(id).digest('hex');
    res.setHeader('Set-Cookie', [`visio_sid=${encodeURIComponent(id)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`, `visio_sig=${signature}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`]);
  }
  return id;
}
const dayKey = () => new Date().toISOString().slice(0,10);
async function readDB(){ try{return JSON.parse(await fs.readFile(DB,'utf8'));}catch{return {};}}
async function updateUsage(id, field, isPlus=false){
  const db=await readDB(), today=dayKey();
  if(!db[id] || db[id].day!==today) db[id]={day:today,scans:0,coach:0,plus:false};
  // Subscription is deliberately not client-toggleable. Mark plus only after a verified billing webhook.
  const user=db[id];
  const enhanced=isPlus || user.plus || user[field] < (field==='scans'?FREE_SCANS:FREE_COACH);
  user[field]++;
  await fs.writeFile(DB,JSON.stringify(db,null,2));
  return {user, enhanced};
}
function usageFor(user,plus=false,plan=null){return {date:user.day,scans:user.scans,coach:user.coach,tokensUsed:user.tokens||0,tokenLimit:tokenLimitFor(plan||(plus?'plus':'free')),visioPlus:plus,scanLimit:plus?null:FREE_SCANS,coachLimit:plus?null:FREE_COACH};}

// Subscriptions are stored only from verified Stripe webhooks, keyed by the signed visitor id.
// Set DATA_DIR to a persistent disk (e.g. /data on Render), otherwise subscriptions are lost on redeploy.
const SUBS = path.join(process.env.DATA_DIR || __dirname, 'subscriptions.json');
async function readSubs(){ try{return JSON.parse(await fs.readFile(SUBS,'utf8'));}catch{return {};} }
async function writeSubs(subs){ await fs.writeFile(SUBS, JSON.stringify(subs, null, 2)); }
async function entitlement(id){
  const sub=(await readSubs())[id];
  if (sub && ['active','trialing'].includes(sub.status)) return sub.plan;
  // Failed payment: keep access for up to 30 days while Stripe retries, then it ends.
  if (sub?.status === 'past_due' && sub.pastDueSince && Date.now() - Date.parse(sub.pastDueSince) < 30 * 86400000) return sub.plan;
  // Local record missing (e.g. after a restart without a disk): ask Stripe, then save it again.
  if (!process.env.STRIPE_SECRET_KEY) return null;
  try {
    const found = await stripe.subscriptions.search({ query: `metadata['visio_id']:'${id}'`, limit: 5 });
    const live = found.data.find(item => ['active','trialing'].includes(item.status));
    if (!live) return null;
    const tagged = live.metadata?.plan;
    const newYearPass = tagged === 'newYear';
    const plan = newYearPass ? 'deluxe' : ['starter', 'deluxe'].includes(tagged) ? tagged : 'plus';
    const subs = await readSubs();
    subs[id] = { ...subs[id], plan, newYearPass, status: live.status, customer: live.customer, subscription: live.id, updated: new Date().toISOString() };
    await writeSubs(subs);
    return plan;
  } catch (e) {
    console.warn('Stripe plan lookup failed', e.message);
    // A temporary Stripe error must not downgrade a paying customer.
    return sub?.plan || null;
  }
}
if (!process.env.DATA_DIR) console.warn('DATA_DIR is not set: subscriptions are only kept on disk until the next restart. Stripe lookup will restore them.');

// Payment Links: the page links to Stripe, tagged with this visitor and plan so the webhook can match them.
app.get('/api/config', (req, res) => {
  const id = signedId(req, res);
  const link = (url, plan) => url ? `${url}${url.includes('?') ? '&' : '?'}client_reference_id=${encodeURIComponent(id + '__' + plan)}` : null;
  res.json({
    starter: link(process.env.PAYMENT_LINK_STARTER, 'starter'),
    plus: link(process.env.PAYMENT_LINK_PLUS, 'plus'),
    deluxe: link(process.env.PAYMENT_LINK_DELUXE, 'deluxe'),
    newYear: link(process.env.PAYMENT_LINK_NEW_YEAR, 'newYear')
  });
});

// Admin check: GET /api/ai-check?token=ADMIN_CHECK_TOKEN tests each AI provider with a tiny request.
app.get('/api/ai-check', async (req, res) => {
  if (!process.env.ADMIN_CHECK_TOKEN || req.query.token !== process.env.ADMIN_CHECK_TOKEN) return res.status(404).end();
  const out = {};
  for (const [name, fn] of [['groq', groqChat]]) {
    try {
      if (name === 'openai' && !apiKey('OPENAI_API_KEY')) throw Object.assign(new Error('OPENAI_API_KEY is not set'), {});
      if (name === 'gemini' && !geminiModel()) throw Object.assign(new Error('GEMINI_API_KEY is not set'), {});
      const reply = await fn({ parts: [{ text: 'Reply with the word OK.' }], maxTokens: 5 });
      out[name] = { ok: true, reply: String(reply).slice(0, 40) };
    } catch (e) {
      out[name] = { ok: false, status: e.status || null, code: e.code || null, error: e.message };
    }
  }
  out.openaiModel = OPENAI_MODEL;
  res.json(out);
});
// Lets a browser that lost its cookie get its subscription back from the token it saved itself.
app.post('/api/restore-session', (req, res) => {
  const [id, sig] = String(req.body?.token || '').split('.');
  if (!id || !sig || crypto.createHmac('sha256', SECRET).update(id).digest('hex') !== sig) return res.status(400).json({ ok: false });
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', [`visio_sid=${encodeURIComponent(id)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${secure}`, `visio_sig=${sig}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${secure}`]);
  res.json({ ok: true });
});
app.get('/api/status', async(req,res)=>{
  const id=signedId(req,res), db=await readDB(), u=db[id];
  const today=dayKey(); const user=u?.day===today?u:{day:today,scans:0,coach:0};
  const plan=await entitlement(id), plus=!!plan;
  const newYearPass = plan ? (await readSubs())[id]?.newYearPass === true : false;
  res.json({ok:true,sessionToken:sessionToken(id),plan,newYearPass,usage:usageFor(user,plus,plan),providers:{groq:!!apiKey('GROQ_API_KEY'),openrouter:!!apiKey('OPENROUTER_API_KEY'),gemini:!!apiKey('GEMINI_API_KEY'),openai:!!apiKey('OPENAI_API_KEY')}});
});

app.post('/api/scan', async (req, res) => {
  try {
    const id = signedId(req, res);
    const payload = req.body || {};
    const rawParts = payload.contents?.[0]?.parts || [];
    if (!rawParts.some(p => p.inlineData?.data)) return res.status(400).json({ error: 'Meal image is required.' });
    if (!apiKey('GROQ_API_KEY') && !apiKey('OPENROUTER_API_KEY')) return res.status(503).json({ error: 'The AI key is not set up on the server yet.' });

    const db = await readDB(), old = db[id];
    const planName = await entitlement(id);
    const plus = planName === 'plus' || planName === 'deluxe';
    const current = old?.day === dayKey() ? old : { day: dayKey(), scans: 0, coach: 0 };
    if (planName === 'starter' && current.scans >= 15) return res.status(403).json({ error: 'Starter includes 15 meal scans a day. They reset tomorrow.' });
    const enhanced = plus || current.scans < FREE_SCANS;

    const parts = rawParts.map(p => p.inlineData?.data
      ? { image: { mimeType: p.inlineData.mimeType || 'image/jpeg', data: p.inlineData.data.replace(/^data:[^;]+;base64,/, '') } }
      : { text: String(p.text || '') });
    const system = (payload.systemInstruction?.parts || []).map(p => p.text || '').join('\n');
    // JSON mode needs an object, so the array is wrapped as {"items": [...]} and unwrapped below.
    const wrapped = system + '\n\nReturn a JSON object with one key, "items", whose value is the JSON array described above.';
    const raw = await generateAI({ system: wrapped, parts, json: true, maxTokens: 2000 });
    let text = unwrapItems(raw);
    // With a web search key, look up exact nutrition values for the foods found and let the model correct its estimates.
    {
      let names = [];
      try { names = JSON.parse(text).map(x => String(x.name || '')).filter(Boolean).slice(0, 3); } catch (e) {}
      const hits = (await Promise.all(names.map(n => nutritionSnippets(n)))).flat();
      if (hits.length) {
        const webText = hits.map((x, i) => `[${i + 1}] ${x.title} ${x.url}: ${x.text}`).join('\n');
        const corrected = await generateAI({ system: wrapped + '\n\nWeb nutrition results (use these values for any matching food, and say in the item notes that they came from the web):\n' + webText, parts, json: true, maxTokens: 2000 });
        text = unwrapItems(corrected);
      }
    }

    current.scans++; db[id] = current;
    await fs.writeFile(DB, JSON.stringify(db, null, 2));
    res.json({
      result: { candidates: [{ content: { parts: [{ text }] } }] },
      usage: usageFor(current, plus, planName),
      mode: enhanced ? 'enhanced' : 'classic'
    });
  } catch (e) {
    console.error('scan error', e);
    res.status(502).json({ error: friendlyAIError(e) || 'Scan failed on the server.' });
  }
});

// Web search (Brave Search API, needs BRAVE_API_KEY) for restaurant and branded nutrition values.
const NUTRITION_WORDS = /(restaurant|takeaway|menu|chain|fast food|calori|kcal|nutrition|macro|protein|carb|sodium|sugar|fat)/i;
// Free nutrition lookup from Open Food Facts (no key). Used when no Brave key is set.
async function offSnippets(query) {
  if (!query) return [];
  try {
    const r = await fetch('https://world.openfoodfacts.org/cgi/search.pl?action=process&json=1&page_size=5&search_simple=1&search_terms=' + encodeURIComponent(query), { headers: { 'User-Agent': 'SnapScan/1.0 (nutrition app)' } });
    if (!r.ok) return [];
    const d = await r.json();
    return (d.products || []).filter(p => p.product_name && p.nutriments).slice(0, 5).map(p => {
      const n = p.nutriments;
      const v = k => (n[k] !== undefined ? Math.round(Number(n[k]) * 10) / 10 : '?');
      return {
        title: [p.product_name, p.brands].filter(Boolean).join(' - '),
        url: 'https://world.openfoodfacts.org/product/' + p.code,
        text: `per 100 g: ${v('energy-kcal_100g')} kcal, protein ${v('proteins_100g')} g, carbs ${v('carbohydrates_100g')} g, sugar ${v('sugars_100g')} g, fat ${v('fat_100g')} g, fibre ${v('fiber_100g')} g, sodium ${v('sodium_100g')} g.` + (p.ingredients_text ? ` Ingredients: ${String(p.ingredients_text).slice(0, 500)}` : '')
      };
    });
  } catch (e) { return []; }
}
// Brave (if a key is set) for restaurants and anything else; Open Food Facts otherwise.
async function nutritionSnippets(query) {
  if (apiKey('BRAVE_API_KEY')) {
    const hits = await webSnippets(query + ' nutrition facts calories per serving');
    if (hits.length) return hits;
  }
  return offSnippets(query);
}
async function webSnippets(query) {
  const key = apiKey('BRAVE_API_KEY');
  if (!key || !query) return [];
  try {
    const r = await fetch('https://api.search.brave.com/res/v1/web/search?count=5&q=' + encodeURIComponent(query), { headers: { 'Accept': 'application/json', 'X-Subscription-Token': key } });
    if (!r.ok) { console.error('Brave search failed', r.status, (await r.text().catch(() => '')).slice(0, 300)); return []; }
    const d = await r.json();
    return (d.web?.results || []).slice(0, 5).map(x => ({ title: String(x.title || ''), url: String(x.url || ''), text: String(x.description || '').replace(/<[^>]+>/g, '') }));
  } catch (e) { console.error('Brave search error', e.message); return []; }
}

app.post('/api/coach', async (req, res) => {
  try {
    const id = signedId(req, res);
    const { text, foodLog = [], image = null } = req.body || {};
    const hasImage = !!(image && typeof image.data === 'string' && image.data.length > 0);
    if (hasImage && image.data.length > 9_000_000) return res.status(413).json({ error: 'That photo is too large. Try a smaller one.' });
    if (typeof text !== 'string' || (!text.trim() && !hasImage)) return res.status(400).json({ error: 'Message is required.' });

    const db = await readDB(), old = db[id];
    const planName = await entitlement(id);
    const plus = planName === 'plus' || planName === 'deluxe';
    const current = old?.day === dayKey() ? old : { day: dayKey(), scans: 0, coach: 0 };
    const cost = letterCount(typeof req.body.typedText === 'string' ? req.body.typedText : text);
    const tokenLimit = tokenLimitFor(planName);
    if (tokenLimit !== null && (current.tokens || 0) + cost > tokenLimit) return res.status(403).json({ error: `You have used your ${tokenLimit.toLocaleString('en-GB')} tokens for today. They reset tomorrow.` });
    const enhanced = plus || current.coach < FREE_COACH;
    const safeLog = Array.isArray(foodLog) ? foodLog.slice(-10) : [];
    const question = String(req.body.typedText || '').slice(0, 300);
    const snippets = NUTRITION_WORDS.test(question) ? await nutritionSnippets(question.slice(0, 160)) : [];
    const webText = snippets.length ? '\nWeb results for nutrition values (say they came from the web, that values vary, and do not invent figures beyond them):\n' + snippets.map((x, i) => `[${i + 1}] ${x.title} ${x.url}: ${x.text}`).join('\n') : '';
    const prompt = `You are Visio's supportive nutrition coach. If the user asks for an interactive example, a chart, a calculator, a demo or a visual, reply with ONE complete, self-contained HTML page inside a single \`\`\`html code block (inline CSS and JavaScript only, no external links, images or fonts), and add one short sentence before it. Use the saved food log and nutrition values supplied below. Nutrition estimates are approximate. Avoid restrictive dieting, weight-loss pressure, medical diagnosis, or inventing missing values. Be age-appropriate, balanced, and practical. ${enhanced ? 'Give a thoughtful, personalized response.' : 'Give a concise, simpler response while remaining helpful.'}\nSaved nutrition log: ${JSON.stringify(safeLog)}${webText}\nUser: ${text}`;

    const parts = [{ text: prompt + (hasImage ? '\nA meal photo is attached. Describe only the foods clearly visible, and say that hidden ingredients cannot be verified from a photo.' : '') }];
    if (hasImage) parts.push({ image: { mimeType: String(image.mimeType || 'image/jpeg'), data: image.data } });
    const reply = await generateAI({ parts, maxTokens: /(interactive|example|demo|chart|calculator|visual|html|show me)/i.test(question) ? 3000 : (enhanced ? 1200 : 700) });

    current.coach++; current.tokens = (current.tokens || 0) + cost; db[id] = current;
    await fs.writeFile(DB, JSON.stringify(db, null, 2));
    res.json({
      reply: reply || 'I could not generate a response.',
      usage: usageFor(current, plus, planName),
      mode: enhanced ? 'enhanced' : 'classic'
    });
  } catch (e) {
    console.error('coach error', e);
    res.status(502).json({ error: friendlyAIError(e) || 'Coach request failed on the server.' });
  }
});

// Demo endpoint intentionally does not activate paid access. Real Visio+ requires verified Stripe checkout/webhooks.
app.get('/api/visio-plus-info',(req,res)=>res.json({available:false,message:'Visio+ billing is not configured yet.'}));

// ---- Notifications and alarms ----
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
function cleanAlarms(list, limit) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const a of list.slice(0, limit)) {
    if (typeof a?.time !== 'string' || !TIME_RE.test(a.time)) return null;
    out.push({ time: a.time, label: String(a.label || '').slice(0, 40), enabled: a.enabled !== false });
  }
  return out;
}
app.get('/api/push/key', (req, res) => res.json({ publicKey: VAPID_PUBLIC || null }));

app.get('/api/alarms', async (req, res) => {
  const id = signedId(req, res);
  const plan = await entitlement(id);
  const rec = (await readSubs())[id] || {};
  res.json({ plan, limit: plan ? ALARM_LIMIT[plan] : 0, alarms: rec.alarms || [] });
});

app.post('/api/alarms', async (req, res) => {
  const id = signedId(req, res);
  const plan = await entitlement(id);
  if (!plan) return res.status(403).json({ error: 'Alarms need SnapScan+ or Deluxe.' });
  const alarms = cleanAlarms(req.body?.alarms, ALARM_LIMIT[plan]);
  if (!alarms) return res.status(400).json({ error: 'Alarm times must be HH:MM.' });
  const timezone = cleanTimeZone(req.body?.timezone);
  const subs = await readSubs();
  subs[id] = { ...subs[id], alarms, timezone, updated: new Date().toISOString() };
  await writeSubs(subs);
  res.json({ ok: true, alarms });
});

app.post('/api/push/subscribe', async (req, res) => {
  const id = signedId(req, res);
  const plan = await entitlement(id);
  if (!plan) return res.status(403).json({ error: 'Notifications need SnapScan+ or Deluxe.' });
  const sub = req.body?.subscription;
  if (!sub?.endpoint) return res.status(400).json({ error: 'Missing push subscription.' });
  const subs = await readSubs();
  subs[id] = { ...subs[id], push: sub, updated: new Date().toISOString() };
  await writeSubs(subs);
  res.json({ ok: true });
});

// Timezone helpers: each alarm fires at the wall-clock time in the timezone the device sent when saving.
function cleanTimeZone(zone) {
  try { new Intl.DateTimeFormat('en-GB', { timeZone: String(zone) }); return String(zone); } catch { return 'Europe/London'; }
}
function clockIn(zone, now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(p => [p.type, p.value]));
  return { hhmm: parts.hour + ':' + parts.minute, today: parts.year + '-' + parts.month + '-' + parts.day };
}
// Same rule as entitlement(): paid, or a failed payment still inside the 30-day grace period.
function paidNow(rec) {
  if (['active', 'trialing'].includes(rec.status)) return true;
  return rec.status === 'past_due' && Boolean(rec.pastDueSince) && Date.now() - Date.parse(rec.pastDueSince) < 30 * 86400000;
}

// Sends each alarm at the user's own time, once per day. Runs every 5 seconds, so a reminder is at most ~5 seconds late.
const sentToday = new Set();
setInterval(async () => {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) return;
  try {
    const now = new Date();
    if (sentToday.size > 5000) sentToday.clear();
    const subs = await readSubs();
    for (const [id, rec] of Object.entries(subs)) {
      if (!rec.push || !Array.isArray(rec.alarms) || !paidNow(rec)) continue;
      const { hhmm, today } = clockIn(rec.timezone || 'Europe/London', now);
      rec.alarms.forEach((alarm, index) => {
        if (!alarm.enabled || alarm.time !== hhmm) return;
        const key = `${id}:${index}:${today}`;
        if (sentToday.has(key)) return;
        sentToday.add(key);
        const payload = JSON.stringify({
          title: 'SnapScan meal reminder',
          body: alarm.label || 'Take a moment to log your meal.',
          tag: 'snapscan-' + key
        });
        webpush.sendNotification(rec.push, payload).catch(async (err) => {
          console.error('push failed', err.statusCode || err.message);
          if (err.statusCode === 404 || err.statusCode === 410) {
            const latest = await readSubs();
            if (latest[id]) { delete latest[id].push; await writeSubs(latest); }
          }
        });
      });
    }
  } catch (e) {
    console.error('alarm scheduler error', e);
  }
}, 5000);


// ---- Deluxe AI tools: meal plan, grocery list, restaurant estimates (Deluxe only) ----
const DELUXE_TASKS = {
  mealplan: 'Write a 7-day balanced meal plan with breakfast, lunch, dinner and one snack each day. Keep it practical and varied.',
  grocery: 'Write a grocery list for the next week, based on the recent log and goals, grouped by food type.',
  restaurant: 'Estimate calories, protein, carbs and fat for the restaurant meal described, and say how confident you are.',
  leftovers: 'Suggest three simple recipes that use leftovers or ingredients from the recent log, each with ingredients, steps and approximate calories per serving.'
};
app.post('/api/deluxe', async (req, res) => {
  try {
    const id = signedId(req, res);
    const plan = await entitlement(id);
    if (plan !== 'deluxe') return res.status(403).json({ error: 'This needs SnapScan Deluxe.' });
    const { kind, context = '', text = '' } = req.body || {};
    if (!DELUXE_TASKS[kind]) return res.status(400).json({ error: 'Unknown tool.' });
    const prompt = `You are Visio's supportive nutrition assistant. ${DELUXE_TASKS[kind]} Nutrition values are approximate. Avoid restrictive dieting, weight-loss pressure and medical advice.\nRecent log and goals: ${String(context).slice(0, 6000)}\n${String(text).slice(0, 1000) ? 'Details: ' + String(text).slice(0, 1000) : ''}`;
    const reply = await generateAI({ parts: [{ text: prompt }], maxTokens: 1500 });
    res.json({ reply: reply || 'No answer came back. Try again.' });
  } catch (e) {
    console.error('deluxe error', e);
    res.status(502).json({ error: friendlyAIError(e) || 'The Deluxe request failed on the server.' });
  }
});

app.post('/api/translate', async (req, res) => {
  try {
    signedId(req, res);
    const { language, strings } = req.body || {};
    if (typeof language !== 'string' || !language.trim() || language.length > 60) return res.status(400).json({ error: 'Language is required.' });
    if (!strings || typeof strings !== 'object' || Array.isArray(strings)) return res.status(400).json({ error: 'Strings are required.' });
    const entries = Object.entries(strings).filter(([k, v]) => typeof k === 'string' && k.length <= 120 && typeof v === 'string' && v.length <= 400);
    if (!entries.length) return res.json({ translations: {} });
    if (entries.length > 500) return res.status(400).json({ error: 'Too many strings.' });
    const system = 'Translate every string value in the input object from English into the language named by the user. Return a flat JSON object with exactly the same keys. Use natural, concise app UI wording. Preserve brand names (SnapScan), numbers, symbols, emoji, placeholders such as {name} or %s, and formatting. Do not add or remove keys.';
    const text = await generateAI({ system, parts: [{ text: `Language: ${language}\nStrings JSON:\n${JSON.stringify(Object.fromEntries(entries))}` }], json: true, maxTokens: 8000 });
    let translated = {};
    try { translated = JSON.parse(text || '{}'); } catch { translated = {}; }
    const clean = {};
    for (const [k] of entries) if (typeof translated[k] === 'string' && translated[k].trim()) clean[k] = translated[k];
    res.json({ translations: clean });
  } catch (e) {
    console.error('translate error', e);
    res.status(502).json({ error: friendlyAIError(e) || 'Translation failed on the server.' });
  }
});

app.use(express.static(path.join(__dirname,'public')));
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
// Product lookup for barcodes and QR codes: Open Food Facts (open data), label values per 100 g.
app.get('/api/product/:code', async (req, res) => {
  const code = String(req.params.code || '');
  if (!/^\d{8,14}$/.test(code)) return res.status(400).json({ error: 'That is not a product barcode.' });
  try {
    const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=code,product_name,brands,serving_size,nutriments`, {
      headers: { 'User-Agent': 'SnapScan/1.0 (nutrition app)' }
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.status !== 1 || !d.product) return res.status(404).json({ error: 'That product is not in the Open Food Facts database.' });
    const n = d.product.nutriments || {};
    const num = v => (typeof v === 'number' && isFinite(v) ? v : null);
    res.json({
      code,
      name: d.product.product_name || '',
      brand: d.product.brands || '',
      serving_size: d.product.serving_size || '',
      per100g: {
        kcal: num(n['energy-kcal_100g']), protein: num(n.proteins_100g), carbs: num(n.carbohydrates_100g),
        fat: num(n.fat_100g), sugar: num(n.sugars_100g), fiber: num(n.fiber_100g),
        sodiumMg: num(n.sodium_100g) === null ? null : n.sodium_100g * 1000
      },
      source: 'Open Food Facts'
    });
  } catch (e) {
    res.status(502).json({ error: 'Product lookup failed. Try again.' });
  }
});
app.listen(PORT,()=>console.log(`Visio running at http://localhost:${PORT}`));
